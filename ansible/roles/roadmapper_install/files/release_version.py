"""V4 release identity and complete migration inventory for fresh installations."""
import hashlib
from pathlib import Path
import re

PUBLIC_VERSION = "4.0.0"
SCHEMA = 76
MANIFEST_SHA256 = "27db09b6dc53d80a33684a5017130c3b59b1988a6230e7111311ebc167295ec2"


def schema(version):
    if version != PUBLIC_VERSION:
        raise ValueError(f"Unsupported controller release: {version}. Expected {PUBLIC_VERSION} on schema {SCHEMA:03d}.")
    return SCHEMA


def migration_manifest():
    path = Path(__file__).with_name(f"schema-{SCHEMA:03d}.sha256")
    if path.is_symlink() or not path.is_file():
        raise ValueError("Expected a regular schema manifest.")
    raw = path.read_bytes()
    if hashlib.sha256(raw).hexdigest() != MANIFEST_SHA256:
        raise ValueError(f"Invalid bundled schema {SCHEMA:03d} manifest checksum.")
    records = [tuple(line.split("  ", 1)) for line in raw.decode("ascii").splitlines()]
    if len(records) != SCHEMA or any(
        not re.fullmatch(r"[a-f0-9]{64}", digest) or not re.fullmatch(rf"{i:03d}_[a-z0-9_]+\.sql", name)
        for i, (digest, name) in enumerate(records, 1)
    ):
        raise ValueError(f"Invalid bundled schema {SCHEMA:03d} manifest.")
    return records


def migration_history():
    return [f"{i}|{name}" for i, (_, name) in enumerate(migration_manifest(), 1)]


def check_migrations(directory):
    records = migration_manifest()
    paths = sorted(directory.glob("*.sql"))
    if directory.is_symlink() or [p.name for p in paths] != [name for _, name in records]:
        raise ValueError(f"Expected the complete schema {SCHEMA:03d} migration set (001–{SCHEMA:03d}).")
    for path, (digest, _) in zip(paths, records):
        if path.is_symlink() or not path.is_file() or hashlib.sha256(path.read_bytes()).hexdigest() != digest:
            raise ValueError(f"Schema {SCHEMA:03d} migration integrity mismatch: {path.name}.")
    return paths
