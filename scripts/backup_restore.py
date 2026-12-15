#!/usr/bin/python3
"""Offline full backup and restore for the stock single-host M90 installation."""
import argparse
from contextlib import ExitStack, contextmanager
from datetime import datetime, timezone
import fcntl
import hashlib
import json
import os
from pathlib import Path
import pwd
import grp
import re
import shutil
import signal
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import traceback
import uuid
from urllib.parse import urlsplit

# -I keeps the caller's environment and working directory out of Python imports.
sys.path.insert(0, str(Path(__file__).resolve().parent))
from backup_common import (
    AGENT, AGENT_CONFIG, CONFIG, ENV, FORMAT, RELEASES, ROOTS, SERVICES, SPOOL, STATE,
    UNITS, UUID, WEB, WORKSPACES, Refused, backup_destination, check_backup_alias, check_installed_tree, command, digest,
    occupied, output, path_in_tree, private_directory, read_json, regular, require,
    safe_directory, scan_tree, sync_fs, tree_archive, unpack_tree, write_json,
)
from backup_database import Database

WEB_UNIT, PROXY_UNIT, AGENT_UNIT = SERVICES
ACCOUNTS = {"roadmapper-web": STATE / "state", "roadmapper-agent": SPOOL}
PARTS = ("roadmapper.dump", "filesystem.tar")
PENDING = STATE / ".backup-in-progress"


def os_version():
    info = dict(line.split("=", 1) for line in Path("/etc/os-release").read_text().splitlines() if "=" in line)
    version = info["VERSION_ID"].strip('"')
    require(info["ID"] == "ubuntu" and os.uname().machine == "x86_64" and version in ("24.04", "26.04"),
            "Ubuntu 24.04/PG16 or 26.04/PG18 on x86_64 is required.")
    return version, {"24.04": 16, "26.04": 18}[version]


def manager(*args, **kwargs):
    result = command("systemctl", *args, check=False, **kwargs)
    require(result.returncode == 0, f"systemctl {' '.join(args)} failed (exit {result.returncode}).")
    return result.stdout.decode().rstrip("\n")


def unit_property(service, name):
    return manager("show", f"--property={name}", "--value", service)


def stopped(service):
    return unit_property(service, "ActiveState") in ("inactive", "failed")


@contextmanager
def install_lock(path):
    parent = path.parent.resolve(strict=True)
    require(parent.stat().st_uid == 0 and
            (not parent.stat().st_mode & 0o022 or parent.stat().st_mode & stat.S_ISVTX),
            "The system lock directory must be root-controlled.")
    safe_directory(parent.parent)
    try:
        path.mkdir(mode=0o700)
    except FileExistsError:
        raise Refused("Another installation, backup, or restore holds the installation lock.") from None
    try:
        yield
    finally:
        path.rmdir()


def install_locks(stack):
    for name in ("roadmapper-setup", "roadmapper-agent-install"):
        stack.enter_context(install_lock(Path("/run/lock") / name))


@contextmanager
def lock(path, flags=0):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | flags)
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Refused("The update lock or Agent spool is still in use.") from None
        yield
    finally:
        os.close(fd)


def account_inventory(accounts=ACCOUNTS):
    users = {}
    for name, home in accounts.items():
        user, group = pwd.getpwnam(name), grp.getgrnam(name)
        require(0 < user.pw_uid < 1000 and 0 < user.pw_gid < 1000 and
                user.pw_gid == group.gr_gid and user.pw_dir == str(home) and user.pw_shell == "/usr/sbin/nologin"
                and not group.gr_mem and all(g.gr_gid == group.gr_gid or name not in g.gr_mem for g in grp.getgrall())
                and sum(other.pw_uid == user.pw_uid or other.pw_gid == group.gr_gid for other in pwd.getpwall()) == 1
                and sum(other.gr_gid == group.gr_gid for other in grp.getgrall()) == 1,
                "The installed service accounts must be dedicated system users.")
        users[name] = {"uid": user.pw_uid, "gid": user.pw_gid}
    return users


def process_fence(users, agent_pid=0):
    ids = {user["uid"] for user in users.values()}
    for process in Path("/proc").iterdir():
        if not process.name.isdecimal() or int(process.name) == agent_pid:
            continue
        try:
            status = (process / "status").read_text(errors="replace")
        except (FileNotFoundError, ProcessLookupError):
            continue
        if re.search(r"^State:\s+Z\b", status, re.M):
            continue
        match = re.search(r"^Uid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)", status, re.M)
        require(match and not ids.intersection(map(int, match.groups())),
                "An executor or other service-account process is still alive. Let it finish and retry.")
    if agent_pid:
        require(os.readlink(f"/proc/{agent_pid}/exe") == str((AGENT / "current/bin/roadmapper-agent").resolve()),
                "Cannot prove the only remaining process is the installed Agent.")
        group = unit_property(AGENT_UNIT, "ControlGroup")
        if group:
            canonical = Path("/sys/fs/cgroup") / group.lstrip("/")
            require(path_in_tree(canonical.resolve(strict=True), Path("/sys/fs/cgroup"), True),
                    "The Agent cgroup is unavailable.")
            pids = {int(pid) for item in canonical.rglob("cgroup.procs") for pid in item.read_text().split()}
            require(pids == {agent_pid}, "The Agent cgroup still contains an executor.")


def agent_workspaces():
    dropin = UNITS / f"{AGENT_UNIT}.d" / "30-workspaces.conf"
    regular(dropin)
    lines = dropin.read_text().splitlines()
    require(lines[:9] == ["[Service]", "DynamicUser=no", "User=roadmapper-agent", "Group=roadmapper-agent",
                         "StateDirectory=roadmapper-agent", "StateDirectoryMode=0700",
                         "Environment=PATH=/usr/local/bin:/usr/bin:/bin", "RestrictAddressFamilies=",
                         "RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK"]
            and len(lines) > 9 and all(re.fullmatch(r"ReadWritePaths=/srv/roadmapper-workspaces/[A-Za-z0-9][A-Za-z0-9._-]{0,62}", line)
                                       for line in lines[9:]), "Unexpected Agent workspace unit configuration.")
    return dropin, [line.removeprefix("ReadWritePaths=") for line in lines[9:]]


def installed_units(version, node):
    release = WEB / "releases" / version
    for service in SERVICES:
        unit = UNITS / service
        regular(unit)
        expected = (release / "config" / service).read_bytes().replace(b"@NODE@", os.fsencode(node))
        require(unit.read_bytes() == expected, "The installed units differ from the regular release templates.")
    dropin, writable = agent_workspaces()
    require(list(dropin.parent.iterdir()) == [dropin], "Unexpected Agent unit override.")
    for service in SERVICES:
        require(unit_property(service, "FragmentPath") == str(UNITS / service) and
                unit_property(service, "NeedDaemonReload") == "no" and
                unit_property(service, "DropInPaths") == (str(dropin) if service == AGENT_UNIT else ""),
                "The effective systemd configuration differs from the regular installation.")
    return writable


def node_path(unit):
    node = re.findall(r"^ExecStart=(/(?:usr|opt)/[A-Za-z0-9_./+-]+) /opt/roadmapper/current/dist/server.js$",
                      unit.read_text(), re.M)
    require(len(node) == 1, "The web service does not use a supported Node executable.")
    return Path(node[0])


def runtime(node):
    safe_directory(node.parent)
    require(node.resolve(strict=True) == node and stat.S_ISREG(node.stat().st_mode) and node.stat().st_uid == 0
            and not node.stat().st_mode & 0o022, "The Node executable must be a root-controlled canonical file.")
    version = output(node, "--version")
    require(re.fullmatch(r"v24\.\d+\.\d+", version), "Node.js 24 is required.")
    return {"node": str(node), "version": version, "sha256": digest(node)}


def identity():
    require({path.name for path in CONFIG.iterdir()} <= {"database.env", "nginx.conf", "tls", "restore-pending"}
            and {path.name for path in (CONFIG / "tls").iterdir()} == {"ca.pem", "roadmapper.crt", "roadmapper.key"}
            and {path.name for path in AGENT_CONFIG.iterdir()} == {"agent.json", "agent-token", "ca.pem"},
            "The configuration trees contain unsupported local extensions.")
    cfg = read_json(AGENT_CONFIG / "agent.json", 4096)
    require(UUID.fullmatch(cfg["agent_id"]) and re.fullmatch(r"https://[a-z0-9.-]+", cfg["origin"])
            and cfg["spool_directory"] == str(SPOOL) and cfg["workspace_root"] == str(WORKSPACES)
            and cfg["ca_file"] == str(AGENT_CONFIG / "ca.pem")
            and cfg["token_file"] == f"/run/credentials/{AGENT_UNIT}/agent-token",
            "The local Agent configuration differs from the regular installation.")
    require((CONFIG / "database.env").read_text().splitlines() == [
             "PGHOST=/run/postgresql", "PGPORT=5432", "PGDATABASE=roadmapper", "PGUSER=roadmapper-web",
             f"ROADMAP_ORIGIN={cfg['origin']}", "ROADMAP_PORT=8081"], "Unsupported web database or origin configuration.")
    token_path = AGENT_CONFIG / "agent-token"
    for secret in (token_path, CONFIG / "tls/roadmapper.key", CONFIG / "database.env"):
        info = regular(secret)
        require(info.st_uid == info.st_gid == 0 and stat.S_IMODE(info.st_mode) in (0o400, 0o600),
                "A required installation identity is not root-private.")
    token = token_path.read_bytes().strip()
    require(re.fullmatch(rb"[0-9a-f]{64}", token), "The local Agent token is invalid.")
    require(read_json(SPOOL / "identity.json") == f"{cfg['agent_id']} {cfg['origin']}/api/agent/v1/pull",
            "The Agent spool identity does not match the configured Agent and server.")
    require(digest(AGENT_CONFIG / "ca.pem") == digest(CONFIG / "tls/ca.pem"), "The Agent and HTTPS trust roots differ.")
    return cfg["agent_id"], hashlib.sha256(token).hexdigest()


def installed_version():
    links = [os.readlink(root / "current") for root in (WEB, AGENT)]
    version = links[0].removeprefix("releases/")
    require(version in RELEASES and links == [f"releases/{version}"] * 2,
            "The Web and Agent do not select a supported matching release.")
    for root in (WEB, AGENT):
        safe_directory(root / "releases" / version)
    binary = AGENT / "releases" / version / "bin/roadmapper-agent"
    safe_directory(binary.parent)
    require(regular(binary).st_uid == 0 and not binary.stat().st_mode & 0o022,
            "The Agent binary must be root-controlled.")
    require(read_json(WEB / "current/package.json")["version"] == version
            and output(binary, "-version") == version,
            "The Web and Agent are not a supported matching release.")
    return version


def verify_certificate(config, name):
    ca = config / "tls/ca.pem"
    cert = config / "tls/roadmapper.crt"
    regular(ca)
    regular(cert)
    identity_flag = "-verify_ip" if re.fullmatch(r"[\d.]+", name) else "-verify_hostname"
    result = subprocess.run(
        ("openssl", "verify", "-purpose", "sslserver", "-CAfile", ca, "-no-CApath", "-no-CAstore",
         "-untrusted", cert, identity_flag, name, cert),
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, env=ENV, check=False,
    )
    if result.returncode == 0:
        return

    # OpenSSL also prints certificate subjects and paths. Report only known
    # reasons and numeric verification codes, never the raw tool output.
    errors = re.findall(rb"^error ([0-9]{1,3}) at ([0-9]{1,3}) depth lookup:", result.stderr, re.M)
    codes = {int(code) for code, _ in errors}
    details = ", ".join(f"error {int(code)} at depth {int(depth)}" for code, depth in errors)
    suffix = f" (OpenSSL verify: {details})" if details else ""
    reasons = []
    if 9 in codes:
        reasons.append("a certificate is not yet valid. Check target UTC system time, RTC and NTP, "
                       "especially after restoring a VM snapshot")
    if 10 in codes:
        reasons.append("a certificate has expired")
    if codes & {62, 64}:
        reasons.append("the certificate does not match the saved HTTPS hostname/IP")
    if not reasons:
        reasons.append("the saved certificate chain could not be verified against the saved CA")
    raise Refused("ERROR: TLS verification failed: " + ". ".join(reasons) + suffix + ".")


def verify_tls(private, *, staged=None):
    root = Path("/") if staged is None else staged
    config = root / CONFIG.relative_to("/")
    nginx = (config / "nginx.conf").read_text()
    addresses = set(re.findall(r"^\s*listen ([\d.]+):(?:80|443)\b", nginx, re.M))
    configured = {entry["local"] for link in json.loads(output("ip", "-j", "-4", "addr", "show"))
                  for entry in link.get("addr_info", [])}
    require(len(addresses) == 1 and addresses <= configured, "The saved HTTPS listen address is not present on this host.")
    address = next(iter(addresses))
    origin = re.findall(r"^ROADMAP_ORIGIN=https://([a-z0-9.-]+)$", (config / "database.env").read_text(), re.M)
    require(len(origin) == 1, "The saved HTTPS origin is missing or invalid.")
    name = origin[0]
    template = (root / WEB.relative_to("/") / "current/config/roadmapper.nginx.conf").read_text()
    expected = """user www-data;
pid nginx.pid;
error_log stderr crit;
events {}
http {
    client_body_temp_path client-body;
    proxy_temp_path proxy;
    fastcgi_temp_path fastcgi;
    uwsgi_temp_path uwsgi;
    scgi_temp_path scgi;
    ssl_ciphers HIGH:!aNULL:!MD5;
""" + template.replace("listen roadmapper.example.invalid:", f"listen {address}:").replace("roadmapper.example.invalid", name) + "}\n"
    require(nginx == expected, "The HTTPS proxy configuration differs from the supported installation.")
    verify_certificate(config, name)
    if staged is None:
        proxy = private / "proxy"
        proxy.mkdir(exist_ok=True)
        command("/usr/sbin/nginx", "-t", "-e", "stderr", "-p", str(proxy) + "/", "-c", CONFIG / "nginx.conf")
    return name, address


def wait_ready(probe, reason):
    until = time.monotonic() + 40
    while time.monotonic() < until:
        if probe():
            return
        time.sleep(0.5)
    raise Refused(reason)


def https_ready(name, address):
    result = command("curl", "-q", "--noproxy", "*", "--proto", "=https", "--silent", "--fail",
                     "--max-time", "2", "--cacert", CONFIG / "tls/ca.pem", "--resolve", f"{name}:443:{address}",
                     f"https://{name}/login", check=False)
    return result.returncode == 0 and b"Operator sign in" in result.stdout


def git(path, *args, account="roadmapper-agent"):
    env = {**ENV, "PATH": "/usr/bin:/bin", "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null",
           "GIT_ATTR_NOSYSTEM": "1", "GIT_TERMINAL_PROMPT": "0", "GIT_ALLOW_PROTOCOL": "",
           "GIT_NO_REPLACE_OBJECTS": "1", "GIT_NO_LAZY_FETCH": "1", "GIT_OPTIONAL_LOCKS": "0"}
    return command("/usr/sbin/runuser", "-u", account, "--", "/usr/bin/git", "-C", path,
                   "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", *args, env=env).stdout


def git_inventory(db_inventory, writable, entries, *, workspace_root=WORKSPACES, git=git):
    def authorized(path):
        require(path in entries and path.resolve(strict=True) == path and path.is_dir() and
                any(path_in_tree(path, Path(root)) for root in writable), "A registered Git path or workspace is outside the authorized roots.")

    repositories = {Path(workspace["repository_path"]) for workspace in db_inventory["workspaces"] if workspace["repository_path"]}
    for workspace in db_inventory["workspaces"]:
        authorized(Path(workspace["working_directory"]))

    # Also verify .git files and directories found below the packaged workspace
    # roots, including linked worktrees and local unregistered test repositories.
    worktrees = set()
    for path in entries:
        if path.name == ".git" and path_in_tree(path, workspace_root, True):
            require(not path.is_symlink(), "Unsupported Git metadata link.")
            if path.is_dir():
                repositories.add(path.parent)
            else:
                worktrees.add(path.parent)

    def verify_repository(repository):
        authorized(repository)
        metadata = repository / ".git"
        require(metadata in entries and metadata.is_dir(), "A registered repository is not a standalone local Git checkout.")
        require(not any(occupied(metadata / item) for item in ("commondir", "gitdir", "config.worktree",
                    "objects/info/alternates", "objects/info/http-alternates")), "A repository depends on external Git metadata.")
        for path in entries:
            if path_in_tree(path, metadata, True):
                require(not path.is_symlink() and not path.name.endswith(".lock"),
                        "Git metadata contains a link or an active writer lock.")
        regular(metadata / "config", 1024 * 1024)
        config = git(repository, "config", "--file", metadata / "config", "--no-includes", "--null", "--list")
        for entry in config.split(b"\0"):
            key, _, value = entry.partition(b"\n")
            require(not (key.startswith((b"include.", b"includeif.", b"filter.", b"credential.", b"url.", b"http."))
                         or key.endswith(b".promisor") or key in
                         (b"core.worktree", b"core.sshcommand", b"extensions.worktreeconfig", b"extensions.partialclone")),
                    "A repository depends on unsupported Git or credential configuration.")
            if re.fullmatch(rb"remote\..+\.(url|pushurl)", key) and b"://" in value:
                remote = urlsplit(os.fsdecode(value))
                require(remote.password is None and not (remote.scheme in ("http", "https")
                        and (remote.username is not None or remote.query or remote.fragment)),
                        "A Git remote can contain account credentials. Use the authorized project configuration without embedded secrets.")
        listed = git(repository, "worktree", "list", "--porcelain", "-z")
        paths = {Path(os.fsdecode(value.removeprefix(b"worktree "))) for value in listed.split(b"\0")
                 if value.startswith(b"worktree ")}
        require(repository in paths, "Git did not identify the registered repository.")
        for tree in paths:
            authorized(tree)
            require(tree == repository or tree in worktrees, "A linked Git worktree is missing.")
        git(repository, "fsck", "--full", "--no-progress")
        refs = git(repository, "for-each-ref", "--format=%(refname) %(objectname)")
        return {"refs": hashlib.sha256(refs).hexdigest(), "trees": {str(tree): worktree_state(tree, metadata) for tree in sorted(paths)}}

    def worktree_state(tree, metadata):
        common = os.fsdecode(git(tree, "rev-parse", "--path-format=absolute", "--git-common-dir")).rstrip("\n")
        require(common == str(metadata), "Git worktree points to unexpected metadata.")
        if tree != metadata.parent:
            gitdir = Path(os.fsdecode(git(tree, "rev-parse", "--absolute-git-dir")).rstrip("\n"))
            require(path_in_tree(gitdir, metadata / "worktrees", True) and gitdir in entries and
                    (gitdir / "gitdir").read_text().rstrip("\n") == str(tree / ".git"),
                    "Git worktree linkage is incomplete.")
        status = git(tree, "status", "--porcelain=v2", "-z", "--untracked-files=all")
        return {"status": hashlib.sha256(status).hexdigest(),
                "head": os.fsdecode(git(tree, "rev-parse", "--verify", "HEAD")).rstrip("\n")}

    result = {str(repo): verify_repository(repo) for repo in sorted(repositories)}
    require(worktrees <= {Path(tree) for repo in result.values() for tree in repo["trees"]}, "A Git worktree has no backed up repository.")
    for record in db_inventory["active_trees"]:
        path = str(Path(record["workspace_directory"]) / f"roadmapper-{record['revision_id']}")
        require(path in result.get(record["repository_path"], {}).get("trees", {}),
                "An active revision worktree is missing from its registered repository.")
        require(git(path, "symbolic-ref", "HEAD").decode().strip() == f"refs/heads/roadmapper/{record['revision_id']}",
                "An active revision worktree is attached to a different branch.")
    return result


def spool_summary(entries):
    count = 0
    for path in entries:
        if path.parent != SPOOL or path.name in (".lock", "identity.json"):
            continue
        require(path.is_dir() and re.fullmatch(rf"(git-(accept-|restart-|release-)?)?{UUID.pattern}", path.name),
                "The Agent spool contains an unknown entry outside its execution journals.")
        count += 1
    return {"journal_directories": count, "codex_home": "excluded"}


def backup_status(manifest):
    private = STATE / f".backup-status-{uuid.uuid4()}"
    write_json(private, {"format": FORMAT, "completed_at": manifest["completed_at"]})
    try:
        os.chown(private, 0, grp.getgrnam("roadmapper-web").gr_gid)
        private.chmod(0o640)
        sync_fs(private)
        private.replace(STATE / "backup-status.json")
        sync_fs(STATE)
    finally:
        if occupied(private):
            private.unlink()


def archive_parts(private, destination, manifest):
    write_json(private / "manifest.json", manifest)
    with tarfile.open(destination, "w", format=tarfile.PAX_FORMAT) as archive:
        for name in ("manifest.json", *PARTS):
            archive.add(private / name, arcname=name, recursive=False)
    sync_fs(destination)


def verified_members(archive):
    members = archive.getmembers()
    require([entry.name for entry in members] == ["manifest.json", *PARTS] and
            all(entry.isfile() and not entry.issparse() for entry in members)
            and members[0].size <= 32 * 1024 * 1024, "Archive components are missing or unexpected.")
    return members


def check_published(path, manifest):
    with tarfile.open(path, "r:") as archive:
        manifest_member, *components = verified_members(archive)
        with archive.extractfile(manifest_member) as stream:
            require(json.load(stream) == manifest, "The external backup manifest could not be verified.")
        for member in components:
            with archive.extractfile(member) as stream:
                checksum = hashlib.file_digest(stream, "sha256").hexdigest()
                require(checksum == manifest["components"][member.name],
                        "An external backup component could not be verified.")


def load_archive(path, expected, private):
    safe_directory(path.parent)
    info = regular(path)
    require(info.st_uid == 0 and not info.st_mode & 0o077, "The backup archive must be root-owned and private.")
    # Copy into the private staging area so the authenticated bytes and the
    # bytes unpacked below are the same even on externally hosted storage.
    local = private / "archive.tar"
    shutil.copyfile(path, local)
    require(digest(local) == expected, "Backup archive SHA-256 mismatch.")
    with tarfile.open(local, "r:") as archive:
        for entry in verified_members(archive):
            with archive.extractfile(entry) as src, (private / entry.name).open("xb") as dest:
                shutil.copyfileobj(src, dest, length=1024 * 1024)
    manifest = read_json(private / "manifest.json", 32 * 1024 * 1024)
    require(manifest["format"] == FORMAT and manifest["scope"] == "single-host-complete" and
            manifest["release"] in RELEASES and UUID.fullmatch(manifest["backup_id"]) and
            re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ", manifest["completed_at"]),
            "Unsupported or incomplete backup manifest.")
    require(set(manifest["components"]) == set(PARTS) and
            all(digest(private / name) == manifest["components"][name] for name in PARTS),
            "An archived component SHA-256 does not match.")
    return manifest


def retention_directory(target):
    private_directory(target)
    mount = output("findmnt", "--noheadings", "--output", "FSTYPE", "--target", target)
    require(mount not in ("", "tmpfs", "ramfs") and target.stat().st_dev != Path("/").stat().st_dev and
            not any(path_in_tree(target, root) or path_in_tree(root, target) for root in ROOTS),
            "Use a mounted external backup directory outside the installation.")


def require_no_pending_installation():
    require(not occupied(PENDING) and not occupied(CONFIG / "restore-pending")
            and not occupied(STATE / "update-backup/pending"),
            "An interrupted backup, restore or update needs inspection.")


def backup(args, private, major, os_id, log):
    target = args.destination
    backup_destination(target, ROOTS)
    require_no_pending_installation()
    users = account_inventory()
    for root in ROOTS:
        safe_directory(root.parent)
        require(occupied(root) and not root.is_symlink(), "The regular single-host installation is required.")
    safe_directory(WEB)
    with lock(WEB, os.O_DIRECTORY):
        version = installed_version()
        node = runtime(node_path(UNITS / WEB_UNIT))
        writable = installed_units(version, node["node"])
        require(all(unit_property(service, "ActiveState") == "active" for service in SERVICES),
                "All regular Roadmapper services must be active before backup.")
        db = Database(major, log)
        db.peer()
        db.connection_limit(-1)
        db.roles()
        # Reject obviously unsupported installations before requesting downtime.
        agent_id, token_hash = identity()
        db.inventory(agent_id, token_hash)
        name, address = verify_tls(private)
        with ExitStack() as source:
            def resume():
                # The spool lock is released first by ExitStack.
                db.fence(-1)
                db.connection_limit(-1)
                stamp = db.sql("roadmapper", "SELECT clock_timestamp()")
                manager("start", WEB_UNIT, PROXY_UNIT)
                wait_ready(lambda: https_ready(name, address), "Source HTTPS did not recover.")
                if stopped(AGENT_UNIT):
                    manager("start", AGENT_UNIT)
                wait_ready(lambda: db.heartbeat_after(agent_id, stamp), "The source Agent did not send a new heartbeat.")
                PENDING.unlink()
                sync_fs(STATE)

            write_json(PENDING, {"started_at": datetime.now(timezone.utc).isoformat()})
            sync_fs(PENDING)
            source.callback(resume)
            manager("stop", PROXY_UNIT)
            manager("stop", WEB_UNIT)
            require(stopped(WEB_UNIT) and stopped(PROXY_UNIT), "Web ingress did not stop.")
            db.fence(0)
            db.connection_limit(0)
            db.no_clients()
            pid = int(unit_property(AGENT_UNIT, "MainPID"))
            require(pid > 0, "The local Agent main process could not be identified.")
            process_fence(users, pid)
            db.verify_pending()
            process_fence(users, pid)
            manager("stop", AGENT_UNIT)
            require(all(stopped(service) for service in SERVICES), "Roadmapper units did not stop.")
            process_fence(users)
            regular(SPOOL / ".lock")
            source.enter_context(lock(SPOOL / ".lock"))
            entries = scan_tree(users)
            check_backup_alias(target, entries)
            db_inventory = db.inventory(agent_id, token_hash)
            db.verify_pending()
            git_state = git_inventory(db_inventory, writable, entries)
            db.dump(private / "roadmapper.dump")
            db_state = db.fingerprint(private)
            tree_archive(private / "filesystem.tar", entries)
            require(entries == scan_tree(users) and db_state == db.fingerprint(private) and
                    all(stopped(service) for service in SERVICES), "The installation changed during capture.")
            process_fence(users)
            db.no_clients()
            spool = spool_summary(entries)
        identifier = str(uuid.uuid4())
        completed = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        manifest = {"format": FORMAT, "scope": "single-host-complete", "backup_id": identifier,
                    "completed_at": completed, "os": os_id, "pg_major": major, "pg_version": db.version,
                    "host": os.uname().nodename, "machine_id": Path("/etc/machine-id").read_text().strip(),
                    "agent_id": agent_id, "release": version, "runtime": node, "system_users": users,
                    "db": db_state, "inventory": db_inventory, "git": git_state, "spool": spool,
                    "components": {name: digest(private / name) for name in PARTS}}
        manifest["retention"] = "managed" if args.retention_managed else "protected"
        filename = f"roadmapper-{completed.replace(':', '')}-{identifier}.tar"
        final = target / filename
        with tempfile.TemporaryDirectory(prefix=".roadmapper-incomplete-", dir=target) as staging:
            staging_path = Path(staging) / filename
            archive_parts(private, staging_path, manifest)
            check_published(staging_path, manifest)
            sha = digest(staging_path)
            os.link(staging_path, final)  # Atomic no-replace publication on the destination filesystem.
            sync_fs(target)
        backup_status(manifest)
        print(f"Published {final}\nSHA-256 {sha}")
        print(f"Codex session IDs in PostgreSQL: {db_inventory['codex_session_ids']}. Local Codex home and login were excluded.")


def check_target_paths():
    for path in (*ROOTS, Path("/var/lib/private/roadmapper"), Path("/var/lib/private/roadmapper-agent"),
                 Path("/run/roadmapper-proxy"), Path("/etc/systemd/system/roadmapper-backup.timer"),
                 Path("/etc/systemd/system/roadmapper-backup.service")):
        parent = next(ancestor for ancestor in path.parents if occupied(ancestor))
        safe_directory(parent)
        require(not occupied(path), "A target installation path is already occupied.")
    for service in SERVICES:
        require(unit_property(service, "LoadState") == "not-found", "The target systemd manager already knows a Roadmapper unit.")
        for path in output("systemd-analyze", "unit-paths").splitlines():
            base = Path(path)
            require(not occupied(base / service) and not occupied(base / (service + ".d"))
                    and not any(occupied(link) for link in base.glob(f"*.wants/{service}"))
                    and not any(occupied(link) for link in base.glob(f"*.requires/{service}"))
                    and not any(occupied(link) for link in base.glob(f"*.upholds/{service}")),
                    "A target unit path, override or enablement is already present.")
    for port in (80, 443, 8081):
        require(not output("ss", "-H", "-ltn", f"sport = :{port}"), "A Roadmapper target port is already in use.")


def fresh_users(users):
    require(set(users) == set(ACCOUNTS), "Archive lacks the regular service accounts.")
    seen_uids, seen_gids = set(), set()
    for account, ids in users.items():
        uid, gid = ids["uid"], ids["gid"]
        require(type(uid) is int and type(gid) is int and 0 < uid < 1000 and 0 < gid < 1000
                and uid not in seen_uids and gid not in seen_gids, "Unsupported service UID/GID in archive.")
        seen_uids.add(uid)
        seen_gids.add(gid)
        require(not any(user.pw_name == account or user.pw_uid == uid or user.pw_gid == gid for user in pwd.getpwall())
                and not any(group.gr_name == account or group.gr_gid == gid for group in grp.getgrall()),
                "A required service account name, UID or GID is occupied on the target.")


def restore(args, private, major, os_id, log):
    manifest = load_archive(args.archive, args.sha256, private)
    require((manifest["os"], manifest["pg_major"]) == (os_id, major), "Target OS and PostgreSQL major must match the backup.")
    staged = private / "tree"
    staged.mkdir()
    users = manifest["system_users"]
    require(set(users) == set(ACCOUNTS), "Archive lacks the regular service accounts.")
    members = unpack_tree(private / "filesystem.tar", staged, users)
    db = Database(major, log)
    db.check_dump(private / "roadmapper.dump")
    check_target_paths()
    fresh_users(users)
    db.fresh()
    db.target_peer_rules()
    node = node_path(staged / (UNITS / WEB_UNIT).relative_to("/"))
    require(str(node) == manifest["runtime"]["node"], "Saved Node executable disagrees with the manifest.")
    if path_in_tree(node, WEB, True):
        member = members.get(node)
        require(member and member.isfile() and member.uid == 0 and
                digest(staged / node.relative_to("/")) == manifest["runtime"]["sha256"], "Saved Node binary does not match the manifest.")
    else:
        require(runtime(node) == manifest["runtime"], "Install the exact system Node executable before restoring.")
    # Check the staged archive on every invocation, using the current target
    # clock and addresses, before creating any persistent installation state.
    verify_tls(private, staged=staged)
    if not args.apply:
        print(f"Restore preflight verified archive and fresh target for {manifest['release']}. Add --apply to write the installation.")
        return

    print("Writing fresh isolated target. Services remain stopped and disabled.", flush=True)
    for account, home in ACCOUNTS.items():
        ids = users[account]
        command("groupadd", "--system", "--gid", str(ids["gid"]), account)
        command("useradd", "--system", "--no-create-home", "--no-log-init", "--uid", str(ids["uid"]),
                "--gid", str(ids["gid"]), "--home-dir", home, "--shell", "/usr/sbin/nologin", account)
    # No units are installed until the database, Git and filesystem payload
    # have all passed independent verification. Never replace existing paths.
    for path in members:
        if path in ROOTS and path.parent != UNITS:
            command("cp", "-aT", "--no-clobber", staged / path.relative_to("/"), path)
    for service in SERVICES:
        require(stopped(service), "A Roadmapper service unexpectedly started during restore.")
    db.restore(private / "roadmapper.dump")
    require(db.fingerprint(private) == manifest["db"], "Restored database data, roles or ACLs differ from the archive baseline.")
    agent_id, token_hash = identity()
    require(agent_id == manifest["agent_id"] and installed_version() == manifest["release"]
            and runtime(node) == manifest["runtime"], "Restored version, runtime or Agent identity differs.")
    inventory = db.inventory(agent_id, token_hash)
    require(inventory == manifest["inventory"], "Restored database workspace or session inventory differs.")
    db.verify_pending()
    verify_tls(private)
    # Install but never enable the units. Keep a persistent manual activation
    # marker while verifying the installed paths and the effective unit definitions.
    marker = CONFIG / "restore-pending"
    write_json(marker, {"backup_id": manifest["backup_id"]})
    for path in ROOTS:
        if path.parent == UNITS:
            command("cp", "-aT", "--no-clobber", staged / path.relative_to("/"), path)
    manager("daemon-reload")
    writable = installed_units(manifest["release"], node)
    check_installed_tree(staged, members)
    entries = scan_tree(users)
    require(git_inventory(inventory, writable, entries) == manifest["git"] and
            spool_summary(entries) == manifest["spool"], "Restored Git or spool inventory differs.")
    require(all(stopped(service) for service in SERVICES), "A Roadmapper service unexpectedly started during restore.")
    process_fence(users)
    db.fence(-1)
    try:
        db.peer()
        backup_status(manifest)
        sync_fs(STATE)
        marker.unlink()
        sync_fs(CONFIG)
    except BaseException:
        db.fence(0)
        raise
    print("Verified PostgreSQL data and ACLs, Git refs and worktrees, installed bytes, TLS, and the Agent spool.")
    print("Roadmapper services are stopped and disabled. Follow the documented source-isolation and manual activation steps.")
    print(f"Codex session IDs without restored local sessions/login: {inventory['codex_session_ids']}.")


def main():
    parser = argparse.ArgumentParser()
    modes = parser.add_subparsers(dest="mode", required=True)
    save = modes.add_parser("backup", help="Capture the regular single-host installation")
    save.add_argument("--destination", required=True, type=Path, help="Root-private directory outside the installation on durable storage")
    save.add_argument("--retention-managed", action="store_true", help="Allow explicit retention runs to expire this archive")
    retention = modes.add_parser("retention", help="Check or apply external full-backup retention")
    retention.add_argument("--destination", required=True, type=Path)
    retention.add_argument("--days", type=int, default=14)
    action = retention.add_mutually_exclusive_group(required=True)
    action.add_argument("--dry-run", action="store_true")
    action.add_argument("--apply", action="store_true")
    recover = modes.add_parser("restore", help="Verify and restore onto a fresh isolated host")
    recover.add_argument("--authorized-isolated-target", required=True, action="store_true")
    recover.add_argument("--apply", action="store_true", help="Write the installation and leave all Roadmapper units stopped")
    recover.add_argument("archive", type=Path)
    recover.add_argument("sha256", type=str.lower)
    args = parser.parse_args()
    require(os.geteuid() == 0, "Run this tool as root on the authorized host.")
    if args.mode == "restore":
        require(re.fullmatch(r"[a-f0-9]{64}", args.sha256), "Provide the SHA-256 recorded at the trusted backup source.")
    os.umask(0o077)
    if args.mode == "retention":
        from backup_retention import expire
        with ExitStack() as stack:
            install_locks(stack)
            require_no_pending_installation()
            safe_directory(WEB)
            with lock(WEB, os.O_DIRECTORY):
                retention_directory(args.destination)
                agent, _ = identity()
                expire(args.destination, args.days, args.apply, agent, retention_directory)
        return
    os_id, major = os_version()
    with ExitStack() as stack:
        # Use fixed paths and environment. Do not write archive payloads to
        # /tmp by default, where a tmpfs can exhaust RAM on larger installations.
        install_locks(stack)
        private = Path(stack.enter_context(tempfile.TemporaryDirectory(prefix="roadmapper-backup-", dir="/var/tmp")))
        diagnostic_fd, diagnostic_path = tempfile.mkstemp(prefix="roadmapper-backup-diagnostics-", dir="/var/tmp")
        log = stack.enter_context(os.fdopen(diagnostic_fd, "wb"))
        try:
            if args.mode == "backup":
                backup(args, private, major, os_id, log)
            else:
                restore(args, private, major, os_id, log)
        except BaseException as failure:
            if not isinstance(failure, Refused):
                log.write("".join(traceback.format_exception(failure)).encode())
            log.flush()
            if os.fstat(log.fileno()).st_size:
                print(f"Root-private diagnostics retained at {diagnostic_path}.", file=sys.stderr)
            else:
                os.unlink(diagnostic_path)
            raise
        else:
            os.unlink(diagnostic_path)


def interrupted(signum, frame):
    raise Refused("Interrupted.")


if __name__ == "__main__":
    for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        signal.signal(sig, interrupted)
    try:
        main()
    except Refused as failure:
        print(f"Roadmapper backup/restore: {failure}", file=sys.stderr)
        sys.exit(1)
    except (OSError, KeyError, ValueError, TypeError, RuntimeError, tarfile.TarError):
        print("Roadmapper backup/restore: file, runtime or archive validation failed. See BACKUP-M90.30.md.", file=sys.stderr)
        sys.exit(1)
