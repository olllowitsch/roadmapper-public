#!/usr/bin/python3 -I
"""Prepare the pinned toolchain for an installed Roadmapper controller agent."""
import argparse
from contextlib import ExitStack
import fcntl
import grp
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import signal
import stat
import subprocess
import sys
import tarfile

ANSIBLE = Path(__file__).resolve().parent
INSTALL = ANSIBLE / "roles/roadmapper_install"
sys.path[:0] = [str(INSTALL / "files"), str(ANSIBLE / "roles/roadmapper_external_agent/files")]
import host as controller
from database import Database
from release_version import PUBLIC_VERSION
from update import Update, controlled, digest, history, migrations, release_info
from deploy import DeploymentError, present, read_regular, require, sync_directory
from toolchain import LOCAL_TOOLCHAIN_DROPIN, ToolchainHost, execute, read_lock, stopped
from toolchain_probe import SETTINGS

MODES = {"standard": controller.DEFAULT_AGENT, "isolated": controller.ISOLATED_AGENT}
DROPIN = b"[Service]\nRestrictAddressFamilies=AF_NETLINK\n"


def payload_agent_sha256(payload, expected):
    require(payload.is_absolute() and re.fullmatch(r"[a-f0-9]{64}", expected), "Expected absolute payload path and SHA-256.")
    controlled(payload, stat.S_ISREG)
    with payload.open("rb") as stream:
        require(hashlib.file_digest(stream, "sha256").hexdigest() == expected, "Installed payload SHA-256 mismatch.")
        stream.seek(0)
        with tarfile.open(fileobj=stream, mode="r:gz") as archive:
            members = [entry for entry in archive if Path(entry.name) == Path("bin/roadmapper-agent")]
            require(len(members) == 1 and members[0].isfile(), "Missing or ambiguous Agent in the installed payload.")
            return hashlib.file_digest(archive.extractfile(members[0]), "sha256").hexdigest()


class LocalAgent(ToolchainHost):
    service_label = "local controller"

    def __init__(self, mode):
        self.name = MODES[mode]
        self.service = self.name + ".service"
        self.unit = controller.UNITS / self.service
        self.dropin = self.unit.parent / (self.service + ".d") / LOCAL_TOOLCHAIN_DROPIN
        self.state = controller.agent_state({"agent_account": self.name})
        self.spool = self.state / "spool"
        self.workspace = self.state / "workspaces/local"
        self.service_workspaces = [self.workspace, self.spool]
        self.config = controller.CONFIG / "agent.json"
        self.current = controller.PREFIX / "current"
        self.review_agent = self.current / "bin/roadmapper-agent"
        self.verifier = Update(None, None)
        self.verifier.allow_external_agents = True
        self.stop_requested = False
        self.restarting = False

    def property(self, field, unit=None):
        return super().property(field, unit or self.service)

    def verify_installation(self, checksum, binary_hash):
        for path in (controller.CONFIG, controller.PREFIX, controller.STATE, self.state):
            self.directory(path, self.root_uid)
            self.trusted_parents(path)
        require(not any(present(path) for path in (controller.CONFIG / "update-pending.json",
                    controller.STATE / "restore-pending.json")), "Complete controller update or restore recovery first.")
        marker = controller.CONFIG / "install.json"
        raw = read_regular(marker, 16384, self.private)
        settings = json.loads(raw)
        require(raw == controller.identity(settings) and controller.agent_account(settings) == self.name,
                "Installation reservation does not match the selected local Agent mode.")
        require(settings["payload_sha256"] == checksum and self.current.is_symlink()
                and os.readlink(self.current) == checksum and self.current.lstat().st_uid == self.root_uid,
                "Active release differs from the selected installed payload.")
        source = self.current.parent / checksum
        self.directory(source, self.root_uid)
        self.directory(source / "bin", self.root_uid)
        self.binary = controlled(source / "bin/roadmapper-agent", stat.S_ISREG)
        require(self.binary.stat().st_mode & 0o111 and not self.binary.stat().st_mode & 0o7000
                and digest(self.binary) == binary_hash, "Installed Agent binary differs from the selected payload.")
        self.version, self.build = release_info(source)
        require(self.version == PUBLIC_VERSION, "Expected installed public Roadmapper 3.0.0.")
        if self.name == controller.DEFAULT_AGENT:
            require(not any(present(path) for path in (Path("/etc/roadmapper-agent"), Path("/opt/roadmapper-agent"))),
                    "Mixed controller/external Agent paths.")
        self.user, group = pwd.getpwnam(self.name), grp.getgrnam(self.name)
        require(self.user.pw_uid != 0 and self.user.pw_gid == group.gr_gid,
                "Incorrect local Agent account.")
        for path in (self.spool, self.workspace.parent, self.workspace):
            self.directory(path, self.user.pw_uid, 0o700)
            require(path.stat().st_gid == group.gr_gid, "Incorrect local Agent directory group.")
        db = Database(settings)
        read_regular(controller.CONFIG / "database-id", 256, self.private)
        db.preflight(require_reservation=True)
        require(db.migration_history() == history(migrations(source)), "Installed schema history differs from the release.")
        read_regular(controller.CONFIG / "agent-id", 64, self.private)
        self.agent_id = db.agent_id()
        config = json.loads(read_regular(self.config, 4096,
                            lambda info: info.st_uid == self.root_uid and info.st_gid == group.gr_gid
                            and stat.S_IMODE(info.st_mode) == 0o640))
        require(config == controller.local_agent_files(settings, self.agent_id), "Unexpected local Agent config or workspace/spool path.")
        self.spool_identity(config, self.user.pw_uid)
        codex_home = self.spool / "codex"
        if present(codex_home):
            self.directory(codex_home, self.user.pw_uid, 0o700)
        self.verifier.db = db
        self.verifier.spool = self.spool
        self.verifier.candidate = source
        self.verifier.account = self.name
        print(f"Installed controller: {self.version} · {self.build}; payload {checksum}; Agent binary {binary_hash}")
        print(f"Agent: {self.service}; {self.agent_id}; workspace {self.workspace}; Codex home {codex_home}")

    def dropin_state(self):
        if not present(self.dropin.parent):
            return False
        self.directory(self.dropin.parent, self.root_uid)
        entries = set(self.dropin.parent.iterdir())
        require(entries <= {self.dropin}, "Unexpected local Agent drop-in.")
        if entries:
            require(read_regular(self.dropin, 256, self.owner) == DROPIN, "Unexpected local toolchain drop-in contents.")
        return bool(entries)

    def service_conditions(self):
        self.trusted_parents(self.unit)
        template = (INSTALL / "templates/roadmapper-agent.service.j2").read_text()
        for key, value in (("rm_agent_account", self.name), ("rm_config", controller.CONFIG),
                           ("rm_release", self.current), ("rm_agent", self.state)):
            template = template.replace("{{ " + key + " }}", str(value))
        require(read_regular(self.unit, 8192, self.owner) == template.encode(),
                "The local Agent fragment differs from the controller installer unit.")
        configured = self.dropin_state()
        require(self.property("DropInPaths").split() == ([str(self.dropin)] if configured else []),
                "Unexpected effective systemd drop-in.")
        require(self.property("Names").split() == [self.service] and self.property("UnitFileState") == "enabled",
                "Unexpected local Agent alias or enablement state.")
        self.verifier.unit(self.service, self.name, [str(self.review_agent), "-config", str(self.config)])
        require(not any(self.property(field) for field in
                        ("RequiredBy", "BoundBy", "ConsistsOf", "UpheldBy", "PropagatesStopTo")),
                "Stopping the local Agent would affect another unit.")
        expected = dict(SETTINGS, User=self.name, Group=self.name, DynamicUser="no", StateDirectory="",
                        PrivateUsers="no", PrivateNetwork="no", PrivateMounts="no", ReadOnlyPaths="",
                        InaccessiblePaths="", ExecPaths="", NoExecPaths="", BindPaths="", BindReadOnlyPaths="",
                        TemporaryFileSystem="", AppArmorProfile="", RootDirectory="", RootImage="",
                        ReadWritePaths=str(self.state))
        if not configured:
            expected["RestrictAddressFamilies"] = SETTINGS["RestrictAddressFamilies"].removesuffix(" AF_NETLINK")
        for field, value in expected.items():
            actual = self.property(field)
            equal = sorted(actual.split()) == sorted(value.split()) if field == "RestrictAddressFamilies" else actual == value
            require(equal, f"Unexpected effective local Agent property: {field}.")
        return {"User": self.name, "Group": self.name, "DynamicUser": "no", "ReadWritePaths": str(self.state),
                "RestrictAddressFamilies": expected["RestrictAddressFamilies"]}, (self.user.pw_uid, self.user.pw_gid)

    def prove(self, config):
        return super().prove(dict(config, local_workspace=str(self.workspace), local_spool=str(self.spool)))

    def idle_state(self):
        try:
            self.verifier.idle()
        except ValueError as error:
            raise DeploymentError(str(error)) from None
        return self.idle(self.user, self.binary, check_spool=False)

    def fresh_pull(self):
        before = self.property("InvocationID")
        if self.dropin_state():
            started, = self.verifier.effective(self.service, "Service", "ExecMainStartTimestamp")
            require(type(started) is int and started * 1000 >= self.dropin.stat().st_mtime_ns,
                    "Local Agent invocation predates the toolchain drop-in. Verify and restart in the maintenance window.")
        self.heartbeat(self.user, self.binary, self.agent_id, self.version)
        require(self.property("InvocationID") == before and self.verifier.db.heartbeat(),
                "The authenticated pull is not bound to the active local Agent.")
        return before

    def authorize_change(self, maintenance):
        require(maintenance, "Confirm the maintenance window and suspend Agent job submissions before applying.")
        # Runtime paths are host-wide. Avoid changing them underneath a peer Agent.
        if self.name == controller.ISOLATED_AGENT:
            peer = controller.DEFAULT_AGENT + ".service"
            require(self.property("ActiveState", peer) == "inactive",
                    "A peer Agent uses the host-wide toolchain. Quiesce it separately before applying changes.")
        self.service_conditions()
        if not self.stop_requested:
            require(self.idle_state() == "active", "Expected an active, idle local Agent before maintenance.")
            self.stop_requested = True
            self.ctl("stop", self.service)
        require(self.idle_state() == "inactive", "The local Agent did not stop safely.")

    def add_dropin(self, rollback):
        created = not present(self.dropin.parent)
        if created:
            self.dropin.parent.mkdir(mode=0o755)
            rollback.callback(self.dropin.parent.rmdir)
        self.directory(self.dropin.parent, self.root_uid)
        require(not self.dropin_state(), "Local toolchain drop-in appeared during maintenance.")
        rollback.callback(self.restore_dropin)
        controller.atomic(self.dropin, DROPIN, 0o644, exclusive=True)
        sync_directory(self.dropin.parent)
        self.ctl("daemon-reload")

    def restore_dropin(self):
        if not present(self.dropin):
            return
        require(read_regular(self.dropin, 256, self.owner) == DROPIN, "Local Agent drop-in changed during maintenance.")
        self.dropin.unlink()
        sync_directory(self.dropin.parent)
        self.ctl("daemon-reload")

    def run(self, lock, *, check, maintenance):
        self.service_conditions()
        require(self.idle_state() == "active", "Start the verified local Agent before maintenance.")
        configure = not self.dropin_state()
        if configure or not check:
            require(maintenance, "Confirm the local Agent maintenance window.")
        execute(self, lock, check=True, maintenance=maintenance)
        if check:
            print("Local plan checked. Model-free service probe and new authenticated pull pending.")
            return False
        original_invocation = self.fresh_pull()
        rollback = ExitStack()
        try:
            if configure:
                self.authorize_change(maintenance)
                self.add_dropin(rollback)
            changed = execute(self, lock, check=False, maintenance=maintenance, transaction=rollback)
            self.service_conditions()
            if self.stop_requested:
                require(self.idle_state() == "inactive", "Local Agent restarted during maintenance.")
                self.restarting = True
                self.ctl("start", self.service)
            invocation = self.fresh_pull()
            require((invocation != original_invocation) == self.stop_requested, "Unexpected local Agent invocation change.")
        except BaseException:
            try:
                if self.restarting:
                    self.ctl("stop", self.service)
                rollback.close()
                if self.stop_requested:
                    self.service_conditions()
                    self.ctl("start", self.service)
                    self.fresh_pull()
                    print("Previous local Agent conditions restored and authenticated pull confirmed.", file=sys.stderr)
            except (OSError, ValueError, DeploymentError, subprocess.SubprocessError) as error:
                raise DeploymentError(f"Recovery incomplete for {self.service} ({type(error).__name__}). "
                                      "Keep submissions paused and inspect the documented recovery steps.") from None
            raise
        rollback.pop_all()
        print(f"Authenticated pull: {self.service}; invocation {invocation}; Agent {self.version}")
        return configure or changed


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--mode", choices=MODES, required=True)
    parser.add_argument("--lock", required=True, type=Path)
    parser.add_argument("--installed-payload", required=True, type=Path)
    parser.add_argument("--installed-payload-sha256", required=True)
    parser.add_argument("--maintenance-confirmed", action="store_true")
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    previous = signal.signal(signal.SIGTERM, stopped)
    try:
        os.umask(0o022)
        agent = LocalAgent(args.mode)
        agent.platform_check()
        agent.check_lock_parent()
        require(agent.ubuntu_version() == "26.04", "The public controller package requires Ubuntu 26.04.")
        # Controller install, update and recovery use the same directory lock.
        directory = os.open("/run/lock", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            fcntl.flock(directory, fcntl.LOCK_EX | fcntl.LOCK_NB)
            with agent.lock(args.check):
                binary_hash = payload_agent_sha256(args.installed_payload, args.installed_payload_sha256)
                agent.verify_installation(args.installed_payload_sha256, binary_hash)
                require(args.lock.is_absolute(), "Expected absolute toolchain lock path.")
                agent.trusted_parents(args.lock)
                lock = read_lock(args.lock, agent)
                changed = agent.run(lock, check=args.check, maintenance=args.maintenance_confirmed)
        finally:
            os.close(directory)
        print("changed" if changed else "unchanged")
        return 0
    except BlockingIOError:
        print("Local Agent toolchain: another installation or maintenance operation holds the lock.", file=sys.stderr)
    except DeploymentError as error:
        print(f"Local Agent toolchain: {error}", file=sys.stderr)
    except (OSError, KeyError, ValueError, tarfile.TarError, subprocess.SubprocessError) as error:
        print(f"Local Agent toolchain: preflight or host operation failed ({type(error).__name__}).", file=sys.stderr)
    except KeyboardInterrupt:
        return 130
    finally:
        signal.signal(signal.SIGTERM, previous)
    return 1


if __name__ == "__main__":
    sys.exit(main())
