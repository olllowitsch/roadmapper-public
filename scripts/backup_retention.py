"""Explicit retention of verified external Roadmapper full backups."""
from datetime import datetime, timedelta, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import tarfile
import time

from backup_common import FORMAT, RELEASES, UUID, Refused, require
from backup_restore import PARTS, verified_members

NAME = re.compile(r"roadmapper-\d{4}-\d\d-\d\dT\d{6}Z-" + UUID.pattern + r"\.tar")


def signature(info):
    return (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns,
            info.st_mode, info.st_uid, info.st_nlink)


def mount_id(fd):
    for line in Path(f"/proc/self/fdinfo/{fd}").read_text().splitlines():
        if line.startswith("mnt_id:"):
            return line.split()[1]
    raise Refused("Cannot verify the backup mount identity.")


def validate_v1(manifest, machine, agent):
    require(type(manifest["format"]) is int and manifest["format"] == FORMAT
            and manifest["scope"] == "single-host-complete" and manifest["release"] in RELEASES
            and manifest["machine_id"] == machine and manifest["agent_id"] == agent
            and UUID.fullmatch(manifest["backup_id"])
            and isinstance(manifest["host"], str) and manifest["host"]
            and manifest["os"] in ("24.04", "26.04")
            and type(manifest["pg_major"]) is int and (manifest["os"], manifest["pg_major"]) in (("24.04", 16), ("26.04", 18))
            and isinstance(manifest["pg_version"], str) and manifest["pg_version"]
            and all(isinstance(manifest[key], dict) for key in
                    ("runtime", "system_users", "db", "inventory", "git", "spool"))
            and bool(manifest["db"]) and bool(manifest["inventory"])
            and set(manifest["components"]) == set(PARTS), "Unsupported full backup manifest.")


def inspect(fd, name, machine, agent, *, validate=validate_v1):
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    with os.fdopen(os.open(name, flags, dir_fd=fd), "rb") as stream:
        info = os.fstat(stream.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid() and info.st_nlink == 1
                and stat.S_IMODE(info.st_mode) == 0o600 and info.st_dev == os.fstat(fd).st_dev
                and mount_id(stream.fileno()) == mount_id(fd), "Unsafe external backup file.")
        with tarfile.open(fileobj=stream, mode="r:") as archive:
            header, *components = verified_members(archive)
            with archive.extractfile(header) as payload:
                manifest = json.load(payload)
            validate(manifest, machine, agent)
            stamp = manifest["completed_at"]
            completed = datetime.strptime(stamp, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
            require(completed.strftime("%Y-%m-%dT%H:%M:%SZ") == stamp and
                    name == f"roadmapper-{stamp.replace(':', '')}-{manifest['backup_id']}.tar",
                    "Ambiguous archive identity or completion time.")
            for member in components:
                with archive.extractfile(member) as payload:
                    require(member.size > 0 and hashlib.file_digest(payload, "sha256").hexdigest()
                            == manifest["components"][member.name], "An external backup component failed verification.")
        require(signature(os.fstat(stream.fileno())) == signature(info), "External archive changed while reading.")
    return completed, manifest.get("retention") == "managed", signature(info), manifest["backup_id"]


def expire(target, days, apply, agent, check_target, *, inspect_archive=inspect):
    require(1 <= days <= 36500, "Use a retention period between 1 and 36500 days.")
    machine = Path("/etc/machine-id").read_text().strip()
    require(re.fullmatch(r"[a-f0-9]{32}", machine) and UUID.fullmatch(agent),
            "Cannot verify the local installation identity.")
    now = datetime.now(timezone.utc)
    monotonic = time.monotonic()
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    fd = os.open(target, flags)
    try:
        # Keep a pinned directory and verify both its path and mount before any unlink.
        mounted = (os.fstat(fd).st_dev, os.fstat(fd).st_ino, mount_id(fd))

        def verify_target():
            check_target(target)
            current = os.open(target, flags)
            try:
                info = os.fstat(current)
                require(mounted == (info.st_dev, info.st_ino, mount_id(current)), "External backup mount changed.")
            finally:
                os.close(current)
            elapsed = (datetime.now(timezone.utc) - now).total_seconds()
            require(abs(elapsed - (time.monotonic() - monotonic)) < 2, "Wall clock changed during retention.")

        verify_target()
        valid = []
        for name in sorted(os.listdir(fd)):
            if not NAME.fullmatch(name):
                continue
            try:
                completed, managed, info, identifier = inspect_archive(fd, name, machine, agent)
            except (OSError, ValueError, TypeError, KeyError, Refused, tarfile.TarError):
                print(f"Keep {name} (unverified)")
                continue
            require(completed <= now, "A verified backup is dated in the future. Check the clock.")
            valid.append((completed, name, managed, info, identifier))
        if not valid:
            print("No verified full backups for this installation.")
            return
        require(len({item[4] for item in valid}) == len(valid), "Duplicate backup identities. Check the destination.")
        newest = max(valid)
        # A forward clock error must not age out an archive by itself.
        cutoff = newest[0] - timedelta(days=days)
        for completed, name, managed, info, _ in sorted(valid):
            if not managed or name == newest[1] or completed >= cutoff:
                print(f"Keep {name}")
                continue
            if apply:
                verify_target()
                for filename, expected in ((newest[1], newest[3]), (name, info)):
                    require(signature(os.stat(filename, dir_fd=fd, follow_symlinks=False)) == expected,
                            "A verified archive changed before removal. Re-run retention.")
                os.unlink(name, dir_fd=fd)
                os.fsync(fd)
            print(f"{'Removed' if apply else 'Would remove'} {name}")
    finally:
        os.close(fd)
