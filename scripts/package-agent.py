#!/usr/bin/env python3
"""Build a reproducible, offline-installable external Agent payload."""
import argparse
import gzip
import hashlib
import io
import json
import os
from pathlib import Path
import sys
import subprocess
import tarfile
import tempfile


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("version")
    parser.add_argument("output_directory", type=Path)
    args = parser.parse_args()
    sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "ansible/roles/roadmapper_install/files"))
    from release_version import PUBLIC_VERSION
    source = Path(__file__).resolve().parents[1]
    if args.version != PUBLIC_VERSION or json.loads((source / "package.json").read_text())["version"] != args.version:
        parser.error("Agent version must match this release.")
    archive = args.output_directory / f"roadmapper-external-agent-{args.version}-linux-amd64.tar.gz"
    sidecar = archive.with_suffix(".gz.sha256")
    if os.path.lexists(archive) or os.path.lexists(sidecar):
        parser.error("Choose an output directory without this version's files.")

    with tempfile.TemporaryDirectory() as work:
        binary = Path(work) / "roadmapper-agent"
        env = dict(os.environ, GOENV="off", GOFLAGS="", GOWORK="off", GOOS="linux",
                   GOARCH="amd64", GOAMD64="v1", CGO_ENABLED="0")
        subprocess.run(["go", "build", "-trimpath", "-buildvcs=false",
                        "-ldflags", f"-X main.version={args.version}", "-o", binary, "."],
                       cwd=source / "agent", env=env, check=True)
        payload = binary.read_bytes()

    manifest = json.dumps({
        "format": "roadmapper-external-agent-1",
        "platform": "linux/amd64",
        "version": args.version,
        "heartbeat_proof": 1,
        "binary_sha256": hashlib.sha256(payload).hexdigest(),
    }, sort_keys=True).encode() + b"\n"
    with archive.open("xb") as out, gzip.GzipFile(filename="", fileobj=out, mode="wb", mtime=0) as compressed:
        with tarfile.open(fileobj=compressed, mode="w", format=tarfile.USTAR_FORMAT) as tar:
            for name, mode, content in (("manifest.json", 0o644, manifest), ("roadmapper-agent", 0o755, payload)):
                entry = tarfile.TarInfo(name)
                entry.mode, entry.size = mode, len(content)
                tar.addfile(entry, io.BytesIO(content))
    with archive.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    with sidecar.open("x") as stream:
        stream.write(f"{digest}  {archive.name}\n")
    print(f"{digest}  {archive}")


if __name__ == "__main__":
    main()
