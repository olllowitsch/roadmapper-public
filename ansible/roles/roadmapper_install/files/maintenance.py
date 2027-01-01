"""Verify V4 installations and quiesce local services for a consistent backup."""
import hashlib
import json
import os
from pathlib import Path
import re
import signal
import stat
import subprocess
import tarfile
import tempfile
import time

import host
from release_version import SCHEMA, check_migrations, schema
from database import DB, OWNER, WEB, Database

WEB_UNIT = "roadmapper.service"
FENCE_NAME = "90-roadmapper-backup.conf"
EXEC_FIELDS = ("ExecStartEx", "ExecStartPreEx", "ExecConditionEx", "ExecStartPostEx",
               "ExecStopEx", "ExecStopPostEx")
SYSTEMD = "org.freedesktop.systemd1"
HEX = re.compile(r"[a-f0-9]{64}")
BUILD = re.compile(r"[a-f0-9]{16}")
require = host.require


def require_no_pending_restore():
    require(not host.exists(host.STATE / "restore-pending.json"), "A prepared restore has not finished activation.")


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def controlled(path, kind, private=False):
    status = path.lstat()
    require(kind(status.st_mode) and path.resolve() == path and status.st_uid == os.geteuid()
            and not status.st_mode & (0o077 if private else 0o022), f"Unsafe or unexpected path: {path}")
    return path


def sync_dir(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def save(path, data):
    host.atomic(path, data)
    sync_dir(path.parent)


def extract(payload, destination):
    # npm's relative .bin symlinks are supported. Refuse devices, escaping
    # paths, duplicate names and hard links before unpacking the payload.
    with tarfile.open(name=str(payload) if isinstance(payload, Path) else None, mode="r:gz",
                      fileobj=None if isinstance(payload, Path) else payload) as archive:
        members = archive.getmembers()
        names = {Path(member.name) for member in members}
        require(len(names) == len(members), "Duplicate payload entry.")
        for member in members:
            require(not Path(member.name).is_absolute() and ".." not in Path(member.name).parts
                    and (member.isdir() or member.isfile() or member.issym()), "Unsupported payload entry.")
        archive.extractall(destination, filter="data")
        for member in members:
            if member.isdir():
                (destination / member.name).chmod(0o755)
    destination.chmod(0o755)


def release_info(tree):
    version = json.loads(controlled(tree / "package.json", stat.S_ISREG).read_text())["version"]
    expected = schema(version)
    profile = json.loads(controlled(tree / "config/installation.json", stat.S_ISREG).read_text())
    require(profile == dict(version=version, mode="fresh", schema=expected) and type(profile["schema"]) is int,
            "Expected the V4 fresh installation profile.")
    require(not host.exists(tree / "update-release.json"), "Expected the original V4 installation payload.")
    metadata = controlled(tree / "release-build.json", stat.S_ISREG)
    build = json.loads(metadata.read_text())
    require(build.get("version") == version and BUILD.fullmatch(build.get("buildId", ""))
            and type(build.get("schema")) is int and build["schema"] == expected,
            f"Invalid version, build or schema metadata: {metadata}")
    lock = json.loads(controlled(tree / "package-lock.json", stat.S_ISREG).read_text())
    require(lock.get("version") == version == lock["packages"][""].get("version"), "Release package and lock versions disagree.")
    return version, build["buildId"]


def migrations(tree):
    manifest = controlled(tree / f"ansible/roles/roadmapper_install/files/schema-{SCHEMA:03d}.sha256", stat.S_ISREG)
    require(manifest.read_bytes() == Path(__file__).with_name(manifest.name).read_bytes(),
            "Installed migration manifest differs from the verified release.")
    paths = check_migrations(tree / "migrations")
    for path in paths:
        controlled(path, stat.S_ISREG)
    return paths


def history(paths):
    return [f"{i}|{path.name}" for i, path in enumerate(paths, 1)]


class InstalledRelease:
    def __init__(self):
        self.config = host.CONFIG
        self.prefix = host.PREFIX
        self.current = self.prefix / "current"
        self.reservation = self.config / "install.json"
        self.pending = self.config / "backup-pending.json"
        self.phase = "preflight"
        self.stopped = []
        self.groups = {}
        self.fences = []
        self.fence_plan = {}

    def load_installed(self):
        controlled(self.config, stat.S_ISDIR)
        controlled(self.prefix, stat.S_ISDIR)
        controlled(host.STATE, stat.S_ISDIR)
        require(not host.exists(self.pending), f"An incomplete backup needs investigation: {self.pending}")
        raw_reservation = controlled(self.reservation, stat.S_ISREG, private=True).read_bytes()
        self.settings = json.loads(raw_reservation)
        require(raw_reservation == host.identity(self.settings), f"Invalid installation reservation: {self.reservation}")
        self.installed = self.settings["payload_sha256"]
        require(HEX.fullmatch(self.installed) and self.current.is_symlink() and os.readlink(self.current) == self.installed,
                f"Reservation and active release disagree: {self.reservation}, {self.current}")
        self.source = controlled(self.prefix / self.installed, stat.S_ISDIR)
        self.source_version, self.source_build = release_info(self.source)
        self.source_files = migrations(self.source)
        require(len(self.source_files) == schema(self.source_version), "Incomplete source migration history.")
        self.account = host.agent_account(self.settings)
        profile = (self.settings["host_mode"], self.settings["proxy"], self.account)
        require(profile in {("dedicated", "nginx_private", host.DEFAULT_AGENT),
                            ("shared", "nginx_existing", host.ISOLATED_AGENT),
                            ("shared", "nginx_existing", host.DEFAULT_AGENT)},
                "Unsupported backup profile. See ANSIBLE-M50.50.md.")
        self.agent_unit = self.account + ".service"
        self.proxy_unit = "roadmapper-proxy.service" if profile[1] == "nginx_private" else None
        self.units = (WEB_UNIT, self.agent_unit) + ((self.proxy_unit,) if self.proxy_unit else ())
        self.spool = host.agent_state(self.settings) / "spool"
        self.db = Database(self.settings, self.config, host.STATE, self.current)
        self.origin = self.settings["origin"]
        self.ca = self.config / "agent-ca.pem" if self.settings["ca_file"] else None

    def command(self, *args):
        return host.call(*args)

    def user(self, account, *args):
        return self.command("runuser", "-u", account, "--", *args)

    def property(self, unit, field):
        return host.sysprop(unit, field)

    def manager(self, *args):
        self.command("systemctl", *args)

    def path(self, user, flag, path):
        try:
            self.user(user, "test", flag, path)
        except subprocess.CalledProcessError:
            raise ValueError(f"{user} cannot pass test {flag} on {path}.") from None

    def effective(self, unit, interface, *fields):
        # Use typed D-Bus values. systemctl's display flattens command
        # arguments and does not preserve the distinction between them.
        unit_path = "/org/freedesktop/systemd1/unit/" + re.sub(
            r"[^a-zA-Z0-9]", lambda m: f"_{ord(m[0]):02x}", unit)
        try:
            output = self.command("busctl", "--system", "--json=short", "get-property",
                                  SYSTEMD, unit_path, f"{SYSTEMD}.{interface}", *fields)
            values = [json.loads(line)["data"] for line in output.splitlines()]
            require(len(values) == len(fields), "Incomplete systemd property response.")
        except (ValueError, KeyError, subprocess.CalledProcessError) as error:
            raise ValueError(f"Cannot inspect effective systemd configuration for {unit}: {', '.join(fields)}.") from error
        return values

    def unit(self, name, user, argv, pre_start=None):
        controlled(host.UNITS / name, stat.S_ISREG)
        prop = lambda key: self.property(name, key)
        require(prop("FragmentPath") == str(host.UNITS / name) and prop("LoadState") == "loaded"
                and prop("NeedDaemonReload") == "no" and prop("Type") == "exec"
                and prop("User") == prop("Group") == user
                and prop("KillMode") == "control-group" and prop("SendSIGKILL") == "yes"
                and prop("Delegate") == prop("RefuseManualStart") == prop("RefuseManualStop") == "no"
                and not (prop("OnSuccess") or prop("OnFailure"))
                and all(prop(field) == "none" for field in
                        ("SuccessAction", "FailureAction", "StartLimitAction", "JobTimeoutAction")),
                f"Unexpected effective systemd lifecycle configuration: {name}")
        expected = {"ExecStartEx": argv, "ExecStartPreEx": pre_start}
        fields = (*EXEC_FIELDS, "ExecReloadEx") if pre_start else EXEC_FIELDS
        for field, commands in zip(fields, self.effective(name, "Service", *fields)):
            command = expected.get(field)
            spec = [[command[0], command, []]] if command else []
            require([entry[:3] for entry in commands] == spec,
                    f"Unexpected effective {field.removesuffix('Ex')} for {name}.")

        paths, conditions = self.effective(name, "Unit", "DropInPaths", "Conditions")
        require(not any(c[0] == "ConditionPathExists" and c[3] == str(self.pending) for c in conditions),
                f"{name} already has a condition referencing {self.pending}.")
        parent = host.UNITS / (name + ".d")
        if host.exists(parent):
            controlled(parent, stat.S_ISDIR)
        require(not any(Path(path).name.endswith("roadmapper-backup.conf") for path in paths)
                and not host.exists(parent / FENCE_NAME), f"Existing backup fence for {name}.")
        # systemd orders effective drop-ins by basename across its search
        # paths, including type-wide, dash-prefix and alias drop-ins.
        names = [os.fsencode(Path(path).name) for path in paths]
        require(names == sorted(set(names)), f"Unexpected effective drop-in order for {name}.")
        last = names[-1] if names else b""
        basename = FENCE_NAME if last < os.fsencode(FENCE_NAME) else os.fsdecode(last) + "." + FENCE_NAME
        require(len(os.fsencode(basename)) <= os.pathconf(host.UNITS, "PC_NAME_MAX"),
                f"Cannot place a backup fence after the effective drop-ins for {name}.")
        fence = parent / basename
        require(not host.exists(fence), f"Existing backup fence: {fence}")
        self.fence_plan[name] = (fence, paths)

    def process(self, unit, executable):
        pid = self.property(unit, "MainPID")
        require(self.property(unit, "ActiveState") == "active" and re.fullmatch(r"[1-9][0-9]*", pid),
                f"{unit} is not active.")
        require(Path(f"/proc/{pid}/exe").resolve() == executable.resolve(),
                f"{unit} is not running {executable}.")
        return pid

    def http(self, version, build, pid):
        port = self.settings["web_port"]
        expected_env = dict(PGHOST=self.settings["socket"], PGPORT=str(self.settings["pg_port"]),
                            PGDATABASE=DB, PGUSER=WEB, ROADMAP_ORIGIN=self.origin, ROADMAP_PORT=str(port))
        keys = {key.encode(): value.encode() for key, value in expected_env.items()}
        actual = dict(item.split(b"=", 1) for item in Path(f"/proc/{pid}/environ").read_bytes().split(b"\0")
                      if item.split(b"=", 1)[0] in keys)
        require(actual == keys, "Effective web database, port or Origin differs from the installation reservation.")
        listeners = self.command("ss", "-H", "-ltnp", "sport", "=", f":{port}").splitlines()
        require(len(listeners) == 1 and f"127.0.0.1:{port} " in listeners[0] and f"pid={pid}," in listeners[0],
                f"Expected the Roadmapper web unit alone on loopback port {port}.")
        trust = ["--cacert", self.ca] if self.ca else []
        curl = ("curl", "-qfsS", "--noproxy", "*", "--max-time", "3")
        body = self.user(self.account, *curl, "--proto", "=https", *trust, self.origin + "/login")
        local = self.user(self.account, *curl, f"http://127.0.0.1:{port}/login")
        label = f'id="installation-version">{version} · {build}</span>' if build else "Operator sign in"
        require(label in body and label in local, f"HTTPS or loopback does not report the expected release at {self.origin}.")
        # The login Origin guard runs before password parsing. An empty body
        # yields 400 for the actual Origin and 403 for a different one.
        for origin, expected in ((self.origin, "400"), ("https://roadmapper-origin-check.invalid", "403")):
            code = self.user(self.account, "curl", "-qsS", "--noproxy", "*", "--max-time", "3", *trust,
                             "--output", "/dev/null", "--write-out", "%{http_code}", "--data", "",
                             "-H", f"Origin: {origin}", self.origin + "/login")
            require(code == expected, f"Unexpected login Origin policy at {self.origin}.")

    def agent_identity(self):
        agent_id = self.db.agent_id()
        token = controlled(self.config / "agent-token", stat.S_ISREG, private=True).read_bytes()
        require(re.fullmatch(rb"[a-f0-9]{64}\n", token), "Invalid stored local agent token format.")
        digest = hashlib.sha256(token.rstrip(b"\n")).hexdigest()
        require(self.db.rows(f"SELECT encode(token_sha256, 'hex') FROM public.agents WHERE id = '{agent_id}' AND enabled") == digest,
                "Local agent identity or token does not match the database.")
        return agent_id

    def preflight_units(self):
        self.unit(WEB_UNIT, WEB, [str(self.current / "bin/node"), str(self.current / "dist/server.js")])
        self.unit(self.agent_unit, self.account, [str(self.current / "bin/roadmapper-agent"),
                                                 "-config", str(self.config / "agent.json")])
        for unit in self.units:
            dependents = set().union(*(self.property(unit, key).split() for key in
                                       ("RequiredBy", "BoundBy", "ConsistsOf", "PropagatesStopTo")))
            permitted = {self.proxy_unit} if unit == WEB_UNIT else set()
            require(dependents <= permitted, f"Stopping {unit} would propagate to another service: {sorted(dependents - permitted)}.")
        if self.proxy_unit:
            nginx = str(host.NGINX)
            options = ["-e", "stderr", "-p", "/run/roadmapper-proxy/", "-c", str(self.config / "nginx.conf")]
            self.unit(self.proxy_unit, "", [nginx, *options, "-g", "daemon off;"], [nginx, "-t", *options])
            require(WEB_UNIT in self.property(self.proxy_unit, "Requires").split(),
                    "The private Roadmapper proxy no longer requires the web unit.")

    def preflight(self):
        require_no_pending_restore()
        self._check_live_installation()

    def _check_live_installation(self):
        self.preflight_units()
        controlled(self.config / "agent-id", stat.S_ISREG, private=True)
        agent_config = controlled(self.config / "agent.json", stat.S_ISREG)
        config = json.loads(agent_config.read_text())
        require(all(config.get(key) == value for key, value in host.local_agent_files(self.settings, self.db.agent_id()).items()),
                f"Local agent identity, Origin or runtime paths differ: {agent_config}")
        for user, flag, path in (
            (WEB, "-x", self.current / "bin/node"),
            (WEB, "-r", self.current / "dist/server.js"),
            (WEB, "-x", self.prefix),
            (WEB, "-x", self.source / "bin/node"),
            (WEB, "-r", self.source / "dist/server.js"),
            (WEB, "-r", self.source / "node_modules/pg/package.json"),
            (WEB, "-r", self.source / "release-build.json"),
            (WEB, "-r", self.source / "migrations"),
            (WEB, "-w", host.STATE / "state"),
            (WEB, "-x", host.STATE / "state"),
            (WEB, "-x", self.settings["socket"]),
            (self.account, "-x", self.current / "bin/roadmapper-agent"),
            (self.account, "-x", self.prefix),
            (self.account, "-x", self.source / "bin/roadmapper-agent"),
            (self.account, "-r", agent_config),
            (self.account, "-x", self.spool),
            (self.account, "-w", self.spool),
            (self.account, "-x", self.spool.parent / "workspaces/local"),
            (self.account, "-w", self.spool.parent / "workspaces/local"),
        ):
            self.path(user, flag, path)
        if self.ca:
            self.path(self.account, "-r", self.ca)
        require(self.user(WEB, self.source / "bin/node", "--version").startswith("v24.") and
                self.user(self.account, self.source / "bin/roadmapper-agent", "-version") == self.source_version,
                "Installed runtime or agent is incompatible.")
        host.tls_check(self.settings)
        if self.proxy_unit:
            nginx = str(host.NGINX)
            options = ["-e", "stderr", "-p", "/run/roadmapper-proxy/", "-c", str(self.config / "nginx.conf")]
            self.process(self.proxy_unit, Path(host.NGINX))
            self.command(nginx, "-t", *options)
        else:
            nginx = host.nginx_command()
            controlled(host.NGINX_SITE, stat.S_ISREG)
            require(str(host.NGINX_SITE) in self.command(*nginx, "-T"), "Roadmapper site is missing from existing Nginx.")
        self.db.preflight(require_reservation=True)
        self.db.check_roles((self.config / "database-id").read_text().strip())
        require(self.db.admin(f"SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname = '{DB}'") == OWNER
                and self.db.rows("SELECT current_user", os_user=WEB, role=WEB) == WEB
                and self.db.rows("SELECT current_user", owner=True) == OWNER, "Unexpected Roadmapper database ownership or login.")
        require(self.db.migration_history() == history(self.source_files), "Database schema history does not match the installed release.")
        self.db.check_schema()
        self.agent_id = self.agent_identity()
        self.http(self.source_version, self.source_build, self.process(WEB_UNIT, self.source / "bin/node"))
        self.process(self.agent_unit, self.source / "bin/roadmapper-agent")
        require(self.db.heartbeat(), "No recent authenticated heartbeat for the installed agent.")

    def idle(self, *, disconnected=False):
        if disconnected:
            require(self.db.rows("""SELECT count(*) FROM pg_stat_activity WHERE datname=current_database()
                AND backend_type='client backend' AND pid<>pg_backend_pid()""") == "0",
                    "Roadmapper database still has other clients after closing web ingress.")
        reason = self.db.rows("""SELECT CASE
            WHEN EXISTS (SELECT 1 FROM public.jobs WHERE status IN ('queued','running')) THEN 'queued or running jobs'
            WHEN EXISTS (SELECT 1 FROM public.development_runs WHERE state IN ('running','pausing')
                         OR batch_state='integration') THEN 'active development or integration'
            WHEN EXISTS (SELECT 1 FROM public.git_operations WHERE status IN ('queued','dispatched','unclear'))
              OR EXISTS (SELECT 1 FROM public.checkpoint_acceptances
                         WHERE state IN ('inspect_queued','inspecting','ready','apply_queued','applying','blocked','integration_queued','integrating','integration_blocked'))
              OR EXISTS (SELECT 1 FROM public.product_releases WHERE state <> 'published') THEN 'open Git, acceptance or release operations'
            WHEN EXISTS (SELECT 1 FROM public.jobs WHERE stdout_purged_at IS NOT NULL AND stdout_spool_purged_at IS NULL)
                 THEN 'unconfirmed stdout cleanup'
            ELSE 'idle' END""")
        require(reason == "idle", f"Quiescence refused: {reason}.")
        require(self.db.rows("SELECT count(*) FROM public.milestone_runs WHERE stage <> 'accepted'") == "0",
                "Quiescence refused: an open milestone run owns a development worktree.")
        lock = self.spool / ".lock"
        require(lock.is_file() and not lock.is_symlink(), f"Missing or unsafe agent lock: {lock}")
        try:
            self.check_spool()
        except subprocess.CalledProcessError:
            raise ValueError(f"Unconfirmed or unreadable records in {self.spool}.") from None

    def check_spool(self):
        self.user(self.account, "/usr/bin/python3", "-I", self.source / "scripts/spool-check.py", self.spool)

    def record(self, phase):
        self.phase = phase
        self.journal["phase"] = phase
        save(self.run_directory / "backup.json", (json.dumps(self.journal, indent=2) + "\n").encode())

    def begin(self):
        backups = host.STATE / "backups"
        backups.mkdir(mode=0o700, exist_ok=True)
        controlled(backups, stat.S_ISDIR, private=True)
        self.run_directory = Path(tempfile.mkdtemp(prefix="capture-", dir=backups))
        sync_dir(backups)
        self.journal = dict(operation="standalone backup", source=self.installed, source_build=self.source_build,
                            agent_id=self.agent_id, schema=SCHEMA)
        self.record("quiescence")
        host.atomic(self.pending, (str(self.run_directory) + "\n").encode(), exclusive=True)
        sync_dir(self.config)

    def close_web(self):
        # The condition fences service starts while the pending marker exists.
        # Leave the local agent running until the final DB and spool probes pass.
        for unit, (dropin, _) in self.fence_plan.items():
            created = not dropin.parent.exists()
            if created:
                dropin.parent.mkdir(mode=0o755)
            content = f"[Unit]\nConditionPathExists=!{self.pending}\n"
            if unit == self.proxy_unit:
                # A live SSE response can outlast any graceful QUIT deadline.
                # Use nginx fast shutdown only while starts are fenced.
                content += "[Service]\nKillSignal=SIGTERM\nTimeoutStopSec=15s\nSendSIGKILL=no\n"
            host.atomic(dropin, content.encode(), 0o644, exclusive=True)
            self.fences.append((dropin, created))
            sync_dir(dropin.parent)
            sync_dir(host.UNITS)
        self.manager("daemon-reload")
        self.check_fences()
        # Remember the original cgroups before systemd clears ControlGroup.
        self.groups = {unit: self.service_group(unit) for unit in self.units}
        if self.proxy_unit:
            self.stop(self.proxy_unit)
        self.stop(WEB_UNIT)
        self.idle(disconnected=True)
        self.check_agent_children()
        self.stop(self.agent_unit)

    def check_fences(self):
        for unit, (dropin, original) in self.fence_plan.items():
            paths, conditions = self.effective(unit, "Unit", "DropInPaths", "Conditions")
            # A matching non-trigger condition is mandatory even if other
            # conditions use systemd's OR (trigger) semantics.
            require(paths == [*original, str(dropin)]
                    and any(c[:4] == ["ConditionPathExists", False, True, str(self.pending)] for c in conditions)
                    and self.property(unit, "NeedDaemonReload") == "no" and self.pending.is_file(),
                    f"Backup start fence is not effective for {unit}.")

        if self.proxy_unit:
            policy = self.effective(self.proxy_unit, "Service", "KillMode", "KillSignal",
                                    "TimeoutStopUSec", "SendSIGKILL")
            require(policy == ["control-group", signal.SIGTERM, 15_000_000, False],
                    "Private proxy maintenance stop policy is not effective.")

    def service_group(self, unit):
        group = self.property(unit, "ControlGroup")
        require(group.startswith("/") and group.strip("/") and ".." not in Path(group).parts,
                f"Cannot identify the cgroup for {unit}.")
        directory = Path("/sys/fs/cgroup") / group.lstrip("/")
        require("populated 1" in (directory / "cgroup.events").read_text().splitlines()
                and self.property(unit, "MainPID") in (directory / "cgroup.procs").read_text().split(),
                f"Cannot verify the active cgroup for {unit}.")
        return directory

    def check_agent_children(self):
        group = self.property(self.agent_unit, "ControlGroup")
        require(group.startswith("/") and ".." not in Path(group).parts, "Cannot identify the local agent cgroup.")
        members = Path("/sys/fs/cgroup") / group.lstrip("/") / "cgroup.procs"
        require(members.read_text().split() == [self.property(self.agent_unit, "MainPID")],
                "Local agent still has child processes. Wait for them to exit normally.")

    def check_stopped(self, units):
        for unit in units:
            require(self.property(unit, "ActiveState") == "inactive" and self.property(unit, "MainPID") == "0"
                    and self.property(unit, "Result") == "success",
                    f"Could not verify {unit} stopped.")

            if unit in self.groups:
                group = self.groups[unit]
                try:
                    events = (group / "cgroup.events").read_text().splitlines()
                except FileNotFoundError:
                    # systemd normally removes an empty service cgroup.
                    require(not host.exists(group), f"Cannot verify the cgroup for {unit}.")
                else:
                    require("populated 0" in events, f"Processes remain in the cgroup for {unit}.")

    def stop(self, *units):
        self.stopped.extend(units)
        self.manager("stop", *units)
        self.check_stopped(units)

    def open_units(self):
        for dropin, created in reversed(self.fences):
            dropin.unlink()
            if created:
                dropin.parent.rmdir()
            else:
                sync_dir(dropin.parent)
        if self.fences:
            sync_dir(host.UNITS)
            self.manager("daemon-reload")
            self.fences.clear()
        if self.stopped:
            self.manager("start", *self.stopped)

    def dismiss_pending(self):
        self.pending.unlink()
        sync_dir(self.config)

    def ready(self, tree, version, build, previous_heartbeat, label):
        # systemctl start can succeed for a skipped unit. Also wait for the
        # listener and a heartbeat newer than the activation attempt.
        for attempt in range(25):
            try:
                self.http(version, build, self.process(WEB_UNIT, tree / "bin/node"))
                self.process(self.agent_unit, tree / "bin/roadmapper-agent")
                if self.proxy_unit:
                    self.process(self.proxy_unit, Path(host.NGINX))
                require(self.db.heartbeat() and self.heartbeat_time() > previous_heartbeat,
                        "No fresh authenticated heartbeat from the original agent.")
                return
            except (ValueError, OSError, subprocess.CalledProcessError) as error:
                if attempt == 24:
                    raise ValueError(f"{label} did not become ready: {error}") from None
                time.sleep(1)

    def recover_source(self, failed_phase):
        # The database uses this host clock over its private Unix socket.
        # Require a newer heartbeat even if the agent never stopped.
        since = time.time()
        require(os.readlink(self.current) == self.installed and
                self.reservation.read_bytes() == host.identity(self.settings) and
                self.db.migration_history() == history(self.source_files) and self.agent_identity() == self.agent_id,
                "Source release, schema or local agent identity changed.")
        self.db.check_schema()
        self.open_units()
        self.ready(self.source, self.source_version, self.source_build, since, "Source release")
        self.record(f"backup source verified ({failed_phase})")
        self.dismiss_pending()

    def heartbeat_time(self):
        return float(self.db.rows(f"SELECT extract(epoch from last_seen_at) FROM public.agents WHERE id = '{self.agent_id}'"))
