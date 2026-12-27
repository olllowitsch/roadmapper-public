#!/usr/bin/env python3
"""Build a private release set. Never connects to GitHub or publishes."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "ansible/roles/roadmapper_install/files"))
from release_version import PUBLIC_VERSION, check_migrations


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def manifest(directory):
    return "".join(f"{digest(path)}  {path.relative_to(directory)}\n"
                   for path in sorted(directory.rglob("*")) if path.is_file())


def pack(tree, output):
    sums = tree / "SHA256SUMS"
    sums.unlink(missing_ok=True)
    sums.write_text(manifest(tree).replace("  ", "  ./"))
    with output.open("xb") as stream:
        tar = subprocess.Popen(["tar", "--sort=name", "--format=gnu", "--mtime=@0",
                                "--owner=0", "--group=0", "--numeric-owner", "--mode=u=rwX,go=rX",
                                "-C", tree.parent, "-cf", "-", tree.name], stdout=subprocess.PIPE,
                               env=dict(os.environ, LC_ALL="C"))
        subprocess.run(["gzip", "-n"], stdin=tar.stdout, stdout=stream, check=True)
        if tar.wait():
            raise SystemExit("tar failed")


def build(tag, wheels, output, work, binding=None):
    version = tag[1:]
    if tag != f"v{PUBLIC_VERSION}" or json.loads((ROOT / "package.json").read_text())["version"] != PUBLIC_VERSION:
        raise ValueError("Explicit v3.0.0 tag must match the source version")
    check_migrations(ROOT / "migrations")
    if manifest(wheels) != (ROOT / "scripts/release-wheels.sha256").read_text():
        raise ValueError("Wheel set differs from scripts/release-wheels.sha256")
    notices = ("WHEEL-NOTICES.txt", "RUST-COPYRIGHT.html.txt", "THIRD-PARTY.md")
    if "".join(f"{digest(ROOT / n)}  {n}\n" for n in notices) != (ROOT / "scripts/release-notices.sha256").read_text():
        raise ValueError("Review wheel notices before packaging")
    output.mkdir()
    source = work / "source"
    source.mkdir()
    for name in ("agent", "ansible", "config", "docs", "migrations", "public", "scripts", "src", "vendor"):
        shutil.copytree(ROOT / name, source / name, ignore=shutil.ignore_patterns("__pycache__", "*.pyc", "*.retry"))
    for name in ("LICENSE", "NPM-NOTICES.txt", "THIRD-PARTY.md", "README.md", "tsconfig.json", "package.json", "package-lock.json"):
        shutil.copyfile(ROOT / name, source / name)
    (source / "node_modules").symlink_to(ROOT / "node_modules")
    assets = {}
    for kind in ("install", "update", "agent", "recovery"):
        stage = work / kind
        stage.mkdir()
        artifact = "agent-ansible" if kind == "agent" else kind
        name = f"roadmapper-{artifact}-{version}-linux-amd64"
        tree = stage / name
        if kind == "agent":
            tree.mkdir()
            shutil.copytree(source / "ansible", tree / "ansible")
            for file in ("LICENSE", "agent/NOTICES.txt", "config/roadmapper-agent.service",
                         "docs/ANSIBLE-M50.40.md", "docs/AGENT-TOOLCHAIN.md"):
                (tree / file).parent.mkdir(exist_ok=True)
                shutil.copyfile(source / file, tree / file)
            subprocess.run([sys.executable, "-B", "scripts/package-agent.py", version, tree], cwd=source, check=True)
        else:
            command = ["bash", "scripts/package-recovery.sh" if kind == "recovery" else "scripts/package-install.sh"]
            if kind == "update":
                command.append("--update")
            subprocess.run([*command, stage], cwd=source, check=True)
            with tarfile.open(next(stage.glob("*.tar.gz"))) as archive:
                archive.extractall(stage, filter="data")
            next(p for p in stage.iterdir() if p.is_dir()).rename(tree)
        shutil.copytree(wheels, tree / "wheels")
        for notice in notices:
            shutil.copyfile(ROOT / notice, tree / notice)
        shutil.copyfile(source / "ansible/requirements.txt", tree / "ansible/requirements.txt")
        if binding is not None:
            (tree / "SOURCE-BINDING.json").write_bytes(binding)
        asset = output / (name + ".tar.gz")
        pack(tree, asset)
        assets[kind] = [asset.name, digest(asset)]
    template = (ROOT / "scripts/github-launcher.py").read_text()
    (output / "roadmapper.py").write_text(template.replace("TAG = None", f"TAG = {tag!r}")
                                         .replace("ASSETS = {}", f"ASSETS = {assets!r}"))
    (output / "SHA256SUMS").write_text(manifest(output))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("tag")
    parser.add_argument("wheels", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--binding", required=True, type=Path)
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as temp:
        build(args.tag, args.wheels.resolve(), args.output.resolve(), Path(temp), args.binding.read_bytes())
