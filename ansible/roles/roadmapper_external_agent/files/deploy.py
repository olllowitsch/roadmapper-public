"""Local deployment for the reserved external Agent layout."""
import argparse
import contextlib
import hashlib
import http.client
import io
import json
import os
from pathlib import Path
import platform
import pwd
import grp
import re
import ssl
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
from urllib.parse import urlsplit


sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "roadmapper_install/files"))
from release_version import newer, rank

ACCOUNT = "roadmapper-agent"
UNIT = ACCOUNT + ".service"
LOCAL_UNIT = "roadmapper-local-agent.service"
TOKEN_PATH = "/run/credentials/" + UNIT + "/agent-token"
BASE_UNIT = Path(__file__).resolve().parents[4] / "config/roadmapper-agent.service"
VERSION = re.compile(r"[0-9][A-Za-z0-9.+-]{0,63}")
UUID = r"[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}"
SHA = re.compile(r"[0-9a-f]{64}")
WORKSPACE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,62}")
MAX_ARCHIVE = 64 * 1024 * 1024


class DeploymentError(Exception):
    pass


def require(condition, message):
    if not condition:
        raise DeploymentError(message)


def present(path):
    return os.path.lexists(path)


def read_regular(path, limit, validate=lambda info: True):
    # O_NONBLOCK prevents waiting on a FIFO before the descriptor type check.
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW), "rb") as stream:
        info = os.fstat(stream.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_size <= limit and validate(info),
                f"Dateityp, Größe oder Rechte unzulässig: {path}")
        data = stream.read(limit + 1)
    require(len(data) <= limit, f"Datei zu groß: {path}")
    return data


def release_payload(path, version, expected):
    rank(version)
    require(VERSION.fullmatch(version) and SHA.fullmatch(expected), "Version oder SHA-256 ungültig.")
    archive = read_regular(path, MAX_ARCHIVE)
    require(hashlib.sha256(archive).hexdigest() == expected, "Archiv-SHA-256 stimmt nicht überein.")
    with tarfile.open(fileobj=io.BytesIO(archive), mode="r|gz") as tar:
        manifest = tar.next()
        require(manifest is not None and manifest.name == "manifest.json"
                and manifest.isfile() and manifest.size <= 4096, "Ungültiges Agent-Manifest.")
        metadata = json.load(tar.extractfile(manifest))
        member = tar.next()
        require(member is not None and member.name == "roadmapper-agent"
                and member.isfile() and 64 <= member.size <= MAX_ARCHIVE, "Ungültiges Agent-Binary im Archiv.")
        binary = tar.extractfile(member).read()
        require(tar.next() is None, "Unerwartete Einträge im Agent-Archiv.")
    require(metadata == {
        "format": "roadmapper-external-agent-1", "platform": "linux/amd64",
        "version": version, "binary_sha256": hashlib.sha256(binary).hexdigest(), "heartbeat_proof": 1,
    }, "Manifest, Version, Binary-SHA-256 oder Unterstützung für den Pull-Nachweis fehlt bzw. stimmt nicht überein.")
    require(binary.startswith(b"\x7fELF\x02\x01\x01") and binary[18:20] == b"\x3e\x00",
            "Agent-Binary muss ELF für Linux amd64 sein.")
    return binary


def endpoint(origin):
    try:
        parts = urlsplit(origin)
        require(re.fullmatch(r"https://(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(?::[0-9]{1,5})?/?", origin)
                and parts.hostname and (parts.port is None or parts.port > 0),
                "HTTPS-Origin ohne Zugangsdaten, Pfad, Query oder Fragment erforderlich.")
    except ValueError:
        raise DeploymentError("HTTPS-Origin oder Port ungültig.") from None
    return parts


def authorized(config, token, ca):
    """The controller authenticates before rejecting this incomplete, side-effect-free report."""
    parts = endpoint(config["origin"])
    connection = None
    try:
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        context.hostname_checks_common_name = False
        if ca:
            context.load_verify_locations(cadata=ca.decode("ascii"))
        else:
            context.load_verify_locations(cafile="/etc/ssl/certs/ca-certificates.crt", capath="/etc/ssl/certs")
        context.minimum_version = ssl.TLSVersion.TLSv1_2
        connection = http.client.HTTPSConnection(parts.hostname, parts.port, context=context, timeout=5)
        connection.request("POST", "/api/agent/v1/report", json.dumps({
            "agent_id": config["agent_id"], "event": "workspace_path_checked",
        }), {"Authorization": "Bearer " + token, "Content-Type": "application/json"})
        response = connection.getresponse()
        if response.status == 400 and json.loads(response.read(4096)) == {"error": "Invalid workspace path check ID."}:
            return
        raise DeploymentError(f"Registrierungsprüfung abgelehnt (HTTP {response.status}). UUID, Origin und Token prüfen.")
    except ssl.SSLError:
        raise DeploymentError("TLS-Prüfung fehlgeschlagen: CA, Name und Gültigkeit prüfen.") from None
    except (OSError, UnicodeError, ValueError, http.client.HTTPException):
        raise DeploymentError("Registrierungsprüfung fehlgeschlagen: HTTPS-Verbindung oder Controller-Antwort prüfen.") from None
    finally:
        if connection is not None:
            connection.close()


def sync_directory(path):
    fd = os.open(path, os.O_DIRECTORY | os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def write_new(path, data, mode, gid=-1):
    with tempfile.NamedTemporaryFile(dir=path.parent) as temp:
        os.fchmod(temp.fileno(), mode)
        if gid != -1:
            os.fchown(temp.fileno(), -1, gid)
        temp.write(data)
        temp.flush()
        os.fsync(temp.fileno())
        os.link(temp.name, path)
    sync_directory(path.parent)


def raw_json(data):
    return (json.dumps(data, sort_keys=True, indent=2) + "\n").encode()


def prepare_toolchain(args, payload, *, can_change=True, installed_workspaces=None):
    lock = getattr(args, "toolchain_lock", None)
    if lock is None:
        return False
    import toolchain

    try:
        return toolchain.prepare_from_lock(lock, check=args.check, maintenance=args.maintenance_confirmed and can_change,
                                           payload=payload, installed_workspaces=installed_workspaces)
    except toolchain.DeploymentError as error:
        hint = ""
        if not can_change:
            hint = f" Für Änderungen {UNIT} im bestätigten Wartungsfenster kontrolliert anhalten."
        raise DeploymentError(f"Toolchain: {error}{hint}") from None


class Host:
    prefix = Path("/opt/roadmapper-agent")
    config_dir = Path("/etc/roadmapper-agent")
    spool = Path("/var/lib/roadmapper-agent")
    private_spool = Path("/var/lib/private/roadmapper-agent")
    fresh_workspaces = Path("/srv/roadmapper-agent-workspaces")
    legacy_workspaces = Path("/srv/roadmapper-workspaces")
    units = Path("/etc/systemd/system")
    lock_path = Path("/run/lock/roadmapper-agent-install")
    root_uid = 0

    def __init__(self):
        self.current = self.prefix / "current"
        self.releases = self.prefix / "releases"
        self.unit = self.units / UNIT
        self.dropin = self.units / (UNIT + ".d") / "30-workspaces.conf"
        self.config = self.config_dir / "agent.json"
        self.token = self.config_dir / "agent-token"
        self.ca = self.config_dir / "ca.pem"
        self.pending = self.config_dir / "deployment-pending.json"

    def platform_check(self):
        release = platform.freedesktop_os_release()
        require(os.geteuid() == 0 and release.get("ID") == "ubuntu"
                and release.get("VERSION_ID") in {"24.04", "26.04"}
                and platform.machine() == "x86_64", "Root auf Ubuntu 24.04 oder 26.04 (amd64) erforderlich.")

    def command(self, *args, timeout=25):
        result = subprocess.run(args, text=True, capture_output=True, timeout=timeout,
                                env={"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "LANG": "C.UTF-8"})
        require(result.returncode == 0, f"{Path(args[0]).name} fehlgeschlagen ({args[1]}, Exit {result.returncode}).")
        return result.stdout.strip()

    def ctl(self, *args):
        return self.command("systemctl", *args, timeout=100)

    def property(self, field, unit=UNIT):
        return self.ctl("show", "--property", field, "--value", unit)

    def unit_paths(self):
        return [Path(path) for path in self.command("systemd-analyze", "unit-paths").splitlines()]

    def account(self):
        try:
            user = pwd.getpwnam(ACCOUNT)
        except KeyError:
            user = None
        try:
            group = grp.getgrnam(ACCOUNT)
        except KeyError:
            group = None
        return user, group

    def as_agent(self, *args):
        return self.command("runuser", "-u", ACCOUNT, "--", *args)

    def owner(self, info):
        return info.st_uid == self.root_uid and not info.st_mode & 0o022

    def private(self, info):
        return info.st_uid == self.root_uid and stat.S_IMODE(info.st_mode) in (0o400, 0o600)

    def directory(self, path, owner=None, mode=None):
        info = path.lstat()
        require(path.resolve() == path and stat.S_ISDIR(info.st_mode)
                and (owner is None or info.st_uid == owner)
                and (mode is None or stat.S_IMODE(info.st_mode) == mode),
                f"Unsicheres, abweichendes oder verlinktes Verzeichnis: {path}")
        if owner == self.root_uid:
            require(self.owner(info), f"Verzeichnis ist für Gruppe oder andere schreibbar: {path}")

    def trusted_parents(self, path):
        for parent in path.parents:
            self.directory(parent, self.root_uid)

    @contextlib.contextmanager
    def lock(self, check):
        if check:
            require(not present(self.lock_path), "Ein Agent-Deployment läuft bereits oder die Sperre muss geprüft werden.")
            yield
        else:
            try:
                self.lock_path.mkdir(mode=0o700)
            except FileExistsError:
                raise DeploymentError("Ein Agent-Deployment läuft bereits oder die Sperre muss geprüft werden.") from None
            try:
                yield
            finally:
                self.lock_path.rmdir()

    def unit_collision_check(self, existing):
        for directory in self.unit_paths():
            unit = directory / UNIT
            if unit != self.unit or not existing:
                require(not present(unit), f"Kollision mit systemd-Datei: {unit}")
            for name in (UNIT + ".d", "roadmapper-.service.d", "service.d"):
                path = directory / name
                if path == self.dropin.parent and existing:
                    self.directory(path, self.root_uid)
                    require(set(path.iterdir()) == {self.dropin}, f"Unbekannte systemd-Ergänzung: {path}")
                else:
                    require(not present(path), f"Unbekannte systemd-Ergänzung: {path}")
            for alias in directory.glob("*.service"):
                require(alias == self.unit or not alias.is_symlink() or os.path.realpath(alias) != str(self.unit),
                        f"Fremder systemd-Alias für den externen Agenten: {alias}")
            for suffix in ("wants", "requires", "upholds"):
                dependencies = directory / f"{UNIT}.{suffix}"
                require(not present(dependencies), f"Fremde Startabhängigkeiten: {dependencies}")
                for entry in directory.glob(f"*.{suffix}/{UNIT}"):
                    require(existing and entry == self.units / "multi-user.target.wants" / UNIT
                            and entry.is_symlink() and entry.resolve() == self.unit,
                            f"Kollision mit systemd-Abhängigkeit: {entry}")
        if not existing:
            require(self.property("LoadState") == "not-found", f"systemd kennt bereits {UNIT}.")

    def verify_unit(self, user):
        require(read_regular(self.unit, 8192, self.owner) == BASE_UNIT.read_bytes(),
                f"Fremde oder angepasste Unit: {self.unit}")
        require(self.property("FragmentPath") == str(self.unit) and
                self.property("DropInPaths") == str(self.dropin) and self.property("Names") == UNIT
                and self.property("NeedDaemonReload") == "no" and self.property("LoadState") == "loaded",
                "systemd verwendet eine abweichende Unit, Ergänzung oder einen veralteten Zustand.")
        expected = {"User": ACCOUNT, "Group": ACCOUNT, "DynamicUser": "no", "KillMode": "control-group",
                    "ProtectSystem": "strict", "NoNewPrivileges": "yes", "ProtectHome": "yes"}
        for field, value in expected.items():
            require(self.property(field) == value, f"Abweichende systemd-Eigenschaft: {field}.")
        for field in ("ConsistsOf", "BoundBy", "RequiredBy", "UpheldBy", "PropagatesStopTo"):
            require(not self.property(field), f"Fremde systemd-Abhängigkeit für {UNIT}: {field}.")
        if self.property("LoadState", LOCAL_UNIT) == "loaded":
            require(self.property("User", LOCAL_UNIT) != user.pw_name,
                    f"{LOCAL_UNIT} verwendet das Konto des externen Agenten.")

    def new_account(self):
        self.command("groupadd", "--system", ACCOUNT)
        self.command("useradd", "--system", "--no-create-home", "--no-log-init", "--gid", ACCOUNT,
                     "--home-dir", str(self.spool), "--shell", "/usr/sbin/nologin", ACCOUNT)
        return self.account()[0]

    def owned_directory(self, path, mode, uid, gid):
        path.mkdir(mode=mode)
        os.chown(path, uid, gid)

    def unit_content(self, workspaces):
        return ("[Service]\nDynamicUser=no\nUser=roadmapper-agent\nGroup=roadmapper-agent\n"
                "StateDirectory=roadmapper-agent\nStateDirectoryMode=0700\n"
                "Environment=PATH=/usr/local/bin:/usr/bin:/bin\nRestrictAddressFamilies=\n"
                "RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK\n"
                + "".join(f"ReadWritePaths={path}\n" for path in workspaces)).encode()

    def read_install_input(self, args):
        require(args.credentials and args.workspace and len(set(args.workspace)) == len(args.workspace)
                and all(WORKSPACE.fullmatch(name) for name in args.workspace),
                "Datei mit vorhandener Registrierung und eindeutige Workspace-Namen angeben.")
        try:
            origin, agent_id, token = read_regular(args.credentials, 999, self.private).decode("ascii").splitlines()
        except (ValueError, UnicodeError):
            raise DeploymentError("Private Eingabedatei muss genau Origin, UUID und Token auf drei Zeilen enthalten.") from None
        require(agent_id.lower() == args.agent_id and SHA.fullmatch(token), "Registrierungs-UUID oder Token ungültig.")
        config = dict(origin=origin, agent_id=agent_id.lower(), token_file=TOKEN_PATH,
                      ca_file=str(self.ca) if args.ca else "", spool_directory=str(self.spool),
                      workspace_root=str(self.fresh_workspaces))
        ca = read_regular(args.ca, 65536, self.owner) if args.ca else None
        require(ca != b"", "CA-Datei ist leer.")
        return config, token, ca

    def read_existing(self, args):
        config = json.loads(read_regular(self.config, 4096, self.owner))
        require(isinstance(config, dict) and set(config) == {"origin", "agent_id", "token_file", "ca_file",
                                                             "spool_directory", "workspace_root"}
                and all(isinstance(value, str) for value in config.values())
                and config["agent_id"].lower() == args.agent_id and config["token_file"] == TOKEN_PATH
                and config["ca_file"] in ("", str(self.ca)) and config["spool_directory"] == str(self.spool)
                and config["workspace_root"] in (str(self.legacy_workspaces), str(self.fresh_workspaces)),
                "Agent-UUID oder Bestandslayout stimmt nicht überein.")
        if args.credentials or args.workspace or args.ca:
            require(args.action == "install", "Bestehende Registrierung, TLS und Workspaces werden aus agent.json gelesen.")
            expected, token, ca = self.read_install_input(args)
            require(config == expected and read_regular(self.token, 65, self.private).decode("ascii").removesuffix("\n") == token
                    and (not config["ca_file"] or read_regular(self.ca, 65536, self.owner) == ca),
                    "Installationseingabe weicht vom bestehenden Agenten ab.")
        workspaces = self.workspace_grants(Path(config["workspace_root"]))
        if args.workspace:
            require(set(args.workspace) == {path.name for path in workspaces}, "Workspace-Auswahl weicht vom bestehenden Agenten ab.")
        token = read_regular(self.token, 65, self.private).decode("ascii").removesuffix("\n")
        require(SHA.fullmatch(token), "Bestandstoken hat ein ungültiges Format.")
        ca = read_regular(self.ca, 65536, self.owner) if config["ca_file"] else None
        require(ca != b"", "CA-Datei ist leer.")
        return config, token, ca, workspaces

    def workspace_grants(self, root):
        self.directory(root, self.root_uid, 0o750)
        prefix = f"ReadWritePaths={root}/"
        content = read_regular(self.dropin, 65536, self.owner)
        names = [line.removeprefix(prefix) for line in content.decode("ascii").splitlines() if line.startswith(prefix)]
        require(names and len(set(names)) == len(names) and all(WORKSPACE.fullmatch(name) for name in names),
                "Workspace-Freigaben im systemd-Drop-in passen nicht zum Bestandslayout.")
        workspaces = [root / name for name in names]
        require(content == self.unit_content(workspaces), "Fremdes oder angepasstes Workspace-Drop-in.")
        return workspaces

    def guarded_layout(self, existing):
        for path in (self.prefix, self.config_dir, self.spool, self.units / UNIT, self.fresh_workspaces):
            self.trusted_parents(path)
        # A previous DynamicUser installation can have a private state directory
        # under this name. The static service must not adopt it.
        self.trusted_parents(self.private_spool.parent)
        if present(self.private_spool.parent):
            self.directory(self.private_spool.parent, self.root_uid)
        require(not present(self.private_spool), f"Fremder systemd-Zustand: {self.private_spool}")
        self.unit_collision_check(existing)
        user, group = self.account()
        if existing:
            require(user and group and user.pw_uid != 0 and user.pw_gid == group.gr_gid
                    and user.pw_dir == str(self.spool) and user.pw_shell == "/usr/sbin/nologin",
                    "Dienstkonto entspricht nicht dem statischen externen Agenten.")
            require([record.pw_name for record in pwd.getpwall() if record.pw_uid == user.pw_uid] == [ACCOUNT],
                    "Die UID des Agent-Kontos wird von einem weiteren Konto verwendet.")
            for path, mode in ((self.prefix, 0o755), (self.releases, 0o755), (self.config_dir, 0o750)):
                self.directory(path, self.root_uid, mode)
            self.directory(self.spool, user.pw_uid, 0o700)
            require(self.spool.stat().st_gid == group.gr_gid, "Spool-Gruppe stimmt nicht mit dem Agent-Konto überein.")
        else:
            require(user is None and group is None, "Das reservierte externe Dienstkonto oder die Gruppe existiert bereits.")
            for path in (self.prefix, self.config_dir, self.spool, self.fresh_workspaces, self.dropin.parent, self.unit):
                require(not present(path), f"Reservierter Pfad ist bereits belegt: {path}")
            if self.property("LoadState", LOCAL_UNIT) == "loaded":
                require(self.property("User", LOCAL_UNIT) != ACCOUNT,
                        f"{LOCAL_UNIT} verwendet das reservierte externe Dienstkonto.")
        return user

    def verify_permissions(self, user, config, workspaces):
        self.trusted_parents(Path(config["workspace_root"]))
        def access(mode, path):
            try:
                self.as_agent("/usr/bin/test", mode, path)
            except DeploymentError:
                raise DeploymentError(f"Agent-Konto hat kein {mode} für {path}.") from None

        access("-r", self.config)
        if config["ca_file"]:
            access("-r", self.ca)
        for directory in [self.spool, *workspaces]:
            self.directory(directory)
            require(directory.stat().st_uid == user.pw_uid, f"Verzeichnis gehört nicht dem Agent-Konto: {directory}")
            for mode in ("-r", "-w", "-x"):
                access(mode, directory)

    def active_release(self):
        info = self.current.lstat()
        require(stat.S_ISLNK(info.st_mode) and info.st_uid == self.root_uid, "current muss ein eigener Release-Symlink sein.")
        target = self.current.readlink()
        require(target.parent == Path("releases") and VERSION.fullmatch(target.name),
                "current zeigt nicht auf ein externes Agent-Release.")
        self.binary(target.name)
        return target.name

    def binary(self, version):
        release = self.releases / version
        directory = release / "bin"
        for path in (release, directory):
            self.directory(path, self.root_uid, 0o755)
        return directory / "roadmapper-agent"

    def verify_binary(self, version, payload=None):
        binary = self.binary(version)
        data = read_regular(binary, MAX_ARCHIVE, self.owner)
        require(payload is None or data == payload, f"Release {version} ist bereits mit anderen Bytes belegt.")
        require(self.as_agent(binary, "-version") == version, f"Binary meldet eine abweichende Version: {version}.")
        return binary

    def stage(self, version, payload):
        release = self.releases / version
        if not present(release):
            with tempfile.TemporaryDirectory(prefix=".staging-", dir=self.releases) as directory:
                temp = Path(directory)
                temp.chmod(0o755)
                (temp / "bin").mkdir(mode=0o755)
                write_new(temp / "bin/roadmapper-agent", payload, 0o755)
                require(self.as_agent(temp / "bin/roadmapper-agent", "-version") == version,
                        "Zielbinary meldet eine abweichende Version.")
                self.command("mv", "--no-clobber", "--no-target-directory", temp, release)
                require(not temp.exists(), f"Release-Pfad gleichzeitig belegt: {release}")
                sync_directory(self.releases)
        return self.verify_binary(version, payload)

    def switch(self, version):
        with tempfile.TemporaryDirectory(prefix=".switch-", dir=self.prefix) as directory:
            link = Path(directory) / "current"
            link.symlink_to(Path("releases") / version)
            os.replace(link, self.current)
        sync_directory(self.prefix)

    def configure(self, config, token, ca, names):
        user = self.new_account()
        self.owned_directory(self.config_dir, 0o750, self.root_uid, user.pw_gid)
        self.prefix.mkdir(mode=0o755)
        self.releases.mkdir(mode=0o755)
        self.owned_directory(self.spool, 0o700, user.pw_uid, user.pw_gid)
        self.owned_directory(self.fresh_workspaces, 0o750, self.root_uid, user.pw_gid)
        workspaces = [self.fresh_workspaces / name for name in names]
        for workspace in workspaces:
            self.owned_directory(workspace, 0o700, user.pw_uid, user.pw_gid)
        write_new(self.token, (token + "\n").encode(), 0o600)
        if ca:
            write_new(self.ca, ca, 0o644)
        write_new(self.config, raw_json(config), 0o640, user.pw_gid)
        self.dropin.parent.mkdir(mode=0o755)
        write_new(self.dropin, self.unit_content(workspaces), 0o644)
        write_new(self.unit, BASE_UNIT.read_bytes(), 0o644)
        self.verify_permissions(user, config, workspaces)
        return user

    def spool_identity(self, config, uid):
        identity = f'{config["agent_id"].lower()} {config["origin"].rstrip("/")}/api/agent/v1/pull'
        data = read_regular(self.spool / "identity.json", 4096,
                            lambda info: info.st_uid == uid and stat.S_IMODE(info.st_mode) == 0o600)
        require(json.loads(data) == identity, "Spool-Identität stimmt nicht mit Agent-UUID und Origin überein.")

    def spool_idle(self, uid):
        def acknowledged(path):
            return present(path) and json.loads(read_regular(
                path, 64, lambda info: info.st_uid == uid and stat.S_IMODE(info.st_mode) == 0o600)) is True

        for entry in self.spool.iterdir():
            match = re.fullmatch(r"(git-accept-|git-restart-|git-release-|git-)?(" + UUID + ")", entry.name)
            if not match:
                continue
            self.directory(entry)
            prefix = match[1]
            if prefix in (None, "git-"):
                require(acknowledged(entry / "ack.json"), f"Job oder Git-Operation offen/unbestätigt: {entry.name}")
                continue
            if prefix == "git-accept-":
                attempts = [match[1] for record in entry.iterdir()
                            if (match := re.fullmatch(r"result-([1-9][0-9]*)\.json", record.name))]
                require(attempts and all(acknowledged(entry / f"ack-{attempt}.json") for attempt in attempts),
                        f"Abnahmeergebnis offen/unbestätigt: {entry.name}")
            else:
                attempts = [record for record in entry.iterdir() if re.fullmatch(r"attempt-[1-9][0-9]*", record.name)]
                require(attempts, f"Unvollständiger Git-Spool: {entry.name}")
                for attempt in attempts:
                    self.directory(attempt)
                    require(acknowledged(attempt / "ack.json"), f"Git-Versuch offen/unbestätigt: {entry.name}/{attempt.name}")

    def cgroup_processes(self):
        control_group = self.property("ControlGroup")
        if not control_group:
            return set()
        require(control_group.startswith("/") and ".." not in Path(control_group).parts and control_group != "/",
                "Dienst-cgroup ist nicht eindeutig.")
        directory = Path("/sys/fs/cgroup") / control_group.lstrip("/")
        if not directory.exists():
            return set()
        processes = set()
        def inaccessible(error):
            raise error

        for path, _, names in os.walk(directory, onerror=inaccessible):
            require("cgroup.procs" in names, "Dienst-cgroup kann nicht geprüft werden.")
            processes.update(int(pid) for pid in (Path(path) / "cgroup.procs").read_text().split())
        return processes

    def agent_processes(self, uid):
        # Also see children outside the service cgroup using the dedicated UID.
        return {int(entry.name) for entry in Path("/proc").iterdir()
                if entry.name.isdecimal() and self.process_uid(entry) == uid}

    @staticmethod
    def process_uid(process):
        try:
            return int(next(line for line in (process / "status").read_text().splitlines()
                            if line.startswith("Uid:")).split()[2])
        except (FileNotFoundError, ProcessLookupError):
            return None

    def verify_pid(self, pid, user, binary):
        require(pid > 0 and self.process_uid(Path("/proc") / str(pid)) == user.pw_uid
                and (Path("/proc") / str(pid) / "exe").resolve() == binary,
                "Der laufende Dienst verwendet nicht die erwartete Agent-UID oder das ausgewählte Binary.")

    def idle(self, user, binary, *, check_spool=True):
        state = self.property("ActiveState")
        require(state in ("active", "inactive", "failed"), f"Dienst befindet sich im Übergang ({state}).")
        pid = int(self.property("MainPID"))
        if state == "active":
            self.verify_pid(pid, user, binary)
        else:
            require(pid == 0, "Inaktiver Dienst hat noch eine MainPID.")
        processes = self.cgroup_processes() | self.agent_processes(user.pw_uid)
        require(processes <= ({pid} if pid else set()), "Agent-Kindprozesse oder weitere Prozesse mit der Agent-UID sind aktiv.")
        if check_spool:
            self.spool_idle(user.pw_uid)
        return state

    def heartbeat(self, user, binary, agent_id, version, timeout=30):
        started = time.monotonic_ns()
        deadline = started + int(timeout * 1_000_000_000)
        path = self.spool / "deployment-heartbeat.json"
        while time.monotonic_ns() < deadline:
            if self.property("ActiveState") == "active":
                pid = int(self.property("MainPID"))
                invocation = self.property("InvocationID")
                if pid and re.fullmatch(r"[a-f0-9]{32}", invocation):
                    self.verify_pid(pid, user, binary)
                    try:
                        proof = json.loads(read_regular(path, 1024, lambda info:
                                           info.st_uid == user.pw_uid and stat.S_IMODE(info.st_mode) == 0o600))
                    except FileNotFoundError:
                        proof = None
                    if (isinstance(proof, dict) and proof.get("invocation_id") == invocation
                            and type(proof.get("pid")) is int and proof["pid"] == pid
                            and proof.get("agent_id") == agent_id
                            and proof.get("version") == version and type(proof.get("started_ns")) is int
                            and started < proof["started_ns"] <= time.monotonic_ns()
                            and self.property("MainPID") == str(pid)
                            and self.property("InvocationID") == invocation
                            and self.property("ActiveState") == "active"
                            and time.monotonic_ns() < deadline):
                        return
            remaining = deadline - time.monotonic_ns()
            if remaining > 0:
                time.sleep(min(1, remaining / 1_000_000_000))
        raise DeploymentError(f"Kein neuer bestätigter Pull der erwarteten UUID und Version. journalctl -u {UNIT} prüfen.")

    def apply_existing_release(self, args, payload, user, binary, workspaces):
        require(self.property("UnitFileState") == "enabled", "Agent ist nicht regulär aktiviert. Dienstzustand prüfen.")
        state = self.property("ActiveState")
        require(state in ("active", "inactive", "failed"), f"Dienst befindet sich im Übergang ({state}).")
        stopped = state != "active"
        if stopped:
            require(args.maintenance_confirmed, "Exklusives Wartungsfenster für den angehaltenen Agenten bestätigen.")
            require(self.idle(user, binary) != "active", "Der angehaltene Agent wurde zwischenzeitlich gestartet.")
        else:
            self.verify_pid(int(self.property("MainPID")), user, binary)

        # An active service must not become eligible for changes if it stops
        # during the toolchain preflight. Check Mode may still plan the change.
        changed = prepare_toolchain(args, payload, can_change=args.check or stopped, installed_workspaces=workspaces)
        if args.check:
            return False
        if stopped:
            try:
                self.verify_unit(user)
                require(self.property("UnitFileState") == "enabled", "Agent ist nicht mehr regulär aktiviert.")
                state = self.idle(user, binary)
                require(state != "active", "Der angehaltene Agent wurde zwischenzeitlich gestartet.")
                if state == "failed":
                    self.ctl("reset-failed", UNIT)
                self.ctl("start", UNIT)
                self.heartbeat(user, binary, args.agent_id, args.version)
            except (DeploymentError, OSError, subprocess.SubprocessError) as error:
                reason = str(error) if isinstance(error, DeploymentError) else type(error).__name__
                raise DeploymentError(
                    f"Wiederanlauf nicht bestätigt ({reason}). systemctl status und journalctl -u {UNIT} prüfen. "
                    "Die geprüfte Toolchain-Auswahl bleibt bestehen. Ursache im Wartungsfenster beheben und "
                    "denselben Apply mit Agent-UUID, Archiv und Toolchain-Lock wiederholen, sobald der "
                    "Dienstzustand geklärt ist."
                ) from None
        else:
            self.heartbeat(user, binary, args.agent_id, args.version)
        print(f"Identität {args.agent_id}, Version {args.version}: neuer Pull bestätigt")
        return changed or stopped

    def execute(self, args, payload):
        existing = present(self.config)
        require(existing or args.action == "install", "Kein unterstützter externer Agent installiert.")
        user = self.guarded_layout(existing)
        marker = {"agent_id": args.agent_id, "version": args.version, "archive_sha256": args.sha256}
        pending = None
        if present(self.pending):
            pending = json.loads(read_regular(self.pending, 4096, self.private))
            require(args.action == "resume" and isinstance(pending, dict)
                    and all(pending.get(key) == value for key, value in marker.items())
                    and isinstance(pending.get("source"), str)
                    and (not pending["source"] or VERSION.fullmatch(pending["source"])),
                    "Unterbrochener Wechsel: resume mit derselben UUID, Version und Archivprüfsumme verwenden.")
        else:
            require(args.action != "resume", "Kein unterbrochener Wechsel vorhanden.")

        if not existing:
            require(args.maintenance_confirmed,
                    "Exklusives Wartungsfenster für diese UUID und keine zweite Agent-Instanz bestätigen.")
            config, token, ca = self.read_install_input(args)
            print("Preflight: TLS und vorhandene Registrierung prüfen", flush=True)
            authorized(config, token, ca)
            prepare_toolchain(args, payload)
            if args.check:
                return False
            print("Installation: reservierte Pfade und Konto anlegen", flush=True)
            user = self.configure(config, token, ca, args.workspace)
            self.stage(args.version, payload)
            write_new(self.pending, raw_json(dict(marker, source="")), 0o600)
            self.switch(args.version)
            self.command("systemd-analyze", "--man=no", "verify", self.unit)
            self.ctl("daemon-reload")
            self.verify_unit(user)
            prepare_toolchain(args, payload, installed_workspaces=[self.fresh_workspaces / name for name in args.workspace])
        else:
            config, token, ca, workspaces = self.read_existing(args)
            self.verify_permissions(user, config, workspaces)
            # A fresh installation can be interrupted before daemon-reload or
            # before publishing current. Allow only the recorded fresh target.
            fresh_resume = pending is not None and not pending["source"]
            if fresh_resume:
                require(not present(self.current) or self.active_release() == args.version,
                        "current wurde seit der Installation geändert.")
                require(read_regular(self.unit, 8192, self.owner) == BASE_UNIT.read_bytes(),
                        f"Fremde oder angepasste Unit: {self.unit}")
                current = args.version
            else:
                self.verify_unit(user)
                current = self.active_release()
            old_binary = self.verify_binary(current, payload if current == args.version else None)
            require(pending is None or current in (args.version, pending["source"]), "current passt nicht zum unterbrochenen Wechsel.")
            require(args.action != "install" or current == args.version, "Bestehenden Agenten ausdrücklich mit update aktualisieren.")
            if current != args.version:
                require(self.property("UnitFileState") == "enabled", "Quelldienst ist nicht regulär aktiviert.")
                require(newer(current, args.version),
                        "Zielversion muss neuer sein. Downgrade oder gleichwertige Versionsnummer abgelehnt.")
            if not fresh_resume or present(self.spool / "identity.json"):
                self.spool_identity(config, user.pw_uid)
            print("Preflight: TLS und vorhandene Registrierung prüfen", flush=True)
            authorized(config, token, ca)
            if current == args.version and pending is None:
                return self.apply_existing_release(args, payload, user, old_binary, workspaces)
            require(args.maintenance_confirmed, "Exklusives Wartungsfenster für den Agenten bestätigen.")
            if current != args.version:
                self.idle(user, old_binary)
                if present(self.releases / args.version):
                    self.verify_binary(args.version, payload)
            if not fresh_resume or args.check:
                prepare_toolchain(args, payload, installed_workspaces=None if fresh_resume else workspaces)
            if args.check:
                return False
            if fresh_resume:
                if not present(self.current):
                    self.switch(args.version)
                if self.property("LoadState") != "loaded" or self.property("NeedDaemonReload") == "yes":
                    self.command("systemd-analyze", "--man=no", "verify", self.unit)
                    self.ctl("daemon-reload")
                self.verify_unit(user)
                prepare_toolchain(args, payload, installed_workspaces=workspaces)
            if current != args.version:
                self.stage(args.version, payload)
                if pending is None:
                    write_new(self.pending, raw_json(dict(marker, source=current)), 0o600)
                print("Wechsel: Dienst und Spool vor und nach dem Stop prüfen", flush=True)
                self.idle(user, old_binary)
                self.ctl("stop", UNIT)
                require(self.idle(user, old_binary) != "active", "Quelldienst ist nach dem Stop weiterhin aktiv.")
                self.switch(args.version)

        print("Aktivierung: Heartbeat der unveränderten UUID abwarten", flush=True)
        binary = self.verify_binary(args.version, payload)
        if self.property("ActiveState") != "active":
            state = self.idle(user, binary, check_spool=False)
            if args.action == "resume" and state == "failed":
                self.ctl("reset-failed", UNIT)
            self.ctl("start", UNIT)
        self.heartbeat(user, binary, args.agent_id, args.version)
        self.spool_identity(config, user.pw_uid)
        if self.property("UnitFileState") != "enabled":
            self.ctl("enable", UNIT)
            require(self.property("UnitFileState") == "enabled", "Dienst konnte nicht dauerhaft aktiviert werden.")
        self.pending.unlink()
        sync_directory(self.config_dir)
        print(f"Identität {args.agent_id}, Version {args.version}: neuer Pull bestätigt")
        return True


def parse(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("install", "update", "resume"))
    parser.add_argument("archive", type=Path)
    parser.add_argument("sha256")
    parser.add_argument("version")
    parser.add_argument("agent_id", type=str.lower)
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--maintenance-confirmed", action="store_true")
    parser.add_argument("--credentials", type=Path)
    parser.add_argument("--ca", type=Path)
    parser.add_argument("--toolchain-lock", type=Path)
    parser.add_argument("--workspace", action="append", default=[])
    return parser.parse_args(argv)


def main(argv=None):
    args = parse(argv)
    host = Host()
    try:
        os.umask(0o022)
        host.platform_check()
        require(re.fullmatch(UUID, args.agent_id), "Eine explizite Agent-UUID ist erforderlich.")
        payload = release_payload(args.archive, args.version, args.sha256)
        with host.lock(args.check):
            was_changed = host.execute(args, payload)
        print("changed" if was_changed else ("preflight-ok" if args.check else "unchanged"))
    except DeploymentError as exc:
        print(f"Agent-Deployment: {exc}", file=sys.stderr)
        return 1
    except OSError as exc:
        print(f"Agent-Deployment: Hostzugriff fehlgeschlagen (errno {exc.errno}, Pfad {exc.filename}).", file=sys.stderr)
        return 1
    except (ValueError, tarfile.TarError, EOFError, subprocess.SubprocessError):
        print("Agent-Deployment: ungültige Datei, Prozessantwort oder Zeitüberschreitung.", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
