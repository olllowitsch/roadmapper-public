#!/bin/bash
set -euo pipefail
umask 077

fail() { printf 'Roadmapper Ansible bootstrap: %s\n' "$1" >&2; exit 1; }
usage='Usage: bash ansible/bootstrap.sh /absolute/path/to/ansible-venv'
if [[ $# == 1 && $1 == --help ]]; then
    printf '%s\n' "$usage"
    exit 0
fi
[[ $# == 1 && $1 == /* ]] || fail "$usage"
venv=$1
source_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
version=$(<"$source_dir/requirements.txt")

ready() {
    [[ -f $venv/pyvenv.cfg && -x $venv/bin/ansible-playbook ]] &&
        "$venv/bin/python" -IB -c '
from importlib.metadata import version
import sys

sys.exit(version("ansible-core") != sys.argv[1])
' "${version#ansible-core==}" &&
        PYTHONDONTWRITEBYTECODE=1 "$venv/bin/ansible-playbook" --version >/dev/null
}

if [[ ! -L $venv ]] && ready 2>/dev/null; then
    printf 'Ansible %s is ready in %s\n' "${version#ansible-core==}" "$venv"
    exit 0
fi
[[ ! -e $venv && ! -L $venv ]] || fail 'The target already exists and does not provide the required Ansible version. Choose a new directory.'

command -v python3 >/dev/null || fail 'Provide Python 3.12 or newer and its venv/ensurepip support.'
python3 -I -c 'import sys; sys.exit(sys.version_info < (3, 12))' ||
    fail 'Provide Python 3.12 or newer.'
python3 -I -c 'import ensurepip, venv' 2>/dev/null ||
    fail 'Provide Python venv/ensurepip support (python3-venv on Ubuntu).'

mkdir -- "$venv" || fail 'Could not create the private environment. Ensure its parent exists and is writable.'
python3 -I -m venv "$venv" ||
    fail 'Could not initialise the environment. Check python3-venv and use a new directory for the next attempt.'
PIP_CONFIG_FILE=/dev/null "$venv/bin/python" -I -m pip --isolated --disable-pip-version-check \
    --no-cache-dir --require-virtualenv install --no-input --timeout 15 --retries 2 \
    --requirement "$source_dir/requirements.txt" ||
    fail 'Could not install the declared Ansible dependency. Check PyPI connectivity and use a new directory for the next attempt.'
ready || fail 'The environment does not provide the required Ansible version.'
printf 'Ansible %s is ready in %s\n' "${version#ansible-core==}" "$venv"
