"""Public provenance contains only public identifiers and hashes of the export."""
import hashlib
import json


def encode(manifest, archive):
    record = {
        'repository': 'olllowitsch/roadmapper-public',
        'schema': 76,
        'source_archive_sha256': hashlib.sha256(archive).hexdigest(),
        'source_manifest_sha256': hashlib.sha256(manifest).hexdigest(),
        'tag': 'v4.0.0',
        'version': '4.0.0',
    }
    return (json.dumps(record, sort_keys=True, indent=2) + '\n').encode()


def verify(data, manifest, archive):
    if data != encode(manifest, archive):
        raise ValueError('Release binding differs from the public source export.')
