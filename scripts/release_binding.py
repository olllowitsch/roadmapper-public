"""Deterministic binding of the release set to an exact allowlist export."""
import hashlib
import json
import re


def encode(base_commit, manifest, archive):
    if not re.fullmatch(r'[0-9a-f]{40}', base_commit or ''):
        raise ValueError('An exact V3 base commit is required.')
    record = {
        'base_commit': base_commit,
        'schema': 61,
        'source_archive_sha256': hashlib.sha256(archive).hexdigest(),
        'source_manifest_sha256': hashlib.sha256(manifest).hexdigest(),
        'version': '3.0.0',
    }
    return (json.dumps(record, sort_keys=True, indent=2) + '\n').encode()


def verify(data, base_commit, manifest, archive):
    if data != encode(base_commit, manifest, archive):
        raise ValueError('Release binding differs from the expected commit or source export.')
