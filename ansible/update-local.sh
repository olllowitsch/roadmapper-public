#!/bin/bash
set -euo pipefail
umask 077

usage='Usage (as root): bash ansible/update-local.sh /absolute/path/to/ansible-venv <installed-payload-sha256> [--apply]'
[[ $# == 2 || ( $# == 3 && $3 == --apply ) ]] && [[ $1 == /* && $2 =~ ^[0-9a-f]{64}$ ]] ||
    { echo "$usage" >&2; exit 1; }
(( EUID == 0 )) || { echo "$usage" >&2; exit 1; }
release=$(cd -- "$(dirname -- "$0")/.." && pwd -P)
cd -- "$release"
sha256sum --strict --quiet -c SHA256SUMS
export ROADMAP_UPDATE_SOURCE=$2 ROADMAP_UPDATE_MODE=${3:---check}
export ANSIBLE_CONFIG="$release/ansible/ansible.cfg"
export PYTHONDONTWRITEBYTECODE=1
exec "$1/bin/ansible-playbook" -i "$release/ansible/inventory.yml" "$release/ansible/update.yml"
