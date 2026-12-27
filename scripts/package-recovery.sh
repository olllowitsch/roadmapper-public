#!/bin/bash
set -euo pipefail

[[ $# == 1 && -d $1 ]] || { echo 'Usage: package-recovery.sh <existing output directory>' >&2; exit 1; }
umask 077
output=$(realpath -- "$1")
source_dir=$(cd -- "$(dirname -- "$0")/.." && pwd -P)
name=roadmapper-recovery-3.0.0-linux-amd64
[[ ! -e $output/$name.tar.gz && ! -e $output/$name.tar.gz.sha256 ]] ||
    { echo 'Choose an output directory without this archive.' >&2; exit 1; }

work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
cd "$source_dir"
files=(
    ansible/ansible.cfg ansible/inventory.yml ansible/recovery.yml ansible/recovery-local.sh
    ansible/roles/roadmapper_install/files/{recovery,host,database,update,release_version}.py
    ansible/roles/roadmapper_install/files/schema-061.sha256
    ansible/roles/roadmapper_install/templates/{site.conf,nginx.conf,database.env,roadmapper-agent.service}.j2
    config/{roadmapper,roadmapper-proxy}.service
    scripts/backup_{common,restore,database,retention}.py scripts/update-spool.py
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
