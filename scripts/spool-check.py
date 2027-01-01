#!/usr/bin/python3 -I
"""Recognize acknowledged Agent spool records without changing them."""
import json
import os
from pathlib import Path
import re
import stat
import sys

UUID = r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}"
JOURNAL = re.compile(r"(git-(?:accept-|restart-|release-)?)?" + UUID)
ATTEMPT = re.compile(r"attempt-[1-9][0-9]*")
RESULT = re.compile(r"result-([1-9][0-9]*)\.json")


def acknowledged(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o600 or
                info.st_size > 16 or json.loads(os.read(fd, 17)) is not True):
            raise ValueError()
    finally:
        os.close(fd)


def check(root):
    for entry in root.iterdir():
        name = entry.name
        if entry.is_symlink():
            raise ValueError()
        if name in (".lock", "identity.json", "deployment-heartbeat.json") and entry.is_file():
            continue
        if name in ("codex", "ollama") and entry.is_dir():
            continue
        match = JOURNAL.fullmatch(name)
        if not (match and entry.is_dir()):
            raise ValueError()
        records = list(entry.iterdir())
        if any(record.name.startswith(".write-") for record in records):
            raise ValueError()
        kind = match[1]
        if kind in (None, "git-"):
            acknowledged(entry / "ack.json")
        elif kind == "git-accept-":
            results = [record for record in records if RESULT.fullmatch(record.name)]
            if not results:
                raise ValueError()
            for result in results:
                if result.is_symlink() or not result.is_file():
                    raise ValueError()
                acknowledged(entry / result.name.replace("result-", "ack-", 1))
        else:
            attempts = [record for record in records if ATTEMPT.fullmatch(record.name)]
            if not attempts:
                raise ValueError()
            for attempt in attempts:
                if attempt.is_symlink() or not attempt.is_dir() or any(
                        record.name.startswith(".write-") for record in attempt.iterdir()):
                    raise ValueError()
                acknowledged(attempt / "ack.json")


if __name__ == "__main__":
    try:
        check(Path(sys.argv[1]))
    except (OSError, ValueError):
        sys.exit("Agent spool contains unconfirmed or unreadable records.")
