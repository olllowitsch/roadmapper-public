#!/bin/bash
set -euo pipefail
umask 077

usage='Usage (as root): bash ansible/install-local.sh /absolute/path/to/ansible-venv /absolute/path/to/operator.yml [--check]'
[[ $# == 2 || ( $# == 3 && $3 == --check ) ]] && [[ $1 == /* && $2 == /* ]] ||
    { echo "$usage" >&2; exit 1; }
(( EUID == 0 )) || { echo "$usage" >&2; exit 1; }
release=$(cd -- "$(dirname -- "$0")/.." && pwd -P)
cd -- "$release"
sha256sum --strict --quiet -c SHA256SUMS
export ROADMAP_ANSIBLE_OPERATOR_CONFIG=$2
export ANSIBLE_CONFIG="$release/ansible/ansible.cfg"
export PYTHONDONTWRITEBYTECODE=1
# Lock the existing directory without creating an installer file in check mode.
exec flock -n /run/lock "$1/bin/ansible-playbook" -i "$release/ansible/inventory.yml" \
    "$release/ansible/install.yml" "${@:3}"
