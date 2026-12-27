"""Canonical release names. Version ordering does not imply schema compatibility."""
import hashlib
from pathlib import Path
import re

# Shipped package history plus the separately named installer/Agent builds.
HISTORY = """
10.10.r1 10.20.r1 10.30.r1 20.10.r1 20.20.r1 20.30.r1 20.40.r1 20.50.r1 20.60.r1
30.10.r1 30.10.r1.cred1 30.20.r1 30.20.r1.simple1 30.30.r1 30.40.r1 30.50.r1
40.10.r1 40.20.r1 40.30.r1 40.40.r1 40.40.r2 40.50.r1 40.60.r1
50.10.r1 50.20.r1 50.30.r1 60.10.r1 60.10.r1.1 60.10.r1.2 60.20.r1
70.10.r1 70.20.r1 70.30.r1 80.10.r1 80.20.r1 80.20.r1.fix1
90.10.r1 90.10.r1.fix1 90.10.r1.fix2 90.20.r1 90.30.r1 90.40.r1
90.40.r1.acceptance1 90.40.r1.acceptance2 90.40.r1.acceptance3 90.40.r1.acceptance4
90.40.r1.agent-management.rc1 90.40.r1.agent-management.rc2 90.40.r1.agent-management.rc3
""".split()
LEGACY = {"1.0.0-m" + name: i for i, name in enumerate(HISTORY)}
INTERNAL_VERSION = "1.0.0-m90.40.r1.agent-management.rc1"
PUBLIC_VERSION = "3.0.0"
SCHEMA = 61


def rank(version):
    if version in LEGACY:
        return 0, LEGACY[version]
    match = re.fullmatch(r"2\.0\.0-m50\.60\.rc([1-9][0-9]{0,8})", version)
    if match:
        return 1, int(match[1])
    if version == "2.0.0":
        return 2, 0
    if version == PUBLIC_VERSION:
        return 3, 0
    raise ValueError(f"Unbekannte oder mehrdeutige Version: {version}")


def newer(source, target):
    return rank(source) < rank(target)


def schema(version):
    if version in (INTERNAL_VERSION, PUBLIC_VERSION):
        return SCHEMA
    raise ValueError(f"Unsupported controller release: {version}. V3 requires managed internal V3 or 3.0.0 on schema 061.")


def migration_manifest():
    records = [tuple(line.split("  ", 1)) for line in
               Path(__file__).with_name("schema-061.sha256").read_text().splitlines()]
    if len(records) != SCHEMA or any(
        not re.fullmatch(r"[a-f0-9]{64}", digest) or not re.fullmatch(rf"{i:03d}_[a-z0-9_]+\.sql", name)
        for i, (digest, name) in enumerate(records, 1)
    ):
        raise ValueError("Invalid bundled schema 061 manifest.")
    return records


def migration_history():
    return [f"{i}|{name}" for i, (_, name) in enumerate(migration_manifest(), 1)]


def check_migrations(directory):
    records = migration_manifest()
    paths = sorted(directory.glob("*.sql"))
    if directory.is_symlink() or [p.name for p in paths] != [name for _, name in records]:
        raise ValueError("Expected the complete schema 061 migration set (001–061).")
    for path, (digest, _) in zip(paths, records):
        if path.is_symlink() or not path.is_file() or hashlib.sha256(path.read_bytes()).hexdigest() != digest:
            raise ValueError(f"Schema 061 migration integrity mismatch: {path.name}.")
    return paths
