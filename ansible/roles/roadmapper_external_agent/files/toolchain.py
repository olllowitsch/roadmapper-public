"""Prepare and probe the external Agent's pinned Linux toolchain."""
import argparse
from collections import deque
from contextlib import ExitStack, nullcontext
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import signal
import stat
import subprocess
import sys
import tarfile
import tempfile
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parent))
from deploy import (ACCOUNT, LOCAL_UNIT, UNIT, DeploymentError, Host, present, read_regular, require,
                    release_payload, sync_directory, write_new)
from toolchain_probe import PATH, SETTINGS


LOCAL_TOOLCHAIN_DROPIN = "31-local-toolchain.conf"
BIN = Path("/usr/local/bin")
STORE = Path("/usr/local/lib/roadmapper-toolchain")
BROWSER = Path("/usr/local/lib/roadmapper-isolated/v1/browser")
POLICY = Path("/etc/apparmor.d/roadmapper-codex-bwrap")
SECURITY = Path("/sys/kernel/security/apparmor")
GLOBALS = (Path("/proc/sys/kernel/apparmor_restrict_unprivileged_userns"),
           Path("/proc/sys/kernel/unprivileged_userns_clone"))
SAFE_PATH = re.compile(r"/[A-Za-z0-9._+/-]+")
SOURCE_URL = r"https://[A-Za-z0-9][A-Za-z0-9.-]*(?::[0-9]{1,5})?(?:/[A-Za-z0-9./_+@%~:-]{0,400})?"
RUNTIME_PREFIXES = tuple(map(Path, ("/usr/bin", "/usr/lib", "/usr/local/bin", "/usr/local/lib")))
VERSION = r"[0-9]+\.[0-9]+\.[0-9]+"
SHA = r"[0-9a-f]{64}"
TRIPLE = "x86_64-unknown-linux-musl"
ROUTES = {"node": "bin/node", "npm": "lib/node_modules/npm/bin/npm-cli.js", "codex": "bin/codex"}
PROFILE_HEADER = re.compile(rb"# roadmapper-codex-bwrap (roadmapper_bwrap_[a-f0-9]{24}) (/[A-Za-z0-9._+/-]+)\n")


def fields(data, required, optional=()):
    require(isinstance(data, dict) and set(required) <= data.keys() <= set(required) | set(optional),
            "Ungültige Felder im Toolchain-Lock.")
    return data


def matches(pattern, value):
    return isinstance(value, str) and re.fullmatch(pattern, value)


def read_lock(path, host):
    data = fields(json.loads(read_regular(path, 16384, host.owner)),
                  ("format", "ubuntu", "tools"), ("artifacts", "browser", "apparmor"))
    require(type(data["format"]) is int and data["format"] == 1 and
            data["ubuntu"] == host.ubuntu_version(), "Toolchain-Lock gilt für eine andere Ubuntu-Version.")
    tools = fields(data["tools"], ROUTES)
    for name, pattern in {"node": r"24\.[0-9]+\.[0-9]+", "npm": r"11\.[0-9]+\.[0-9]+",
                          "codex": VERSION}.items():
        require(matches(pattern, tools[name]), f"Ungültige freigegebene Version für {name}.")
    if "browser" in data:
        browser = fields(data["browser"], ("playwright", "chromium", "playwright_source", "chromium_source"))
        require(matches(VERSION, browser["playwright"]) and
                matches(r"(?:Chromium|Google Chrome(?: for Testing)?) [0-9]+\.[0-9]+\.[0-9]+\.[0-9]+", browser["chromium"]) and
                matches(SOURCE_URL, browser["playwright_source"]) and matches(SOURCE_URL, browser["chromium_source"]),
                "Chromium und Playwright benötigen exakte Versionen und ihre jeweilige HTTPS-Herkunft.")
    artifacts = fields(data.get("artifacts", {}), (), ("node", "codex", "browser"))
    require("browser" not in artifacts or "browser" in data, "Browser-Artefakt ohne Profilauswahl.")
    for artifact in artifacts.values():
        fields(artifact, ("path", "sha256", "source"))
        require(matches(SAFE_PATH, artifact["path"]) and matches(SHA, artifact["sha256"]) and
                matches(SOURCE_URL, artifact["source"]),
                "Artefakt benötigt einen lokalen absoluten Pfad, SHA-256 und HTTPS-Herkunft.")
    if "apparmor" in data:
        policy = fields(data["apparmor"], ("path", "sha256", "package_version"))
        require(matches(SAFE_PATH, policy["path"]) and matches(SHA, policy["sha256"]) and
                matches(r"[0-9][A-Za-z0-9.:+~\-]{0,100}", policy["package_version"]),
                "AppArmor-Regelquelle, SHA-256 oder Distributionsversion ungültig.")
    return data


def require_sandbox_path(path, resolved):
    require(any(resolved.is_relative_to(prefix) for prefix in RUNTIME_PREFIXES),
            f"Pfadkonflikt mit Codex :minimal: {path} → {resolved}. Werkzeug und Ressourcen unter /usr installieren.")


class ToolchainHost(Host):
    def ubuntu_version(self):
        import platform
        return platform.freedesktop_os_release()["VERSION_ID"]

    def trusted(self, path, *, directory=False, executable=False):
        require(path.is_absolute(), f"Toolchain-Pfad muss absolut sein: {path}")
        pending = deque(path.parts[1:])
        resolved = Path("/")
        links = 0
        while pending:
            component = pending.popleft()
            if component == "..":
                resolved = resolved.parent
                continue
            entry = resolved / component
            # Ubuntu's merged /bin is an alias for /usr/bin on the service PATH.
            if entry != Path("/bin") and not any(
                entry.is_relative_to(prefix) or entry in prefix.parents for prefix in RUNTIME_PREFIXES
            ):
                require_sandbox_path(path, entry.joinpath(*pending))
            try:
                info = entry.lstat()
            except OSError as error:
                raise DeploymentError(f"Toolchain-Pfad nicht auflösbar: {path} (bei {entry}, errno {error.errno}).") from None
            if stat.S_ISLNK(info.st_mode):
                require(info.st_uid == self.root_uid, f"Fremder Symlink: {entry}")
                links += 1
                require(links <= 40, f"Zyklischer oder zu langer Toolchain-Symlink: {path}")
                target = entry.readlink()
                if target.is_absolute():
                    resolved = Path("/")
                pending.extendleft(reversed(target.parts[1:] if target.is_absolute() else target.parts))
            else:
                require(self.owner(info) and (not pending or stat.S_ISDIR(info.st_mode)),
                        f"Unsicherer Toolchain-Pfad: {entry}")
                resolved = entry
        require_sandbox_path(path, resolved)
        info = resolved.lstat()
        require(self.owner(info) and not info.st_mode & 0o7000 and
                (stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode))
                and (not executable or info.st_mode & 0o111),
                f"Unsichere Toolchain-Datei: {resolved}")
        return resolved

    def resource_tree(self, root):
        for directory, subdirs, files in os.walk(root, followlinks=False):
            for leaf in subdirs + files:
                path = Path(directory) / leaf
                resolved = self.trusted(path, directory=leaf in subdirs)
                require(resolved.is_relative_to(root) and (leaf not in subdirs or not path.is_symlink()),
                        f"Ressource liegt außerhalb der Toolchain oder ist verlinkt: {path}")

    def command_result(self, args, timeout):
        return subprocess.run(args, stdin=subprocess.DEVNULL, capture_output=True, text=True, errors="replace",
                              timeout=timeout, env={"PATH": "/usr/sbin:/usr/bin:/bin", "LANG": "C.UTF-8"})

    service_workspaces = None
    service_label = "external"

    def authorize_change(self, maintenance):
        require(maintenance, "Toolchain-Änderung erfordert ein bestätigtes Wartungsfenster.")
        require(self.property("ActiveState") in {"inactive", "failed"},
                f"{UNIT} vor Toolchain-Änderungen kontrolliert anhalten und offene Arbeit abschließen.")
        local_dropin = self.units / (LOCAL_UNIT + ".d") / LOCAL_TOOLCHAIN_DROPIN
        if present(local_dropin):
            require(self.property("ActiveState", LOCAL_UNIT) == "inactive",
                    f"{LOCAL_UNIT} verwendet die hostweite Toolchain und muss separat angehalten werden.")

    def service_conditions(self):
        workspaces = self.service_workspaces
        user, group = self.account()
        require(user and group and user.pw_name == ACCOUNT and user.pw_uid != 0 and user.pw_gid == group.gr_gid,
                "Abweichendes systemd-Dienstkonto: User/Group.")
        self.verify_unit(user)
        require(workspaces and len(set(workspaces)) == len(workspaces)
                and all(SAFE_PATH.fullmatch(str(path)) for path in workspaces),
                "Fehlende oder inkonsistente systemd-Eigenschaft: ReadWritePaths.")
        require(read_regular(self.dropin, 65536, self.owner) == self.unit_content(workspaces),
                "Abweichendes Workspace-Drop-in: ReadWritePaths.")
        expected = dict(SETTINGS, User=ACCOUNT, Group=ACCOUNT, DynamicUser="no", StateDirectory="roadmapper-agent",
                        StateDirectoryMode="0700", PrivateUsers="no", PrivateNetwork="no",
                        PrivateMounts="no", ReadOnlyPaths="", InaccessiblePaths="", ExecPaths="", NoExecPaths="",
                        BindPaths="", BindReadOnlyPaths="", TemporaryFileSystem="", AppArmorProfile="",
                        RootDirectory="", RootImage="")
        paths = " ".join(map(str, workspaces))
        expected["ReadWritePaths"] = paths
        for field, value in expected.items():
            effective = self.property(field)
            if field in {"ReadWritePaths", "RestrictAddressFamilies"}:
                matches = sorted(effective.split()) == sorted(value.split())
            else:
                matches = effective == value
            require(matches, f"Abweichende effektive systemd-Eigenschaft: {field}.")
        return {"User": ACCOUNT, "Group": ACCOUNT, "DynamicUser": "no", "ReadWritePaths": paths}, (user.pw_uid, user.pw_gid)

    def prove(self, config):
        config = dict(config, review_agent=str(self.review_agent))
        unit = "roadmapper-toolchain-probe-" + uuid.uuid4().hex + ".service"
        settings = dict(SETTINGS, DynamicUser="yes", RuntimeMaxSec="155s", TimeoutStopSec="5s",
                        SetCredential="synthetic:roadmapper-probe", WorkingDirectory="/tmp")
        installed = self.service_workspaces is not None
        if installed:
            binding = self.service_conditions()
            service, identity = binding
            settings.update(service)
            config.update(uid=identity[0], gid=identity[1], workspaces=list(map(str, self.service_workspaces)))
        args = ["systemd-run", "--quiet", "--collect", "--wait", "--pipe", "--unit=" + unit,
                *[f"--property={key}={value}" for key, value in settings.items()],
                "/usr/bin/python3", "-I", "-B", "-c",
                Path(__file__).with_name("toolchain_probe.py").read_text(), json.dumps(config)]
        try:
            result = self.command_result(args, 170)
        finally:
            # Stop the cgroup even if systemd-run is interrupted or times out.
            self.command_result(["systemctl", "stop", unit], 15)
        if installed:
            require(self.service_conditions() == binding, "Die effektiven Dienstbedingungen haben sich während der Vorprüfung geändert.")
        if result.returncode == 0 and result.stdout.strip() == "roadmapper-service-toolchain-ok":
            return ""
        blocked = re.search(r"^roadmapper-probe-blocked:([a-z0-9_:-]+)$", result.stderr, re.M)
        return blocked[1] if blocked else "transient-systemd-service"

    def globals(self):
        return tuple(path.read_text().strip() if path.exists() else "unavailable" for path in GLOBALS)

    def check_lock_parent(self):
        parent = self.lock_path.parent
        self.trusted_parents(parent)
        info = parent.lstat()
        require(parent.resolve() == parent and stat.S_ISDIR(info.st_mode) and info.st_uid == self.root_uid
                and (self.owner(info) or info.st_mode & stat.S_ISVTX),
                f"Unsicheres Sperrverzeichnis: {parent}")

    def apparmor_package(self):
        installed = self.command_result(["dpkg-query", "-W", "-f=${Version}", "apparmor"], 8)
        return installed.stdout.strip() if not installed.returncode else "unavailable"

    def parser(self, op, path):
        result = self.command_result(["apparmor_parser", "--skip-cache", *op, str(path)], 15)
        require(not result.returncode, f"AppArmor-Vorgang {' '.join(op)} fehlgeschlagen (Exit {result.returncode}).")


def archive_digest(stream):
    stream.seek(0)
    digest = hashlib.file_digest(stream, "sha256").hexdigest()
    stream.seek(0)
    return digest


def unpack(host, spec, destination):
    path = Path(spec["path"])
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
        info = os.fstat(stream.fileno())
        require(host.owner(info) and stat.S_ISREG(info.st_mode) and info.st_size <= 1024**3,
                f"Unsicheres Toolchain-Archiv: {path}")
        require(archive_digest(stream) == spec["sha256"], f"Toolchain-Archiv-SHA-256 stimmt nicht: {path}")
        seen = set()
        size = 0
        with tarfile.open(fileobj=stream, mode="r|*") as archive:
            for entry in archive:
                relative = PurePosixPath(entry.name)
                size += entry.size
                require(len(seen) < 75000 and size <= 3 * 1024**3 and entry.size >= 0 and
                        relative.parts and not relative.is_absolute() and ".." not in relative.parts and
                        relative not in seen and (entry.isdir() or entry.isfile()) and
                        not entry.mode & 0o7000 and matches(r"[A-Za-z0-9._+@/-]+", entry.name) and
                        relative.parts[0] != ".roadmapper-artifact",
                        f"Unzulässiger Archiveintrag: {path}")
                seen.add(relative)
                if destination is None:
                    continue
                target = destination.joinpath(*relative.parts)
                if entry.isdir():
                    target.mkdir(parents=True, exist_ok=True)
                else:
                    target.parent.mkdir(parents=True, exist_ok=True)
                    with archive.extractfile(entry) as source, target.open("xb") as output:
                        shutil.copyfileobj(source, output)
                    target.chmod(0o755 if entry.mode & 0o111 else 0o644)
        require(seen and archive_digest(stream) == spec["sha256"], f"Archiv leer oder während der Prüfung verändert: {path}")


def runtime_contract_path():
    return STORE / "runtime-v1.json"


def runtime_contract(host, paths, bwrap):
    data = {"format": 1, "bwrap": str(bwrap)}
    for name in ("node", "npm"):
        path = paths[name]
        data[name] = {"path": str(path), "target": str(host.trusted(path, executable=True))}
    return (json.dumps(data, sort_keys=True) + "\n").encode()


def restore_contract(path, data):
    if data is None:
        path.unlink(missing_ok=True)
        sync_directory(path.parent)
    else:
        atomic_file(path, data)


def atomic_file(path, data):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as stream:
        temp = Path(stream.name)
        try:
            stream.write(data)
            stream.flush()
            os.fchmod(stream.fileno(), 0o644)
            os.fsync(stream.fileno())
            os.replace(temp, path)
            sync_directory(path.parent)
        finally:
            temp.unlink(missing_ok=True)


def link(path, target):
    if target is None:
        path.unlink(missing_ok=True)
    else:
        temp = path.with_name(".roadmapper-link-" + uuid.uuid4().hex)
        try:
            temp.symlink_to(target)
            os.replace(temp, path)
        finally:
            temp.unlink(missing_ok=True)
    sync_directory(path.parent)


def codex_resources(host, launcher, version):
    # The npm launcher first resolves its native optional dependency, then the
    # package-local fallback. Other installations need the documented layout.
    entry = host.trusted(launcher, executable=True)
    native = entry
    if entry.name == "codex.js" and entry.parent.name == "bin":
        package = entry.parent.parent
        for parent in entry.parents:
            if parent.name == "node_modules":
                continue
            modules = parent / "node_modules"
            platform = modules / "@openai/codex-linux-x64"
            # Check existing lookup directories even when the dependency is
            # absent. An agent-writable directory could shadow a later match.
            for directory in (modules, platform.parent, platform):
                if present(directory):
                    host.trusted(directory, directory=True)
            if present(platform):
                package = host.trusted(platform / "package.json").parent
                break
        native = host.trusted(package / "vendor" / TRIPLE / "bin/codex", executable=True)
    root = native.parent.parent
    meta = host.trusted(root / "codex-package.json")
    metadata = json.loads(read_regular(meta, 8192, host.owner))
    require(native == root / "bin/codex" and metadata == {
        "layoutVersion": 1, "version": version, "target": TRIPLE, "variant": "codex",
        "entrypoint": "bin/codex", "resourcesDir": "codex-resources", "pathDir": "codex-path",
    }, f"Codex-Ressourcenlayout oder Version nicht unterstützt: {native}")
    host.resource_tree(root)
    bwrap = root / "codex-resources/bwrap"
    require(host.trusted(bwrap, executable=True) == bwrap, f"Mitgeliefertes Bubblewrap muss eine reguläre Datei sein: {bwrap}")
    return native, bwrap


def policy_names(path):
    name = "roadmapper_bwrap_" + hashlib.sha256(os.fsencode(path)).hexdigest()[:24]
    return name, name + "_child"


def render_policy(source, bwrap):
    require(matches(SAFE_PATH, str(bwrap)) and ".." not in bwrap.parts,
            "AppArmor-Attachment benötigt einen eindeutigen literalen Pfad.")
    malformed = "Ubuntu-bwrap-Regelstruktur wird nicht unterstützt. Freigegebenes Distributionsprofil prüfen."
    require(re.fullmatch(r"[\x20-\x7e\n\t]+", source), malformed)
    lines = source.splitlines(keepends=True)
    rules = [line.strip() for line in lines if line.strip() and not re.fullmatch(
        r"#(?: (?![ \t]*(?:include|abi)\b)[^\\]*)?", line.strip())]
    variants = {
        "abi <abi/4.0>,": ("attach_disconnected", "allow px /** -> bwrap//&unpriv_bwrap,"),
        "abi <abi/5.0>,": ("attach_disconnected,mediate_deleted", "allow pix /** -> &bwrap//&unpriv_bwrap,"),
    }
    require(bool(rules) and rules[0] in variants, malformed)
    flags, parent_stack = variants[rules[0]]
    parent = f"profile bwrap /usr/bin/bwrap flags=({flags}) {{"
    child_profile = f"profile unpriv_bwrap flags=({flags}) {{"
    child_stack = "allow pix /** -> &unpriv_bwrap,"
    parent_include = "include if exists <local/bwrap-userns-restrict>"
    child_include = "include if exists <local/unpriv_bwrap>"
    common = ["allow file rwlkm /{**,},", "allow network,", "allow unix,", "allow ptrace,",
              "allow signal,", "allow mqueue,", "allow io_uring,", "allow userns,", "allow mount,",
              "allow umount,", "allow pivot_root,", "allow dbus,"]
    # Match the complete rule sequence for each distribution profile. Extra
    # transitions, includes or capabilities must never reach the host parser.
    require(rules == [rules[0], "include <tunables/global>", parent, "allow capability,",
                      *common, parent_stack, parent_include, "}", child_profile, *common,
                      child_stack, "audit deny capability,", child_include, "}"], malformed)
    name, child = policy_names(bwrap)
    replacements = {
        parent: f"profile {name} {bwrap} flags=({flags}) {{",
        child_profile: f"profile {child} flags=({flags}) {{",
        parent_stack: parent_stack.replace("bwrap//&unpriv_bwrap", f"{name}//&{child}"),
        child_stack: f"allow pix /** -> &{child},",
    }
    source = "".join(line.replace(rule, replacements[rule], 1) if rule in replacements else line
                     for line in lines if (rule := line.strip()) not in (parent_include, child_include))
    return f"# roadmapper-codex-bwrap {name} {bwrap}\n".encode() + source.encode()


def installed_policy(host):
    host.trusted_parents(POLICY)
    if not present(POLICY):
        return None, None
    content = read_regular(POLICY, 32768, host.owner)
    header = PROFILE_HEADER.match(content)
    require(header is not None, f"Fremdes AppArmor-Profil belegt {POLICY}.")
    bwrap = Path(os.fsdecode(header[2]))
    require(header[1].decode() == policy_names(bwrap)[0], "Verwaltetes AppArmor-Profil ist inkonsistent.")
    return content, bwrap


def repair(host, spec, bwrap, previous, old_path, prove, rollback=None):
    package_version = host.apparmor_package()
    require(package_version == spec["package_version"],
            f"AppArmor-Paketversion {package_version} weicht vom freigegebenen Lock ab.")
    parser = host.command_result(["apparmor_parser", "--version"], 8)
    require(not parser.returncode and re.search(r"\b[45]\.[0-9]+", parser.stdout),
            "Unterstützten Ubuntu AppArmor-Parser (4.x/5.x) installieren.")
    source = read_regular(Path(spec["path"]), 32768, host.owner)
    require(hashlib.sha256(source).hexdigest() == spec["sha256"], "Ubuntu-AppArmor-Regel-SHA-256 stimmt nicht.")
    profile = render_policy(source.decode("utf-8"), bwrap)
    with tempfile.TemporaryDirectory(prefix="roadmapper-apparmor-") as directory:
        fresh = Path(directory) / "fresh"
        saved = Path(directory) / "saved"
        fresh.write_bytes(profile)
        if previous is not None:
            saved.write_bytes(previous)
        host.parser(("-Q",), fresh)
        old_loaded = old_path is not None and policy_names(old_path)[0] + " (enforce)" in (
            SECURITY / "profiles").read_text().splitlines()
        old_removed = False

        def revert(fresh, saved):
            if old_path != bwrap or not old_loaded:
                loaded = (SECURITY / "profiles").read_text().splitlines()
                if any(line.startswith(policy_names(bwrap)[0] + " ") for line in loaded):
                    host.parser(("-R",), fresh)
            if previous is not None:
                if old_removed or (old_path == bwrap and old_loaded):
                    host.parser(("-r",), saved)
                if not present(POLICY) or POLICY.read_bytes() != previous:
                    atomic_file(POLICY, previous)
            elif present(POLICY):
                POLICY.unlink()

        try:
            host.parser(("-r",), fresh)
            prove()
            if old_loaded and old_path != bwrap:
                old_removed = True
                host.parser(("-R",), saved)
            if profile != previous:
                atomic_file(POLICY, profile)
        except BaseException:
            revert(fresh, saved)
            raise

        if rollback is not None:
            def revert_later():
                with tempfile.TemporaryDirectory(prefix="roadmapper-apparmor-") as directory:
                    fresh = Path(directory) / "fresh"
                    saved = Path(directory) / "saved"
                    fresh.write_bytes(profile)
                    if previous is not None:
                        saved.write_bytes(previous)
                    revert(fresh, saved)

            rollback.callback(revert_later)


def destination(component, artifact):
    return BROWSER if component == "browser" else STORE / (component + "-" + artifact["sha256"])


def prepare_artifact(host, component, artifact, check):
    target = destination(component, artifact)
    if present(target):
        host.trusted(target, directory=True)
        marker = target / ".roadmapper-artifact"
        require(read_regular(marker, 2048, host.owner) == metadata(artifact),
                f"Vorhandenes Toolchain-Artefakt stimmt nicht mit dem Lock überein: {target}")
        host.resource_tree(target)
        return False
    if check:
        unpack(host, artifact, None)
        return False
    for parent in reversed(target.parents):
        parent.mkdir(exist_ok=True, mode=0o755)
        host.directory(parent, host.root_uid)
    with tempfile.TemporaryDirectory(prefix=".staging-", dir=target.parent) as temp:
        staging = Path(temp) / "payload"
        staging.mkdir(mode=0o755)
        unpack(host, artifact, staging)
        atomic_file(staging / ".roadmapper-artifact", metadata(artifact))
        os.rename(staging, target)
        sync_directory(target.parent)
    return True


def metadata(spec):
    return (json.dumps({key: spec[key] for key in ("sha256", "source")}, sort_keys=True) + "\n").encode()


def plan(host, lock):
    paths, replacements, components = {}, {}, set()
    artifacts = lock.get("artifacts", {})
    for name, route in ROUTES.items():
        component = "codex" if name == "codex" else "node"
        slot = BIN / name
        artifact = artifacts.get(component)
        managed = slot.is_symlink() and Path(os.readlink(slot)).is_relative_to(STORE)
        if name == "codex" and not managed:
            entries = (Path(directory) / name for directory in PATH.split(os.pathsep))
            path = next((entry for entry in entries if present(entry)), None)
        else:
            path = shutil.which(name, path=PATH)
        if managed:
            host.directory(BIN, host.root_uid)
            require(slot.lstat().st_uid == host.root_uid and re.fullmatch(
                component + "-" + SHA + "/" + re.escape(route),
                str(Path(os.readlink(slot)).relative_to(STORE))),
                f"Fremder Toolchain-Verweis: {slot}")
        if path and not managed:
            paths[name] = Path(path)
            host.trusted(paths[name], executable=True)
        elif artifact:
            target = destination(component, artifact) / route
            components.add(component)
            if not managed or os.readlink(slot) != str(target) or not path:
                require(managed or not present(slot), f"Vorhandenen Pfad manuell prüfen: {slot}")
                replacements[slot] = target
            paths[name] = slot
        elif managed and path:
            paths[name] = slot
            host.trusted(slot, executable=True)
        else:
            require(False, f"{name} fehlt. Gepinntes {component}-Artefakt angeben oder Werkzeug unter /usr installieren.")
        if name == "npm" and slot not in replacements:
            npm = host.trusted(paths[name], executable=True)
            require(npm.name == "npm-cli.js" and npm.parent.name == "bin",
                    f"npm-Ressourcenlayout nicht unterstützt: {npm}")
            host.resource_tree(npm.parent.parent)
    if "browser" in lock:
        if present(BROWSER):
            host.trusted(BROWSER, directory=True)
            host.resource_tree(BROWSER)
            if present(BROWSER / ".roadmapper-artifact") and "browser" in artifacts:
                components.add("browser")
        else:
            require("browser" in artifacts, f"Browser-Bundle fehlt unter {BROWSER}. Gepinntes Artefakt angeben.")
            components.add("browser")
    return paths, replacements, components


def selection(config, name):
    return {"node": "v", "npm": "", "codex": "codex-cli "}[name] + config["tools"][name]


def execute(host, lock, *, check, maintenance, transaction=None):
    if host.service_workspaces is not None:
        host.service_conditions()
    paths, replacements, components = plan(host, lock)
    artifacts = lock.get("artifacts", {})
    for component in sorted(components):
        prepare_artifact(host, component, artifacts[component], True)
    previous, old_path = installed_policy(host)
    original_globals = host.globals()
    contract_path = runtime_contract_path()
    old_contract = None
    if present(contract_path):
        require(host.trusted(contract_path) == contract_path, "Fremder Toolchain-Laufzeitvertrag.")
        old_contract = read_regular(contract_path, 8192, host.owner)
    planned = bool(replacements or any(not present(destination(c, artifacts[c])) for c in components))

    def authorize():
        host.authorize_change(maintenance)

    if planned:
        if check:
            require(maintenance, "Geplante Toolchain-Änderung erfordert ein bestätigtes Wartungsfenster.")
        else:
            authorize()
    if check:
        for name, path in paths.items():
            resolved = replacements.get(path) or host.trusted(path, executable=True)
            print(f"{name}: {path} → {resolved}")
        if BIN / "codex" not in replacements:
            native, bwrap = codex_resources(host, paths["codex"], lock["tools"]["codex"])
            print(f"Codex native: {native}; bwrap: {bwrap}")
            if not replacements and runtime_contract(host, paths, bwrap) != old_contract:
                require(maintenance, "Geplanter Laufzeitvertrag erfordert ein bestätigtes Wartungsfenster.")
        print("toolchain-plan: artefacts/paths checked; systemd probe pending")
        return False

    with (ExitStack() if transaction is None else nullcontext(transaction)) as rollback:
        changed = False
        for component in sorted(components):
            installed = prepare_artifact(host, component, artifacts[component], False)
            if installed and component == "browser":
                rollback.callback(shutil.rmtree, BROWSER)
            changed |= installed
        for slot, target in replacements.items():
            host.trusted(target, executable=True)
            old = os.readlink(slot) if slot.is_symlink() else None
            rollback.callback(link, slot, old)
            link(slot, target)
            changed = True
        native, bwrap = codex_resources(host, paths["codex"], lock["tools"]["codex"])
        contract = runtime_contract(host, paths, bwrap)
        if contract != old_contract:
            authorize()
            for parent in reversed(contract_path.parents):
                parent.mkdir(exist_ok=True, mode=0o755)
                host.directory(parent, host.root_uid)
            rollback.callback(restore_contract, contract_path, old_contract)
            atomic_file(contract_path, contract)
            changed = True
        config = {"tools": {name: {"path": str(path), "version": selection(lock, name)}
                            for name, path in paths.items()}, "attachment": ""}
        for name, path in paths.items():
            print(f"{name} {lock['tools'][name]}: {path} → {host.trusted(path, executable=True)}")
        with bwrap.open("rb") as stream:
            print(f"Codex native: {native}; bwrap: {bwrap} (SHA-256 {archive_digest(stream)})")
        print(f"AppArmor-Paket {host.apparmor_package()}; "
              f"apparmor_restrict_unprivileged_userns={original_globals[0]}; "
              f"unprivileged_userns_clone={original_globals[1]}")
        if "browser" in lock:
            host.trusted(BROWSER / "chromium", executable=True)
            host.trusted(BROWSER / "playwright-core/package.json")
            config["browser"] = dict(lock["browser"], root=str(BROWSER))
            print(f"Browser: {lock['browser']['chromium']}; Playwright {lock['browser']['playwright']}; {BROWSER}")
            print(f"Chromium: {lock['browser']['chromium_source']}; Playwright: {lock['browser']['playwright_source']}")
        for component in sorted(components):
            print(f"Herkunft {component}: {artifacts[component]['source']} (SHA-256 {artifacts[component]['sha256']})")

        def prove():
            result = host.prove(config)
            require(not result, f"Gewähltes Toolchain-Profil blockiert ({result}). "
                    "Versionen, Ressourcen, Namespaces und systemd-Dienstbedingungen prüfen.")
            require(host.globals() == original_globals, "Globale Userns-Schutzwerte haben sich während der Probe geändert.")

        repair_needed = old_path is not None and old_path != bwrap
        if old_path == bwrap:
            config["attachment"] = "//&".join(policy_names(bwrap))
        result = host.prove(config) if not repair_needed else "bwrap-path-changed"
        if result in ("codex-write:userns-denied", "codex-read:userns-denied", "bwrap-path-changed",
                      "codex-write:attachment", "codex-read:attachment", "restricted-review:userns-denied",
                      "restricted-review:attachment"):
            require(original_globals[1] != "0",
                    "Codex-Sandbox blockiert. Der Host untersagt unprivilegierte User-Namespaces global.")
            require(original_globals[0] == "1" and (SECURITY / "profiles").is_file() and "apparmor" in lock,
                    f"Sandbox blockiert ({result}). Ubuntu-AppArmor-Regel mit Versionsbindung zur Reparatur angeben.")
            authorize()
            config["attachment"] = "//&".join(policy_names(bwrap))
            repair(host, lock["apparmor"], bwrap, previous, old_path, prove, transaction)
            changed = True
        else:
            require(not result, f"Gewähltes Toolchain-Profil blockiert ({result}). "
                    "Gepinnte Versionen, Bibliotheken und tatsächliche Dienstbedingungen prüfen.")
            require(host.globals() == original_globals, "Globale Userns-Schutzwerte haben sich während der Probe geändert.")
        if transaction is None:
            rollback.pop_all()
    print(f"restricted-review-preflight: model-free Agent runner, node {selection(lock, 'node')}, npm {selection(lock, 'npm')}")
    if host.service_workspaces is not None:
        print(f"toolchain-service-conditions: installed {host.service_label} Agent identity, sandbox settings and workspace grants verified")
    else:
        print("toolchain-preflight: transient systemd CODE/REVIEW sandbox probes passed; installed service conditions pending")
    return changed


def stopped(_signum, _frame):
    raise DeploymentError("Toolchain-Vorgang abgebrochen.")


def prepare_from_lock(path, *, check, maintenance, payload, installed_workspaces=None):
    host = ToolchainHost()
    host.service_workspaces = installed_workspaces
    previous = signal.signal(signal.SIGTERM, stopped)
    try:
        lock = read_lock(path, host)
        if check:
            return execute(host, lock, check=True, maintenance=maintenance)
        # /tmp is private to the transient unit. Stage the verified target
        # executable under a root-owned /run directory shared with that unit.
        with tempfile.TemporaryDirectory(prefix="roadmapper-toolchain-probe-", dir="/run") as directory:
            Path(directory).chmod(0o755)
            host.review_agent = Path(directory) / "roadmapper-agent"
            write_new(host.review_agent, payload, 0o755)
            return execute(host, lock, check=False, maintenance=maintenance)
    finally:
        signal.signal(signal.SIGTERM, previous)


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--lock", required=True, type=Path)
    parser.add_argument("--agent-archive", required=True, type=Path)
    parser.add_argument("--agent-version", required=True)
    parser.add_argument("--agent-sha256", required=True)
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--maintenance-confirmed", action="store_true")
    args = parser.parse_args()
    host = ToolchainHost()
    previous = signal.signal(signal.SIGTERM, stopped)
    try:
        os.umask(0o022)
        host.platform_check()
        host.check_lock_parent()
        with host.lock(args.check):
            payload = release_payload(args.agent_archive, args.agent_version, args.agent_sha256)
            workspaces = None
            if any(present(path) for path in (host.unit, host.config, host.prefix)):
                require(present(host.config) and present(host.unit) and not present(host.pending),
                        "Vollständig installierter externer Agent erforderlich. Für eine Controller-Unit local-agent-toolchain.py verwenden.")
                require(host.active_release() == args.agent_version, "Wartung nur für die installierte Agent-Version möglich.")
                host.verify_binary(args.agent_version, payload)
                config = json.loads(read_regular(host.config, 4096, host.owner))
                root = Path(config["workspace_root"])
                require(root in (host.fresh_workspaces, host.legacy_workspaces), "Fremdes Workspace-Layout.")
                workspaces = host.workspace_grants(root)
            changed = prepare_from_lock(args.lock, check=args.check, maintenance=args.maintenance_confirmed,
                                        payload=payload, installed_workspaces=workspaces)
        print("changed" if changed else "unchanged")
    except DeploymentError as error:
        print(f"Toolchain: {error}", file=sys.stderr)
        return 1
    except (OSError, ValueError, tarfile.TarError, subprocess.SubprocessError) as error:
        print(f"Toolchain: Hostzugriff, Archiv oder Prozess fehlgeschlagen ({type(error).__name__}).", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print("Toolchain: Vorgang abgebrochen.", file=sys.stderr)
        return 130
    finally:
        signal.signal(signal.SIGTERM, previous)
    return 0


if __name__ == "__main__":
    sys.exit(main())
