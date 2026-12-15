#!/bin/bash
set -euo pipefail

root=$(cd -- "$(dirname -- "$0")" && pwd -P)
exec /usr/bin/python3 -IB "$root/roles/roadmapper_install/files/recovery.py" "$@"
