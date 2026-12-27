"""Private archive and process helpers for the regular Roadmapper installation."""
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import stat
import subprocess
import sys
import tarfile

WEB = Path("/opt/roadmapper")
AGENT = Path("/opt/roadmapper-agent")
STATE = Path("/var/lib/roadmapper")
SPOOL = Path("/var/lib/roadmapper-agent")
WORKSPACES = Path("/srv/roadmapper-workspaces")
CONFIG = Path("/etc/roadmapper")
AGENT_CONFIG = Path("/etc/roadmapper-agent")
UNITS = Path("/etc/systemd/system")
SERVICES = ("roadmapper.service", "roadmapper-proxy.service", "roadmapper-agent.service")
ROOTS = (WEB, AGENT, STATE, SPOOL, WORKSPACES, CONFIG, AGENT_CONFIG,
         *(UNITS / name for name in SERVICES), UNITS / "roadmapper-agent.service.d")
EXCLUDE = (SPOOL / "codex", SPOOL / "claude", SPOOL / "ollama", STATE / "backup-status.json", STATE / ".backup-in-progress")
FORMAT = 1
UUID = re.compile(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}")
RELEASES = {
    "1.0.0-m90.10.r1.fix2", "1.0.0-m90.20.r1", "1.0.0-m90.30.r1",
    "1.0.0-m90.40.r1", "1.0.0-m90.40.r1.acceptance1", "1.0.0-m90.40.r1.acceptance2",
    "1.0.0-m90.40.r1.acceptance3", "1.0.0-m90.40.r1.acceptance4",
}
ENV = {"PATH": "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", "LC_ALL": "C"}


class Refused(Exception):
    pass


def require(condition, message):
    if not condition:
        raise Refused(message)


def command(*args, stdin=None, stdout=subprocess.PIPE, log=None, env=ENV, check=True):
    # A PostgreSQL, Git or TLS error can contain private values. Keep diagnostics private.
    result = subprocess.run(args, stdin=stdin, stdout=stdout, stderr=log or subprocess.DEVNULL,
                            env=env, check=False)
    if check and result.returncode:
        raise Refused(f"{Path(args[0]).name} failed. Inspect the authorized installation and private diagnostics.")
    return result


def output(*args, **kwargs):
    return command(*args, **kwargs).stdout.decode().rstrip("\n")


def occupied(path):
    return os.path.lexists(path)


def safe_directory(path):
    require(path.is_absolute() and path.resolve(strict=True) == path and path.is_dir(),
            "Use an existing canonical directory.")
    for ancestor in (path, *path.parents):
        st = ancestor.stat()
        require(st.st_uid == 0 and not st.st_mode & 0o022, "Directory ancestors must be root-controlled.")


def private_directory(path):
    safe_directory(path)
    require(path.stat().st_mode & 0o777 == 0o700, "Use a root-private directory with mode 0700.")


def backup_destination(path, roots):
    private_directory(path)
    require(not any(path.is_relative_to(root) or root.is_relative_to(path) for root in roots),
            "Backup destination overlaps the installation.")
    filesystem = output("findmnt", "--first-only", "--noheadings", "--output", "FSTYPE", "--target", path)
    require(filesystem not in ("", "tmpfs", "ramfs"), "Use a durable backup filesystem.")
    device = path.stat().st_dev
    if device == Path("/").stat().st_dev or any(root.stat().st_dev == device for root in roots):
        print("WARNING: Loss of this filesystem can also destroy local backups. "
              "Keep an independent copy.", file=sys.stderr)


def check_backup_alias(path, entries):
    # A bind mount can hide containment from lexical path checks.
    info = path.stat()
    require(not any(entry[:2] == (info.st_dev, info.st_ino) for entry in entries.values()),
            "Backup destination overlaps the installation.")


def regular(path, limit=None):
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1
            and (limit is None or info.st_size <= limit), "Expected a supported regular file.")
    return info


def read_json(path, limit=2 * 1024 * 1024):
    regular(path, limit)
    return json.loads(path.read_bytes())


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def write_json(path, obj):
    with path.open("x", encoding="utf-8") as stream:
        json.dump(obj, stream, sort_keys=True)
        stream.write("\n")


def sync_fs(path):
    command("sync", "-f", path)


def path_in_tree(path, parent, strict=False):
    return (not strict or path != parent) and path.is_relative_to(parent)


def allowed_link(path, target):
    if path == WEB / "current" or path == AGENT / "current":
        return target in {f"releases/{version}" for version in RELEASES}
    if not path_in_tree(path, WORKSPACES, True) or os.path.isabs(target):
        return False
    # Backup payloads can contain project symlinks. Across multiple links, every
    # individual hop must stay inside the extracted workspace tree.
    normalized = Path(os.path.normpath(path.parent / target))
    return path_in_tree(normalized, WORKSPACES)


def scan_tree(users, *, roots=ROOTS, exclude=EXCLUDE, link_allowed=allowed_link,
              root_owned=(WEB, AGENT, UNITS, CONFIG, AGENT_CONFIG), link_boundary=WORKSPACES):
    allowed_ids = {(0, 0)} | {(0, user["gid"]) for user in users.values()} | {
        (user["uid"], user["gid"]) for user in users.values()}
    entries = {}

    def walk(path, device):
        if path in exclude:
            return
        st = path.lstat()
        mode = st.st_mode
        require(st.st_dev == device, "A backup tree crosses a mount boundary.")
        require((st.st_uid, st.st_gid) in allowed_ids and not mode & 0o7000 and
                (not any(path_in_tree(path, base) for base in root_owned)
                 or st.st_uid == 0),
                "A backup tree has an unsupported owner, group or special mode.")
        require(stat.S_ISLNK(mode) or not mode & 0o022, "A backup tree permits other writers.")
        require(not os.listxattr(path, follow_symlinks=False), "A backup tree has unsupported extended attributes or ACLs.")
        target = None
        if stat.S_ISLNK(mode):
            target = os.readlink(path)
            require(link_allowed(path, target), "A backup tree contains an unsupported symbolic link.")
            if path_in_tree(path, link_boundary, True):
                require(path_in_tree(path.resolve(), link_boundary), "A project symbolic link escapes the workspace root.")
        elif not stat.S_ISDIR(mode):
            regular(path)
        # Compare these again after copying to detect writes and replacements.
        entries[path] = (st.st_dev, st.st_ino, st.st_uid, st.st_gid, mode, st.st_size, st.st_mtime_ns,
                         st.st_ctime_ns, target)
        if stat.S_ISDIR(mode):
            for entry in sorted(path.iterdir()):
                walk(entry, device)

    mounts = output("findmnt", "--raw", "--noheadings", "--output", "TARGET").splitlines()
    for root in roots:
        safe_directory(root.parent)
        require(not root.is_symlink() and not any(path_in_tree(Path(m), root, True) for m in mounts),
                "A backup root is a symlink or contains a nested mount.")
        # Individual files can also be bind-mounted over an installation path.
        require(root.is_dir() or str(root) not in mounts, "An installation file is a mount point.")
        walk(root, root.lstat().st_dev)
    return entries


def tree_archive(path, entries):
    with tarfile.open(path, "x", format=tarfile.PAX_FORMAT) as archive:
        for entry in entries:
            archive.add(entry, arcname=str(entry).lstrip("/"), recursive=False)


def member_path(name):
    pure = PurePosixPath(name)
    require(pure.parts and not pure.is_absolute() and ".." not in pure.parts and str(pure) == name and "\x00" not in name,
            "An archive contains a noncanonical path.")
    return Path("/") / pure


def unpack_tree(source, target, users, *, roots=ROOTS, exclude=EXCLUDE, link_allowed=allowed_link,
                link_boundary=WORKSPACES, owner_map=None):
    """Extract only the known trees. Validate all parents before writing any member."""
    with tarfile.open(source, "r:") as archive:
        members = {}
        for member in archive:
            path = member_path(member.name)
            root = next((root for root in roots if path_in_tree(path, root)), None)
            require(root is not None and path not in members and
                    not any(path_in_tree(path, excluded) for excluded in exclude), "Unexpected archive member.")
            require(member.isfile() or member.isdir() or member.issym(), "Unsupported archive entry type.")
            require(not member.issparse(), "Unsupported sparse archive entry.")
            if member.issym():
                require(link_allowed(path, member.linkname), "Unsafe archived symbolic link.")
            else:
                require(member.mode & ~0o755 == 0, "Unsafe archived file mode.")
            require(member.uid in {0, *(user["uid"] for user in users.values())} and
                    member.gid in {0, *(user["gid"] for user in users.values())}, "Unexpected archived owner or group.")
            # A tree root may be a regular unit file, all other archived parents
            # must be explicit directories, never a symbolic link.
            for parent in path.parents:
                if not path_in_tree(parent, root):
                    break
                require(parent in members and members[parent].isdir(), "Archive path traverses a non-directory.")
            members[path] = member
        require(all(root in members for root in roots), "Archive is missing a required filesystem component.")
        for path, member in members.items():
            dest = target / path.relative_to("/")
            if path in roots:
                dest.parent.mkdir(parents=True, exist_ok=True)
            if member.isdir():
                dest.mkdir()
            elif member.issym():
                dest.symlink_to(member.linkname)
            else:
                with archive.extractfile(member) as source_file, dest.open("xb") as dest_file:
                    while chunk := source_file.read(1024 * 1024):
                        dest_file.write(chunk)
            uid, gid = (member.uid, member.gid)
            if owner_map is not None:
                uid, gid = owner_map[0][uid], owner_map[1][gid]
            os.chown(dest, uid, gid, follow_symlinks=False)
            if not member.issym():
                dest.chmod(member.mode)
        for path, member in reversed(list(members.items())):
            dest = target / path.relative_to("/")
            if member.issym() and path_in_tree(path, link_boundary, True):
                require(path_in_tree(dest.resolve(), target / link_boundary.relative_to("/")),
                        "An archived project link escapes the workspace root.")
            os.utime(dest, (member.mtime, member.mtime), follow_symlinks=False)
    return members


def check_installed_tree(staging, members):
    for path, member in members.items():
        expected = staging / path.relative_to("/")
        actual = path.lstat()
        require((actual.st_uid, actual.st_gid) == (member.uid, member.gid) and
                stat.S_IFMT(actual.st_mode) == stat.S_IFMT(expected.lstat().st_mode),
                "Restored file ownership or type differs from the archive.")
        if member.issym():
            require(os.readlink(path) == member.linkname, "Restored symbolic link differs from the archive.")
            continue
        require(stat.S_IMODE(actual.st_mode) == member.mode, "Restored permissions differ from the archive.")
        if member.isfile():
            require(digest(path) == digest(expected), "Restored contents differ from the archive.")
