#!/bin/bash
set -euo pipefail

[[ $# == 1 && -d $1 ]] || { echo 'Usage: package-recovery.sh <existing output directory>' >&2; exit 1; }
umask 077
output=$(realpath -- "$1")
source_dir=$(cd -- "$(dirname -- "$0")/.." && pwd -P)
cd "$source_dir"
if [[ -f distribution/package-local.sh ]]; then
    exec bash distribution/package-local.sh recovery "$output"
fi
version=$(python3 -B - <<'PYTHON'
import json
from pathlib import Path
import sys
sys.path.insert(0, "ansible/roles/roadmapper_install/files")
from release_version import PUBLIC_VERSION, check_migrations

if json.loads(Path("package.json").read_text())["version"] != PUBLIC_VERSION:
    raise SystemExit("Recovery version must match this release.")
check_migrations(Path("migrations"))
print(PUBLIC_VERSION)
PYTHON
)
name=roadmapper-recovery-$version-linux-amd64
[[ ! -e $output/$name.tar.gz && ! -e $output/$name.tar.gz.sha256 ]] ||
    { echo 'Choose an output directory without this archive.' >&2; exit 1; }

work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
files=(
    ansible/ansible.cfg ansible/inventory.yml ansible/recovery.yml ansible/recovery-local.sh
    ansible/roles/roadmapper_install/files/{recovery,host,database,maintenance,release_version}.py
    ansible/roles/roadmapper_install/files/schema-076.sha256
    ansible/roles/roadmapper_install/templates/{site.conf,nginx.conf,database.env,roadmapper-agent.service}.j2
    config/{roadmapper,roadmapper-proxy}.service
    scripts/backup_{common,restore,database,retention}.py scripts/spool-check.py
    LICENSE docs/ANSIBLE-M50.50.md
)
mkdir "$work/$name"
cp --parents -- "${files[@]}" "$work/$name"
(
    cd "$work/$name"
    printf '%s\0' "${files[@]}" | LC_ALL=C sort -z | xargs -0 sha256sum > SHA256SUMS
)
(
    cd "$work"
    LC_ALL=C tar --sort=name --format=gnu --mtime=@0 --owner=0 --group=0 --numeric-owner \
        --mode=u=rwX,go=rX -cf - "$name" | gzip -n > "$name.tar.gz"
    sha256sum "$name.tar.gz" > "$name.tar.gz.sha256"
)
mv -n -- "$work/$name.tar.gz" "$work/$name.tar.gz.sha256" "$output/"
printf '%s\n' "$output/$name.tar.gz"
