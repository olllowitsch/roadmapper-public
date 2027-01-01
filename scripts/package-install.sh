#!/bin/bash
set -euo pipefail

[[ $# == 1 && $1 != -* && -d $1 ]] ||
    { echo 'Usage: package-install.sh <existing output directory>' >&2; exit 1; }
[[ $(uname -sm) == 'Linux x86_64' && $(node --version) == v24.* && $(npm --version) == 11.* ]] ||
    { echo 'Build on Linux x86_64 with Node.js 24 and npm 11.' >&2; exit 1; }
output=$(realpath -- "$1")
source_dir=$(cd -- "$(dirname -- "$0")/.." && pwd -P)
cd -- "$source_dir"
if [[ -f distribution/package-local.sh ]]; then
    exec bash distribution/package-local.sh install "$output"
fi
version=$(node -p 'require("./package.json").version')
python3 -B - "$version" <<'PYTHON'
import sys
from pathlib import Path

sys.path.insert(0, "ansible/roles/roadmapper_install/files")
from release_version import PUBLIC_VERSION, check_migrations

if sys.argv[1] != PUBLIC_VERSION:
    raise SystemExit("V4 packaging requires version 4.0.0.")
check_migrations(Path("migrations"))
PYTHON
name=roadmapper-install-$version-linux-amd64
[[ ! -e $output/$name.tar.gz && ! -e $output/$name.tar.gz.sha256 ]] ||
    { echo 'Choose an output directory without this archive.' >&2; exit 1; }
work=$(mktemp -d "${TMPDIR:-/tmp}/roadmapper-package.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
node_binary=$(node -p 'process.execPath')
node_license=${ROADMAP_NODE_LICENSE:-$(dirname -- "$node_binary")/../LICENSE}
if [[ ! -r $node_license && $node_binary == /usr/bin/node && -z ${ROADMAP_NODE_LICENSE:-} ]]; then
    node_license=/usr/share/doc/nodejs/copyright
fi
[[ -r $node_license ]] ||
    { echo 'Set ROADMAP_NODE_LICENSE to the license file for the bundled Node.js distribution.' >&2; exit 1; }
export ROADMAP_NODE_LICENSE=$(realpath -- "$node_license")
export GOOS=linux GOARCH=amd64 GOAMD64=v1
npm run build -- --outDir "$work/dist"
ROADMAP_INSTALL_BUILD=1 ROADMAP_INSTALL_DIST="$work/dist" node scripts/stage.cjs "$work"
release=$work/$version
bundle=$work/$name
mkdir "$bundle"
cp -r "$release/ansible" "$bundle/"
cp docs/ANSIBLE-M50.20.md "$bundle/INSTALL.md"
cp docs/AGENT-TOOLCHAIN.md "$bundle/AGENT-TOOLCHAIN.md"

archive() {
    LC_ALL=C tar --sort=name --format=gnu --mtime=@0 --owner=0 --group=0 --numeric-owner \
        --mode=u=rwX,go=rX -C "$1" -cf - "${@:3}" | gzip -n > "$2"
}
archive "$release" "$bundle/payload.tar.gz" .
(
    cd -- "$bundle"
    find . -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum > "$work/SHA256SUMS"
    mv "$work/SHA256SUMS" .
)
archive "$work" "$work/$name.tar.gz" "$name"
(
    cd -- "$work"
    sha256sum "$name.tar.gz" > "$name.tar.gz.sha256"
)
mv -n -- "$work/$name.tar.gz" "$work/$name.tar.gz.sha256" "$output/"
printf '%s\n' "$output/$name.tar.gz"
