"""Private maintenance of the locally reserved Roadmapper installation."""
import argparse
from contextlib import contextmanager
from datetime import datetime, timezone
import fcntl
from functools import partial
import grp
import hashlib
import json
import os
import platform
from pathlib import Path
import pwd
import re
import shutil
import socket
import ssl
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parent))
import host
from release_version import INTERNAL_VERSION, PUBLIC_VERSION, migration_history, migration_manifest, schema
import update
from database import DB, OWNER, WEB, Database

TOOLS = Path(__file__).resolve().parents[4] / "scripts"
sys.path.insert(0, str(TOOLS))
import backup_common as archive
import backup_restore as v1
import backup_retention as retention

FORMAT = "roadmapper-m50.50"
MACHINE = re.compile(r"[a-f0-9]{32}")
CLUSTER = re.compile(r"[0-9]+")
require = update.require


def machine_id():
    value = Path("/etc/machine-id").read_text().strip()
    require(MACHINE.fullmatch(value), "Cannot identify this machine.")
    return value


def private(path):
    archive.private_directory(path)
    return path


def retention_destination(path):
    private(path)
    filesystem = archive.output("findmnt", "--noheadings", "--output", "FSTYPE", "--target", path)
    require(filesystem not in ("", "tmpfs", "ramfs") and path.stat().st_dev != Path("/").stat().st_dev,
            "Use a separate durable backup filesystem.")


def pg_restore(db, dump, *options):
    with dump.open("rb") as source:
        result = subprocess.run(db.command(db.bin / "pg_restore", *options), stdin=source,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=600, check=False)
    require(result.returncode == 0, "pg_restore failed. Check the target PostgreSQL log privately.")
    return result.stdout


def catalog(db):
    value = db.admin("""SELECT json_build_array(encoding, datcollate, datctype, datlocprovider, datconnlimit)
                       FROM pg_database WHERE datname = 'roadmapper'""")
    return json.loads(value)


def safe_db(db):
    require(db.rows("""SELECT NOT EXISTS (SELECT FROM pg_stat_activity WHERE datname=current_database()
                     AND pid<>pg_backend_pid() AND backend_type NOT IN ('autovacuum worker','parallel worker'))
                AND NOT EXISTS (SELECT FROM pg_prepared_xacts WHERE database=current_database())
                AND NOT EXISTS (SELECT FROM pg_replication_slots WHERE database=current_database())
                AND NOT EXISTS (SELECT FROM pg_subscription WHERE subdbid=(SELECT oid FROM pg_database
                    WHERE datname=current_database()))""") == "t",
            "A Roadmapper database client, prepared transaction or replication is still present.")


def db_layout(db):
    require(db.rows("""SELECT NOT EXISTS (SELECT FROM pg_shdepend d
                 WHERE (d.dbid=(SELECT oid FROM pg_database WHERE datname=current_database())
                        OR (d.classid='pg_database'::regclass
                            AND d.objid=(SELECT oid FROM pg_database WHERE datname=current_database())))
                   AND (d.refclassid='pg_tablespace'::regclass OR
                        (d.refclassid='pg_authid'::regclass AND d.refobjid NOT IN
                         (SELECT oid FROM pg_roles WHERE rolname IN
                            ('postgres','roadmapper-web','roadmapper_owner','pg_database_owner')))))
             AND NOT EXISTS (SELECT FROM pg_namespace WHERE nspname NOT IN
                 ('public','information_schema','pg_catalog','pg_toast') AND nspname !~ '^pg_(temp|toast_temp)_[0-9]+$')
             AND NOT EXISTS (SELECT FROM pg_db_role_setting WHERE setdatabase =
                 (SELECT oid FROM pg_database WHERE datname=current_database()) OR setrole IN
                 (SELECT oid FROM pg_roles WHERE rolname IN ('roadmapper-web','roadmapper_owner')))
             AND NOT EXISTS (SELECT FROM pg_largeobject_metadata)
             AND NOT EXISTS (SELECT FROM pg_extension WHERE extname <> 'plpgsql')
             AND NOT EXISTS (SELECT FROM pg_class WHERE relnamespace='public'::regnamespace
                     AND relkind NOT IN ('r','i','S'))
             AND EXISTS (SELECT FROM pg_database WHERE datname=current_database()
                     AND datdba='roadmapper_owner'::regrole AND dattablespace =
                     (SELECT oid FROM pg_tablespace WHERE spcname='pg_default')
                     AND NOT EXISTS (SELECT FROM aclexplode(datacl) WHERE grantee=0))""") == "t",
            "Database objects, tablespace, roles or settings exceed this installation's backup scope.")


def table_hashes(db, scratch):
    tables = db.rows("""SELECT relname FROM pg_class WHERE relnamespace='public'::regnamespace
                        AND relkind IN ('r','S') AND relname <> 'operator_sessions' ORDER BY relname""").splitlines()
    result = {}
    for table in tables:
        require(re.fullmatch(r"[a-z_][a-z0-9_]*", table), "Unexpected Roadmapper table name.")
        sql = ("SET TIME ZONE 'UTC'; SET DATESTYLE TO ISO, MDY; "
               f"COPY (SELECT row_to_json(t)::text AS row FROM public.{table} t "
               'ORDER BY row_to_json(t)::text COLLATE "C") TO STDOUT')
        with tempfile.TemporaryFile(dir=scratch) as out:
            subprocess.run(db.command(db.bin / "psql", "-XAtqw", "-v", "ON_ERROR_STOP=1", "-c", sql),
                           stdout=out, stderr=subprocess.PIPE, check=True, timeout=120)
            out.seek(0)
            result[table] = hashlib.file_digest(out, "sha256").hexdigest()
    return result


def git_state(db, agent, account, workspace, entries):
    workspaces = json.loads(db.rows("""SELECT coalesce(json_agg(w), '[]') FROM
        (SELECT id, agent_id, working_directory, repository_path FROM public.workspaces ORDER BY id) w"""))
    active = json.loads(db.rows("""SELECT coalesce(json_agg(g), '[]') FROM (
        SELECT DISTINCT ON (o.revision_id) o.agent_id, o.revision_id, o.repository_path, o.workspace_directory
          FROM public.git_operations o
          JOIN public.checkpoint_revisions r ON r.id=o.revision_id
          JOIN public.checkpoint_versions v ON v.id=r.checkpoint_version_id
         WHERE v.status='in_progress' AND o.status='succeeded'
           AND NOT EXISTS (SELECT FROM public.git_operations newer
                  WHERE newer.replaces_operation_id=o.id AND newer.status='succeeded')
           AND r.revision_number=(SELECT max(p.revision_number) FROM public.checkpoint_revisions p
                                  WHERE p.checkpoint_version_id=v.id)
         ORDER BY o.revision_id, o.requested_at DESC, o.id
        ) g"""))

    def local(record, directory):
        paths = [Path(record[key]) for key in (directory, "repository_path") if record[key]]
        inside = [path.is_absolute() and ".." not in path.parts and path.is_relative_to(workspace) for path in paths]
        if record["agent_id"] != agent or not any(inside):
            return False
        require(all(inside), "A local workspace and its Git repository cross the backup boundary.")
        return True

    local_workspaces = [w for w in workspaces if local(w, "working_directory")]
    local_active = [r for r in active if local(r, "workspace_directory")]
    result = v1.git_inventory(dict(workspaces=local_workspaces, active_trees=local_active),
                              [str(workspace)], entries, workspace_root=workspace,
                              git=partial(v1.git, account=account))
    return dict(repositories=result, active_revisions=[r["revision_id"] for r in local_active],
                external_workspaces=[w["id"] for w in workspaces if w not in local_workspaces],
                external_revisions=[r["revision_id"] for r in active if r not in local_active])


def profile(settings):
    account = host.agent_account(settings)
    proxy = settings["proxy"]
    require((settings["host_mode"], proxy, account) in {
        ("dedicated", "nginx_private", host.DEFAULT_AGENT),
        ("shared", "nginx_existing", host.DEFAULT_AGENT),
        ("shared", "nginx_existing", host.ISOLATED_AGENT)}, "Unsupported reserved recovery profile.")
    return (update.WEB_UNIT, account + ".service") + (("roadmapper-proxy.service",) if proxy == "nginx_private" else ())


def managed_state():
    return host.STATE / "state"


class Layout:
    def __init__(self, settings, tls_owned, verifier, dropins):
        self.agent = host.agent_state(settings)
        self.workspace = self.agent / "workspaces"
        self.units = profile(settings)
        self.dropins = tuple(host.UNITS / (unit + ".d") for unit in dropins)
        require(len(set(dropins)) == len(dropins) and set(dropins) <= set(self.units), "Unexpected unit drop-in.")
        self.tls = tuple(Path(host.normalized_path(settings[k])) for k in ("certificate", "key")) if tls_owned else ()
        self.verifier = Path(host.normalized_path(verifier)) if verifier else None
        self.site = host.NGINX_SITE if settings["proxy"] == "nginx_existing" else None
        self.files = (*(host.UNITS / unit for unit in self.units), *self.dropins)
        self.roots = (host.CONFIG, managed_state(), host.PREFIX, self.agent, *self.files, *self.tls)
        # The shared site is captured as /etc/roadmapper/site.conf. Verify the
        # effective copy at the source and republish it through the installer.
        if self.verifier and not any(self.verifier.is_relative_to(root) for root in (host.CONFIG, managed_state())):
            self.roots += (self.verifier,)
        require(not any(a == b or a.is_relative_to(b) or b.is_relative_to(a)
                        for i, a in enumerate(self.roots) for b in self.roots[i + 1:]),
                "Backup roots overlap.")
        self.excluded = (host.CONFIG / "update-pending.json", host.CONFIG / "nginx-loaded")

    def link(self, path, target):
        if path == host.PREFIX / "current":
            return bool(update.HEX.fullmatch(target))
        if os.path.isabs(target):
            return False
        resolved = Path(os.path.normpath(path.parent / target))
        if path.is_relative_to(host.PREFIX):
            rel = path.relative_to(host.PREFIX)
            return len(rel.parts) > 1 and bool(update.HEX.fullmatch(rel.parts[0])) and resolved.is_relative_to(
                host.PREFIX / rel.parts[0])
        return path.is_relative_to(self.agent) and resolved.is_relative_to(self.agent)

    def scan(self, users, fences):
        entries = archive.scan_tree(users, roots=self.roots, exclude=(*self.excluded, *fences), link_allowed=self.link,
                                    root_owned=(host.PREFIX, host.UNITS, *self.tls), link_boundary=self.agent)
        for path, entry in entries.items():
            if stat.S_ISLNK(entry[4]) and path.is_relative_to(host.PREFIX) and path != host.PREFIX / "current":
                require(path.resolve().is_relative_to(host.PREFIX / path.relative_to(host.PREFIX).parts[0]),
                        "A release link escapes the versioned payload.")
        return entries

    def unpack(self, dump, staging, users, target_users):
        uid = {0: 0} | {u["uid"]: target_users[name]["uid"] for name, u in users.items()}
        gid = {0: 0} | {u["gid"]: target_users[name]["gid"] for name, u in users.items()}
        members = archive.unpack_tree(dump, staging, users, roots=self.roots, exclude=self.excluded,
                                      link_allowed=self.link, link_boundary=self.agent, owner_map=(uid, gid))
        require(not any(path.parent in self.dropins and path.name.endswith("roadmapper-update.conf")
                        for path in members), "Backup includes a transient unit fence.")
        return members


def accounts(settings, *, fresh=False, create=False):
    inventory = {}
    for name in (WEB, host.agent_account(settings)):
        if fresh:
            for lookup in (pwd.getpwnam, grp.getgrnam):
                try:
                    lookup(name)
                except KeyError:
                    continue
                raise ValueError(f"Existing service account or group: {name}")
            if not create:
                continue
            host.call("groupadd", "--system", name)
            host.call("useradd", "--system", "--no-create-home", "--home-dir", "/nonexistent",
                      "--shell", "/usr/sbin/nologin", "--gid", name, name)
        user, group = pwd.getpwnam(name), grp.getgrnam(name)
        require(0 < user.pw_uid < 1000 and 0 < user.pw_gid < 1000 and user.pw_gid == group.gr_gid and
                user.pw_dir == "/nonexistent" and user.pw_shell == "/usr/sbin/nologin" and
                not group.gr_mem and all(name not in g.gr_mem for g in grp.getgrall()) and
                sum(p.pw_uid == user.pw_uid or p.pw_gid == group.gr_gid for p in pwd.getpwall()) == 1 and
                sum(g.gr_gid == group.gr_gid for g in grp.getgrall()) == 1, f"Unexpected dedicated account: {name}")
        inventory[name] = dict(uid=user.pw_uid, gid=user.pw_gid)
    return inventory


class Maintenance(update.Update):
    allow_external_agents = True

    def check_spool(self):
        # The maintenance bundle can be in a root-private directory. Execute
        # its installed checker as the Agent without granting bundle access.
        self.user(self.account, "/usr/bin/python3", "-I", "-c",
                  (TOOLS / "update-spool.py").read_text(), self.spool)

    def activate(self):
        safe_db(self.db)
        require(catalog(self.db)[-1] == -1, "The database connection limit is already changed.")
        self.db.admin("ALTER DATABASE roadmapper CONNECTION LIMIT 0")
        try:
            safe_db(self.db)
            self.check_schema_before_switch()
            super().activate()
        finally:
            self.db.admin("ALTER DATABASE roadmapper CONNECTION LIMIT -1")

    def __init__(self, source=""):
        super().__init__(None, source)

    def rollback(self, payload, expected, apply):
        self.load_installed()
        require(update.HEX.fullmatch(self.selected_source) and self.installed in (self.selected_source, expected)
                and self.selected_source != expected, "The selected rollback source is not active.")
        selected = update.controlled(self.prefix / self.selected_source, stat.S_ISDIR)
        require(update.release_info(selected)[0] == PUBLIC_VERSION
                and json.loads((selected / "update-release.json").read_text()) == {"format": update.FORMAT},
                "Rollback requires the selected 3.0.0 update payload.")
        require(update.HEX.fullmatch(expected) and update.digest(payload) == expected, "Rollback payload SHA-256 mismatch.")
        self.target = expected
        self.destination = update.controlled(self.prefix / expected, stat.S_ISDIR)
        with tempfile.TemporaryDirectory(prefix="rollback-") as directory:
            self.candidate = Path(directory)
            update.extract(payload, self.candidate)
            require(update.same_tree(self.candidate, self.destination), "Retained release differs from the verified payload.")
        require(not host.exists(self.destination / "update-release.json"), "Select the retained pre-update release.")
        self.candidate = self.destination
        self.target_version, self.target_build = update.release_info(self.destination)
        self.target_files = update.migrations(self.destination)
        self.check_rollback_schema(update.migrations(selected))
        self.preflight()
        report = f"{self.selected_source} → {expected} | build {self.target_build} | schema {len(self.target_files)}"
        if self.installed == expected:
            print(f"Already verified: {report}")
            return False
        self.idle()
        if apply:
            self.apply()
            print(f"Rollback verified: {report} | journal {self.run_directory}")
        else:
            print(f"Rollback ready: {report}")
        return apply

    def check_rollback_schema(self, source):
        require(self.target_version == INTERNAL_VERSION
                and len(self.target_files) == schema(self.target_version)
                and [(p.name, update.digest(p)) for p in source] ==
                    [(p.name, update.digest(p)) for p in self.target_files]
                and self.db.migration_history() == update.history(self.target_files),
                "Incompatible rollback schema or release family. The database and active release were kept.")

    def check_schema_before_switch(self):
        self.check_rollback_schema(self.source_files)

    def begin(self):
        super().begin()
        self.journal["operation"] = "release rollback" if self.target != self.installed else "standalone backup"
        self.record("quiescence")

    @contextmanager
    def closed_source(self, users):
        self.begin()
        try:
            self.close_web()
            with v1.lock(self.spool / ".lock"):
                self.idle(disconnected=True)
                safe_db(self.db)
                v1.process_fence(users)
                self.db.admin("ALTER DATABASE roadmapper CONNECTION LIMIT 0")
                try:
                    safe_db(self.db)
                    self.check_fences()
                    self.check_stopped(self.units)
                    yield
                    safe_db(self.db)
                    v1.process_fence(users)
                    self.check_stopped(self.units)
                finally:
                    self.db.admin("ALTER DATABASE roadmapper CONNECTION LIMIT -1")
        finally:
            failed = self.phase
            try:
                self.recover_source(failed)
            except Exception:
                self.journal["failed_phase"] = failed
                self.record("backup source recovery failed")
                raise
            self.record(f"backup source resumed ({failed})")

    def local_layout(self, tls_owned, declared_verifier):
        effective = [self.effective(u, "Unit", "DropInPaths")[0] for u in self.units]
        dropins = []
        for unit, paths in zip(self.units, effective):
            parent = host.UNITS / (unit + ".d")
            if host.exists(parent):
                dropins.append(unit)
            require(set(map(Path, paths)) == (set(parent.iterdir()) if host.exists(parent) else set()) and
                    all(Path(p).parent == parent and Path(p).suffix == ".conf" for p in paths),
                    f"Effective unit overrides are outside the reserved unit directory: {unit}")
        pid = self.process(update.WEB_UNIT, self.source / "bin/node")
        verifier = effective_verifier(pid)
        if verifier:
            path = Path(host.normalized_path(verifier))
            require(path.resolve(strict=True) == path and (declared_verifier == path or
                    any(path.is_relative_to(root) for root in (host.CONFIG, managed_state()))),
                    "Declare the exact installation-owned MCP verifier path.")
            info = archive.regular(path, 65)
            require(not info.st_mode & 0o077 and re.fullmatch(rb"[a-f0-9]{64}\n?", path.read_bytes()),
                    "MCP verifier is not a private SHA-256 verifier.")
            self.path(WEB, "-r", path)
        require(declared_verifier is None or declared_verifier == Path(verifier),
                "Declared MCP verifier differs from the effective web setting.")
        layout = Layout(self.settings, tls_owned, verifier, dropins)
        if layout.site:
            require(layout.site.read_bytes() == (self.config / "site.conf").read_bytes(),
                    "The effective shared site differs from the reserved Roadmapper site.")
        for path in layout.tls:
            archive.regular(path)
            update.controlled(path, stat.S_ISREG, private=path == layout.tls[1])
        return layout, verifier, dropins

    def full_backup(self, args):
        self.load_installed()
        private(args.directory)
        self.target = self.installed
        self.target_build, self.target_version = self.source_build, self.source_version
        self.candidate, self.target_files = self.source, self.source_files
        self.preflight()
        check_web_database_environment(self)
        self.idle()
        users = accounts(self.settings)
        layout, verifier, dropins = self.local_layout(args.tls_scope == "owned", args.mcp_verifier)
        archive.backup_destination(args.directory, (*layout.roots, host.STATE))
        database = catalog(self.db)
        require(database[-1] == -1, "The Roadmapper database connection limit is already changed.")
        db_layout(self.db)
        with tempfile.TemporaryDirectory(prefix=".roadmapper-incomplete-", dir=args.directory) as directory:
            scratch = Path(directory)
            with self.closed_source(users):
                self.record("standalone backup capture")
                fences = tuple(path for path, _ in self.fences)
                entries = layout.scan(users, fences)
                archive.check_backup_alias(args.directory, entries)
                git = git_state(self.db, self.agent_id, self.account, layout.workspace, entries)
                contents = table_hashes(self.db, scratch)
                self.db.dump(scratch / "roadmapper.dump", "--exclude-table-data=public.operator_sessions",
                             "--lock-wait-timeout=5000")
                archive.tree_archive(scratch / "filesystem.tar", entries)
                require(entries == layout.scan(users, fences) and contents == table_hashes(self.db, scratch) and
                        self.db.migration_history() == update.history(self.source_files),
                        "Database or filesystem changed during capture.")
                external_agents = self.db.rows(f"SELECT id FROM public.agents WHERE id <> '{self.agent_id}' ORDER BY id").splitlines()
            stamp = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
            manifest = dict(format=FORMAT, backup_id=str(uuid.uuid4()), completed_at=stamp, machine_id=machine_id(),
                            host=os.uname().nodename, agent_id=self.agent_id, external_agents=external_agents,
                            roots=list(map(str, layout.roots)), verifier=verifier, dropins=dropins,
                            tls_scope=args.tls_scope, retention="managed" if args.retention_managed else "protected",
                            reservation=self.settings, pg_cluster=self.db.endpoint()[1], database=database,
                            migration_history=update.history(self.source_files), migrations=migration_hashes(self.source_files),
                            release=self.source_version, build=self.source_build, system_users=users,
                            tables=contents, git=git, components={p: archive.digest(scratch / p) for p in v1.PARTS})
            validate(manifest, machine_id(), self.agent_id)
            name = f"roadmapper-{stamp.replace(':', '')}-{manifest['backup_id']}.tar"
            staged = scratch / name
            v1.archive_parts(scratch, staged, manifest)
            v1.check_published(staged, manifest)
            checksum = archive.digest(staged)
            os.link(staged, args.directory / name)
            archive.sync_fs(args.directory)
            print(f"Verified backup {args.directory / name}\nSHA-256 {checksum}")
            return args.directory / name, checksum


def effective_verifier(pid):
    key = b"ROADMAP_MCP_CREDENTIAL_FILE="
    return next((os.fsdecode(item[len(key):])
                 for item in Path(f"/proc/{pid}/environ").read_bytes().split(b"\0")
                 if item.startswith(key)), "")


def migration_hashes(paths):
    return {path.name: update.digest(path) for path in paths}


def validate(manifest, machine, agent):
    settings = manifest["reservation"]
    names = {WEB, host.agent_account(settings)}
    users = manifest["system_users"]
    require(manifest["format"] == FORMAT and manifest["machine_id"] == machine and MACHINE.fullmatch(machine)
            and manifest["agent_id"] == agent and archive.UUID.fullmatch(agent)
            and archive.UUID.fullmatch(manifest["backup_id"]) and CLUSTER.fullmatch(manifest["pg_cluster"])
            and update.HEX.fullmatch(settings["payload_sha256"]) and settings["pg_major"] in (16, 18)
            and schema(manifest["release"])
            and manifest["migration_history"] == migration_history()
            and manifest["migrations"] == {name: digest for digest, name in migration_manifest()}
            and set(users) == names and all(type(u[k]) is int and 0 < u[k] < 1000 for u in users.values() for k in ("uid","gid"))
            and all(len({u[k] for u in users.values()}) == len(names) for k in ("uid","gid"))
            and manifest["tls_scope"] in ("owned", "external") and manifest["retention"] in ("managed", "protected")
            and set(manifest["components"]) == set(v1.PARTS) and
            all(update.HEX.fullmatch(sha) for sha in manifest["components"].values()), "Unsupported recovery manifest.")
    return Layout(settings, manifest["tls_scope"] == "owned", manifest["verifier"], manifest["dropins"])


def restore_journal():
    return host.STATE / "restore-pending.json"


def record(data):
    update.save(restore_journal(), (json.dumps(data, sort_keys=True) + "\n").encode())


def read_bundle(path, expected, scratch):
    private(path.parent)
    info = archive.regular(path)
    require(info.st_uid == os.geteuid() and stat.S_IMODE(info.st_mode) == 0o600, "Restore archive must be private.")
    local = scratch / "archive.tar"
    shutil.copyfile(path, local)
    require(update.HEX.fullmatch(expected) and archive.digest(local) == expected, "Backup archive SHA-256 mismatch.")
    with tarfile.open(local, "r:") as source:
        for member in v1.verified_members(source):
            with source.extractfile(member) as src, (scratch / member.name).open("xb") as dest:
                shutil.copyfileobj(src, dest, length=1024 * 1024)
    manifest = archive.read_json(scratch / "manifest.json", 32 * 1024 * 1024)
    layout = validate(manifest, manifest["machine_id"], manifest["agent_id"])
    require(manifest["roots"] == list(map(str, layout.roots)), "Backup paths differ from the selected profile.")
    require(all(archive.digest(scratch / n) == checksum for n, checksum in manifest["components"].items()),
            "Backup component SHA-256 mismatch.")
    return manifest, layout


def target_settings(manifest, socket, port):
    settings = dict(manifest["reservation"])
    host.canonical_origin(settings["origin"])
    settings.pop("pg_cluster", None)
    settings["socket"] = host.normalized_path(socket)
    require(Path(socket).resolve(strict=True) == Path(socket) and Path(socket).is_dir(),
            "Use a canonical target PostgreSQL socket directory.")
    settings["pg_port"] = host.port(port)
    if settings["ca_file"]:
        settings["ca_file"] = str(host.CONFIG / "agent-ca.pem")
    return settings


def check_units(layout):
    for unit in layout.units:
        require(host.sysprop(unit, "LoadState") == "not-found" and not host.sysprop(unit, "DropInPaths") and
                not host.exists(host.UNITS / unit) and not host.exists(host.UNITS / (unit + ".d")),
                f"Existing target unit or override: {unit}")


def fresh_target(layout, settings, db, manifest):
    for root in (host.CONFIG, host.PREFIX, host.STATE, layout.agent, *layout.files, *layout.tls,
                 *((layout.site,) if layout.site else ()),
                 *((layout.verifier,) if layout.verifier in layout.roots else ())):
        archive.safe_directory(root.parent)
        require(not host.exists(root), f"Existing target path: {root}")
    check_units(layout)
    accounts(settings, fresh=True)
    require(db.preflight() != manifest["pg_cluster"], "Restore requires a separate target PostgreSQL cluster.")
    host.ensure_free_port("127.0.0.1", settings["web_port"])
    if layout.site:
        host.nginx_preflight(settings, host.call(*host.nginx_command(), "-T"), layout.site)
    else:
        host.ensure_free_port(settings["listen"], settings["https_port"])


def publish(source, target):
    """Publish without replacing either files or directories at the target."""
    if source.is_dir() and not source.is_symlink():
        target.mkdir(mode=0o700)
        for entry in source.iterdir():
            publish(entry, target / entry.name)
    elif source.is_symlink():
        target.symlink_to(os.readlink(source))
    else:
        with source.open("rb") as src, target.open("xb") as dest:
            shutil.copyfileobj(src, dest, length=1024 * 1024)
    info = source.lstat()
    os.chown(target, info.st_uid, info.st_gid, follow_symlinks=False)
    if not source.is_symlink():
        target.chmod(stat.S_IMODE(info.st_mode))
    os.utime(target, ns=(info.st_atime_ns, info.st_mtime_ns), follow_symlinks=False)


def staged(path, sandbox):
    return sandbox / path.relative_to("/")


def check_restored_access(operation, layout, settings):
    agent = host.agent_account(settings)
    for user, flags, path in (
        (WEB, ("-w", "-x"), managed_state()),
        (agent, ("-r",), host.CONFIG / "agent.json"),
        (agent, ("-w", "-x"), layout.agent / "spool"),
        (agent, ("-w", "-x"), layout.workspace / "local"),
    ):
        for flag in flags:
            operation.path(user, flag, path)
    for user, flag, path in (
        (agent, "-x", managed_state()),
        (WEB, "-x", layout.agent / "spool"),
        (WEB, "-x", layout.workspace),
        (WEB, "-w", host.CONFIG),
        (agent, "-w", host.CONFIG),
        *((user, "-r", path) for user in (WEB, agent) for path in (
            host.CONFIG, host.CONFIG / "agent-token", host.CONFIG / "agent-id",
            host.CONFIG / "database.env", host.CONFIG / "install.json",
            restore_journal(), host.STATE / "restore-units")),
    ):
        operation.user(user, "test", "!", flag, path)
    if layout.verifier:
        info = archive.regular(layout.verifier, 65)
        require(not info.st_mode & 0o077 and re.fullmatch(rb"[a-f0-9]{64}\n?", layout.verifier.read_bytes()),
                "Restored MCP verifier is not a private SHA-256 verifier.")
        operation.path(WEB, "-r", layout.verifier)
        operation.user(agent, "test", "!", "-r", layout.verifier)


def target_tls(settings, ca):
    """External target inputs are read-only, including on a dedicated host."""
    tls = dict(settings, ca_file=ca)
    for field in ("certificate", "key", "ca_file"):
        path = Path(host.normalized_path(tls[field]))
        require(str(path) == tls[field], f"Use a canonical target TLS path: {path}")
        archive.safe_directory(path.parent)
        info = archive.regular(path, 65536 if field == "ca_file" else None)
        require(info.st_uid == os.geteuid() and not info.st_mode & 0o022 and
                (field != "key" or stat.S_IMODE(info.st_mode) == 0o600),
                f"Unsafe target TLS permissions: {path}")
        if field != "key":
            require(re.fullmatch(rb"(?:\s*-----BEGIN CERTIFICATE-----[a-zA-Z0-9+/=\s]+"
                                 rb"-----END CERTIFICATE-----)+\s*", path.read_bytes()),
                    f"Use a certificate-only PEM file: {path}")
    if settings["proxy"] == "nginx_private":
        for field in ("certificate", "key"):
            host.private_proxy_tls_path(settings[field], field)
    host.tls_check(tls)
    # Check that a TLS server can load the entire chain without prompting.
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(tls["certificate"], tls["key"], password=b"")
    return tls


def relocate(settings, args):
    tls = dict(mode=settings["proxy"], listen=args.target_listen, certificate=args.target_certificate,
               key=args.target_key, ca_file=args.target_ca)
    selected = host.validate(dict(host_mode=settings["host_mode"], origin=args.target_origin, tls=tls,
                                  web_port=settings["web_port"], pg_major=settings["pg_major"],
                                  payload_sha256=settings["payload_sha256"]), host.PREFIX)
    for key in ("origin", "authority", "hostname", "https_port", "listen", "certificate", "key"):
        settings[key] = selected[key]
    settings["ca_file"] = str(host.CONFIG / "agent-ca.pem")
    check_local_origin(settings)


def rendered(name, settings):
    # Only the two installer templates with simple rm_settings fields are supported.
    template = (Path(__file__).resolve().parent.parent / "templates" / (name + ".j2")).read_text()
    return re.sub(r"{{ rm_settings\.([a-z_]+) }}", lambda m: str(settings[m[1]]), template).encode()


def private_proxy_files(settings):
    if settings["proxy"] != "nginx_private":
        return {}
    template = Path(__file__).resolve().parent.parent / "templates/nginx.conf.j2"
    return {
        host.CONFIG / "nginx.conf": template.read_bytes().replace(b"{{ rm_config }}", bytes(host.CONFIG)),
        host.CONFIG / "site.conf": rendered("site.conf", settings),
    }


def check_private_proxy(root, settings):
    for path, expected in private_proxy_files(settings).items():
        actual = staged(path, root)
        require(actual.resolve(strict=True) == actual and stat.S_IMODE(archive.regular(actual).st_mode) == 0o600
                and actual.read_bytes() == expected, f"Unexpected managed network configuration: {path}")


def network_files(settings, agent_id):
    return {
        host.CONFIG / "database.env": rendered("database.env", settings),
        host.CONFIG / "site.conf": rendered("site.conf", settings),
        host.CONFIG / "agent.json": (json.dumps(host.local_agent_files(settings, agent_id), indent=2) + "\n").encode(),
        host.agent_state(settings) / "spool/identity.json":
            (json.dumps(f"{agent_id} {settings['origin']}/api/agent/v1/pull") + "\n").encode(),
    }


def check_network_files(root, settings, agent_id):
    for path, expected in network_files(settings, agent_id).items():
        actual = staged(path, root)
        require(actual.resolve(strict=True) == actual, f"Unexpected managed network path: {path}")
        info = archive.regular(actual)
        require(actual.read_bytes().rstrip(b"\n") == expected.rstrip(b"\n"),
                f"Unexpected managed network configuration: {path}")
        expected_mode = 0o640 if path.name == "agent.json" else 0o600
        require(stat.S_IMODE(info.st_mode) == expected_mode, f"Unsafe managed network file mode: {path}")
    if settings["ca_file"]:
        trust = staged(host.CONFIG / "agent-ca.pem", root)
        info = archive.regular(trust, 65536)
        agent = staged(host.CONFIG / "agent.json", root).stat()
        require((info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode)) == (agent.st_uid, agent.st_gid, 0o640),
                "Unsafe Agent trust bundle ownership or mode.")


def map_network(root, settings, agent_id, ca):
    # Work only in the private extraction. Keep the mapped owners and modes.
    for path, contents in network_files(settings, agent_id).items():
        staged(path, root).write_bytes(contents)
    dest = staged(Path(settings["ca_file"]), root)
    if host.exists(dest):
        archive.regular(dest)
    dest.write_bytes(Path(ca).read_bytes())
    agent = staged(host.CONFIG / "agent.json", root).stat()
    os.chown(dest, agent.st_uid, agent.st_gid)
    dest.chmod(0o640)


def target_binding(settings, tls, ca_source):
    binding = dict(reservation=json.loads(host.identity(settings)), ca_source=ca_source,
                   tls={field: archive.digest(Path(tls[field])) for field in ("certificate", "key", "ca_file")
                        if tls[field]})
    if settings["proxy"] == "nginx_private":
        binding["private_proxy"] = {path.name: hashlib.sha256(content).hexdigest()
                                    for path, content in private_proxy_files(settings).items()}
    return hashlib.sha256(json.dumps(binding, sort_keys=True).encode()).hexdigest()


def describe_target(settings):
    print(f"Target {settings['origin']} | listen {settings['listen']}:{settings['https_port']} | "
          f"PostgreSQL {settings['socket']}:{settings['pg_port']} | certificate {settings['certificate']} | "
          f"key {settings['key']} | trust {settings['ca_file'] or 'system'}")


def restore(args):
    with tempfile.TemporaryDirectory(prefix="roadmapper-restore-") as directory:
        scratch = Path(directory)
        manifest, source_layout = read_bundle(args.archive, args.sha256, scratch)
        machine = machine_id()
        require(machine != manifest["machine_id"], "Restore requires a different target machine identity.")
        settings = target_settings(manifest, args.socket, args.port)
        ca = getattr(args, "target_ca", None)
        layout = source_layout
        if ca:
            relocate(settings, args)
            tls = target_tls(settings, ca)
            layout = Layout(settings, False, manifest["verifier"], manifest["dropins"])
        db = Database(settings, host.CONFIG, host.STATE, host.PREFIX / "current")
        fresh_target(layout, settings, db, manifest)
        cluster = db.endpoint()[1]
        db.settings["pg_cluster"] = cluster
        approval = f"restore:{manifest['backup_id']}:{machine}:{cluster}:{args.sha256}"
        dump = scratch / "roadmapper.dump"
        listing = pg_restore(db, dump, "--list").decode()
        require("; " in listing and re.search(r"^;\s+dbname: roadmapper$", listing, re.M),
                "Archive lacks the selected Roadmapper database.")
        sandbox = scratch / "tree"
        sandbox.mkdir()
        # Validate all members and release metadata before any target writes.
        archived_users = manifest["system_users"]
        source_layout.unpack(scratch / "filesystem.tar", sandbox, archived_users, archived_users)
        cfg = staged(host.CONFIG, sandbox)
        tree = staged(host.PREFIX / settings["payload_sha256"], sandbox)
        require((cfg / "install.json").read_bytes() == host.identity(manifest["reservation"])
                and os.readlink(staged(host.PREFIX / "current", sandbox)) == settings["payload_sha256"]
                and update.release_info(tree) == (manifest["release"], manifest["build"])
                and migration_hashes(update.migrations(tree)) == manifest["migrations"],
                "Archived release, reservation or migration files differ from the manifest.")
        check_private_proxy(sandbox, manifest["reservation"])
        if ca:
            check_network_files(sandbox, manifest["reservation"], manifest["agent_id"])
            host.call("/usr/bin/python3", "-I", TOOLS / "update-spool.py", staged(layout.agent / "spool", sandbox))
        else:
            tls = dict(settings)
            for key in ("certificate", "key", "ca_file"):
                value = settings[key]
                if value and (key == "ca_file" or layout.tls):
                    tls[key] = str(staged(Path(value), sandbox))
            host.tls_check(tls)
        binding = target_binding(settings, tls, ca)
        approval += ":" + binding
        describe_target(dict(settings, ca_file=ca or settings["ca_file"]))
        if args.confirm is None:
            print(f"Restore preflight ready. Explicit confirmation: {approval}")
            return approval
        require(args.confirm == approval, "Restore confirmation does not match this archive, target machine and cluster.")
        fresh_target(layout, settings, db, manifest)
        if ca:
            check_local_origin(settings)
            require(target_binding(settings, target_tls(settings, ca), ca) == binding,
                    "Target TLS inputs changed after confirmation.")
        # mkdir is filtered by the maintenance umask. Match the installer:
        # services can traverse the root-owned parent, private children retain
        # their mapped permissions.
        host.STATE.mkdir(mode=0o700)
        os.chown(host.STATE, 0, 0)
        host.STATE.chmod(0o755)
        journal = dict(phase="creating accounts", backup_id=manifest["backup_id"], sha256=args.sha256, machine=machine,
                       cluster=cluster, binding=binding, ca_source=ca, payload=settings["payload_sha256"], profile=profile(settings),
                       agent_id=manifest["agent_id"], migrations=manifest["migrations"], verifier=manifest["verifier"])
        record(journal)
        try:
            users = accounts(settings, fresh=True, create=True)
            saved_units = host.STATE / "restore-units"
            saved_units.mkdir(mode=0o700)
            journal["phase"] = "publishing private files"
            record(journal)
            # Re-extract with local service-account IDs.
            mapped = scratch / "mapped"
            mapped.mkdir()
            members = source_layout.unpack(scratch / "filesystem.tar", mapped, archived_users, users)
            if ca:
                map_network(mapped, settings, manifest["agent_id"], ca)
                require(target_binding(settings, dict(settings, ca_file=str(staged(Path(settings["ca_file"]), mapped))),
                                       ca) == binding, "Target TLS inputs changed during restore.")
                for path in source_layout.tls:
                    del members[path]
            check_private_proxy(mapped, settings)
            for root in layout.roots:
                target = saved_units / root.name if root in layout.files else root
                publish(staged(root, mapped), target)
            for path, member in members.items():
                root = next(r for r in layout.roots if path.is_relative_to(r))
                base = saved_units / root.name if root in layout.files else root
                installed = base / path.relative_to(root)
                if member.isfile():
                    require(archive.digest(installed) == archive.digest(staged(path, mapped)),
                            f"Published file differs: {path}")
            update.save(host.CONFIG / "install.json", host.identity(settings))
            if not ca:
                env = host.CONFIG / "database.env"
                content = env.read_text().splitlines(keepends=True)
                for key, value in (("PGHOST", settings["socket"]), ("PGPORT", settings["pg_port"])):
                    require(sum(line.startswith(key + "=") for line in content) == 1, f"Unexpected {key} in web environment.")
                    content = [f"{key}={value}\n" if line.startswith(key + "=") else line for line in content]
                update.save(env, "".join(content).encode())
            else:
                check_network_files(Path("/"), settings, manifest["agent_id"])
            check_restored_access(Maintenance(), layout, settings)
            # The source cluster's marker must never be treated as target ownership.
            (host.CONFIG / "database-id").unlink()
            journal["phase"] = "creating database roles and restoring data"
            record(journal)
            db.setup_roles()
            require(catalog(db) == manifest["database"], "Target database locale, encoding or defaults differ.")
            db.admin("ALTER DATABASE roadmapper CONNECTION LIMIT 0")
            pg_restore(db, dump, "--dbname=roadmapper", "--single-transaction", "--exit-on-error")
            safe_db(db)
            db_layout(db)
            require(db.migration_history() == manifest["migration_history"] and table_hashes(db, scratch) == manifest["tables"]
                    and db.rows("SELECT count(*) FROM public.operator_sessions") == "0",
                    "Restored database differs from its manifest.")
            local = db.agent_id()
            identity = hashlib.sha256((host.CONFIG / "agent-token").read_bytes().rstrip(b"\n")).hexdigest()
            require(local == manifest["agent_id"] and
                    db.rows(f"SELECT encode(token_sha256,'hex') FROM public.agents WHERE id='{local}' AND enabled") == identity,
                    "Restored local agent credential verifier differs.")
            require(git_state(db, local, host.agent_account(settings), layout.workspace, members) == manifest["git"],
                    "Restored Git refs, worktrees or workspace assignments differ.")
            db.rows(f"UPDATE public.agents SET enabled=false WHERE id <> '{local}' AND enabled", owner=True)
            for root in (host.STATE, *layout.roots):
                if root not in layout.files:
                    archive.sync_fs(root)
            if layout.verifier:
                journal["verifier_sha256"] = archive.digest(layout.verifier)
            journal["phase"] = "ready offline"
            record(journal)
        except Exception:
            print(f"Restore stopped during {journal['phase']}. Target held offline. See {restore_journal()}.", file=sys.stderr)
            raise
        print(f"Restore verified offline. Units held in {saved_units}.")
        return approval


def check_local_origin(settings):
    addresses = {address["local"] for interface in json.loads(host.call("ip", "-j", "-4", "address", "show"))
                 for address in interface["addr_info"] if address["family"] == "inet"}
    resolved = {entry[4][0] for entry in socket.getaddrinfo(settings["hostname"], settings["https_port"],
                                                           type=socket.SOCK_STREAM)}
    permitted = addresses if settings["listen"] == "0.0.0.0" else addresses & {settings["listen"]}
    require(resolved and resolved <= permitted, "The restored Origin must resolve only to its local target listener.")


def check_web_database_environment(operation):
    files, unset = operation.effective(update.WEB_UNIT, "Service", "EnvironmentFiles", "UnsetEnvironment")
    keys = {"PGHOST", "PGPORT", "PGDATABASE", "PGUSER", "ROADMAP_ORIGIN", "ROADMAP_PORT"}
    require(files == [[str(host.CONFIG / "database.env"), False]]
            and not any(entry.split("=", 1)[0] in keys for entry in unset),
            "The restored web unit must use the reserved database environment file.")


def wait_for_web(operation):
    for attempt in range(25):
        try:
            pid = operation.process(update.WEB_UNIT, operation.source / "bin/node")
            operation.http(operation.source_version, operation.source_build, pid)
            return pid
        except (ValueError, OSError, subprocess.SubprocessError):
            if attempt == 24:
                raise
            time.sleep(1)


def check_effective_account(pid, account, identity):
    status = Path(f"/proc/{pid}/status").read_text().splitlines()
    ids = {fields[0]: fields[1:] for line in status if (fields := line.split())
           and fields[0] in ("Uid:", "Gid:", "Groups:")}
    require(ids["Uid:"] == [str(identity["uid"])] * 4 and ids["Gid:"] == [str(identity["gid"])] * 4
            and set(ids["Groups:"]) <= {str(identity["gid"])}, f"Unexpected effective IDs for {account}.")


def remove_published(path, identity, digest):
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and (info.st_dev, info.st_ino) == tuple(identity)
            and update.digest(path) == digest, f"Published file changed. Inspect {path} before recovery.")
    path.unlink()
    update.sync_dir(path.parent)


def withdraw_shared_site(settings, site, receipt, marker):
    remove_published(site, receipt["identity"], receipt["sha256"])
    nginx = host.nginx_command()
    require(f"# configuration file {site}:" not in host.call(*nginx, "-T"),
            "The removed Roadmapper site is still in the Nginx configuration.")
    host.call("systemctl", "reload", "nginx.service")
    # A successful reload command can merely have queued a HUP. Verify the
    # old workers have released the previously reserved listening endpoint.
    for attempt in range(25):
        try:
            with socket.socket() as probe:
                probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                probe.bind((settings["listen"], settings["https_port"]))
                probe.listen(1)
            break
        except OSError:
            if attempt == 24:
                raise ValueError("Shared Nginx still owns the Roadmapper listener after reload.") from None
            time.sleep(1)
    require(host.nginx_command() == nginx and not host.exists(site),
            "Shared Nginx or the Roadmapper site changed during recovery.")
    if marker:
        remove_published(host.CONFIG / "nginx-loaded", *marker)


def hold_failed_activation(operation, layout, data, requested, marker):
    failures = []

    def attempt(label, action):
        try:
            action()
        except Exception as error:
            failures.append(label)
            print(f"Activation recovery could not verify {label} ({type(error).__name__}).", file=sys.stderr)

    def fence_database():
        operation.db.admin("ALTER DATABASE roadmapper CONNECTION LIMIT 0")
        require(catalog(operation.db)[-1] == 0, "Restored database connection fence could not be verified.")

    attempt("database connection fence", fence_database)
    for unit in reversed(requested):
        attempt(unit, partial(operation.stop, unit))
    attempt("database client drain", partial(safe_db, operation.db))
    if "published_site" in data:
        attempt("shared Nginx withdrawal", partial(withdraw_shared_site, operation.settings,
                                                   layout.site, data["published_site"], marker))
    elif layout.site and host.exists(layout.site):
        failures.append("unidentified shared Nginx site")
    data["phase"] = "activation recovery unverified" if failures else "activation failed offline"
    data["recovery_failures"] = failures
    record(data)
    print(f"Restore activation failed. Inspect {restore_journal()} before further action.", file=sys.stderr)


def activate(args):
    data = archive.read_json(update.controlled(restore_journal(), stat.S_ISREG, private=True))
    require(data["phase"] == "ready offline", "Restore is not ready for activation. Inspect its private journal.")
    operation = Maintenance()
    operation.load_installed()
    require(data["machine"] == machine_id() and data["cluster"] == operation.db.preflight(require_reservation=True)
            and data["payload"] == operation.installed and data["profile"] == list(operation.units)
            and data["migrations"] == migration_hashes(operation.source_files)
            and operation.db.migration_history() == update.history(operation.source_files)
            and data["agent_id"] == operation.agent_identity(), "Restore target identity or schema changed.")
    operation.db.check_schema()
    config = archive.read_json(host.CONFIG / "agent.json")
    require(config == host.local_agent_files(operation.settings, data["agent_id"]),
            "Restored Agent config differs from the reserved Origin or paths.")
    layout = Layout(operation.settings, False, data["verifier"], [])
    check_restored_access(operation, layout, operation.settings)
    if layout.verifier:
        require(archive.digest(layout.verifier) == data["verifier_sha256"], "Restored MCP verifier changed.")
    settings = operation.settings
    check_private_proxy(Path("/"), settings)
    if data["ca_source"]:
        check_local_origin(settings)
        check_network_files(Path("/"), settings, data["agent_id"])
        tls = target_tls(settings, data["ca_source"])
        require(Path(tls["ca_file"]).read_bytes() == Path(settings["ca_file"]).read_bytes(),
                "Installed Agent trust differs from target CA.")
        operation.path(operation.account, "-r", Path(settings["ca_file"]))
    require(target_binding(settings, settings, data["ca_source"]) == data["binding"],
            "Restore target parameters or TLS files changed.")
    require(operation.db.rows("SELECT count(*) FROM public.agents WHERE enabled") == "1",
            "External agent registration enabled on restore target.")
    describe_target(settings)
    confirm = f"activate-source-fenced:{data['backup_id']}:{data['machine']}:{data['cluster']}:{data['sha256']}:{data['binding']}"
    if args.confirm is None:
        print(f"Activation requires fencing the source Agent and isolating the target Origin. Confirm with {confirm}")
        return confirm
    require(args.confirm == confirm, "Activation confirmation must identify this target and attest source fencing.")
    check_local_origin(operation.settings)
    check_units(layout)
    identities = accounts(operation.settings)
    host.ensure_free_port("127.0.0.1", operation.settings["web_port"])
    if layout.site:
        archive.safe_directory(layout.site.parent)
        require(not host.exists(layout.site), f"Existing target site: {layout.site}")
        host.nginx_preflight(operation.settings, host.call(*host.nginx_command(), "-T"), layout.site)
    else:
        host.ensure_free_port(operation.settings["listen"], operation.settings["https_port"])
    host.tls_check(operation.settings)
    require(catalog(operation.db)[-1] == 0, "Restored database lost its offline connection fence.")
    safe_db(operation.db)
    saved_units = host.STATE / "restore-units"
    data["phase"] = "activation in progress"
    record(data)
    requested = []
    marker = None
    try:
        for entry in sorted(saved_units.iterdir()):
            require(entry.name in {name + suffix for name in layout.units for suffix in ("", ".d")},
                    "Unexpected held unit file.")
            publish(entry, host.UNITS / entry.name)
        operation.manager("daemon-reload")
        operation.preflight_units()
        check_web_database_environment(operation)
        if layout.site:
            nginx = host.nginx_command()
            host.nginx_preflight(operation.settings, host.call(*nginx, "-T"), layout.site)
            content = (host.CONFIG / "site.conf").read_bytes()
            identity = host.atomic(layout.site, content, 0o644, exclusive=True)
            data["published_site"] = dict(identity=identity, sha256=hashlib.sha256(content).hexdigest())
            update.sync_dir(layout.site.parent)
            record(data)
            checked = subprocess.run([*nginx, "-T"], check=True, timeout=30, text=True, capture_output=True)
            require(f"# configuration file {layout.site}:" in checked.stdout
                    and "conflicting server name" not in checked.stderr,
                    "Shared Nginx did not accept the restored Roadmapper site.")
            host.call("systemctl", "reload", "nginx.service")
        operation.agent_id = data["agent_id"]
        operation.db.admin("ALTER DATABASE roadmapper CONNECTION LIMIT -1")
        requested.extend(unit for unit in operation.units if unit != operation.agent_unit)
        operation.manager("start", *requested)
        pid = wait_for_web(operation)
        check_effective_account(pid, WEB, identities[WEB])
        check_local_origin(operation.settings)
        stamp = time.time()
        requested.append(operation.agent_unit)
        operation.manager("start", operation.agent_unit)
        operation.ready(operation.source, operation.source_version, operation.source_build, stamp, "Restored release")
        agent_pid = operation.process(operation.agent_unit, operation.source / "bin/roadmapper-agent")
        check_effective_account(agent_pid, operation.account, identities[operation.account])
        pid = operation.process(update.WEB_UNIT, operation.source / "bin/node")
        require(effective_verifier(pid) == data["verifier"], "Effective MCP verifier path differs after activation.")
        operation.target_version, operation.candidate = operation.source_version, operation.source
        # Keep this activation's journal in place through all live checks.
        operation._check_live_installation()
        if layout.site:
            content = data["published_site"]["sha256"].encode()
            identity = host.atomic(host.CONFIG / "nginx-loaded", content, exclusive=True)
            marker = (identity, hashlib.sha256(content).hexdigest())
        data["phase"] = "activated and verified"
        record(data)
        restore_journal().rename(host.STATE / "restore-verified.json")
    except (Exception, KeyboardInterrupt):
        hold_failed_activation(operation, layout, data, requested, marker)
        raise
    update.sync_dir(host.STATE)
    print(f"Restored release verified: {operation.installed} | agent {operation.agent_id}")


def parse_args(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--check-only", action="store_true", help=argparse.SUPPRESS)
    modes = parser.add_subparsers(dest="action", required=True)
    backup = modes.add_parser("backup", allow_abbrev=False)
    backup.add_argument("directory", type=Path)
    backup.add_argument("--tls-scope", choices=("owned", "external"), required=True)
    backup.add_argument("--mcp-verifier", type=Path)
    backup.add_argument("--retention-managed", action="store_true")
    recovery = modes.add_parser("restore", allow_abbrev=False)
    recovery.add_argument("archive", type=Path)
    recovery.add_argument("sha256")
    recovery.add_argument("--socket", required=True)
    recovery.add_argument("--port", required=True, type=int)
    recovery.add_argument("--confirm")
    target_options = ("origin", "listen", "certificate", "key", "ca")
    for option in target_options:
        recovery.add_argument("--target-" + option)
    modes.add_parser("activate", allow_abbrev=False).add_argument("--confirm")
    rollback = modes.add_parser("rollback", allow_abbrev=False)
    rollback.add_argument("source")
    rollback.add_argument("payload", type=Path)
    rollback.add_argument("sha256")
    rollback.add_argument("--apply", action="store_true")
    expiry = modes.add_parser("retention", allow_abbrev=False)
    expiry.add_argument("directory", type=Path)
    expiry.add_argument("days", type=int)
    expiry.add_argument("--apply", action="store_true")
    args = parser.parse_args(argv)
    if args.action == "restore":
        inputs = [getattr(args, "target_" + name) for name in target_options]
        if any(value is not None for value in inputs) and not all(inputs):
            parser.error("Provide target Origin, listener, certificate, key and CA together.")
    if args.check_only and (args.action == "backup" or getattr(args, "apply", False)
                            or getattr(args, "confirm", None) is not None):
        parser.error("Check Mode only validates arguments for non-mutating operations.")
    return args


def cli():
    args = parse_args()
    if args.check_only:
        print("Read-only argument validation passed. Host checks were skipped.")
        return
    require(os.geteuid() == 0, "Run the local maintenance helper as root.")
    os_release = platform.freedesktop_os_release()
    require(os_release.get("ID") == "ubuntu" and os_release.get("VERSION_ID") == "26.04"
            and platform.machine() == "x86_64", "V3 recovery requires Ubuntu 26.04 amd64.")
    os.umask(0o077)
    with v1.lock(Path("/run/lock"), os.O_DIRECTORY):
        if args.action == "backup":
            Maintenance().full_backup(args)
        elif args.action == "restore":
            restore(args)
        elif args.action == "activate":
            activate(args)
        elif args.action == "rollback":
            Maintenance(args.source).rollback(args.payload, args.sha256, args.apply)
        else:
            update.require_no_pending_restore()
            operation = Maintenance()
            operation.load_installed()
            retention.expire(args.directory, args.days, args.apply, operation.agent_identity(), retention_destination,
                             inspect_archive=partial(retention.inspect, validate=validate))


if __name__ == "__main__":
    try:
        cli()
    except (ValueError, KeyError, TypeError, OSError, archive.Refused, tarfile.TarError, subprocess.SubprocessError) as error:
        sys.exit(f"Roadmapper recovery: {error}")
