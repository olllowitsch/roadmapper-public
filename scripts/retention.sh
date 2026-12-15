#!/bin/bash
set +x +a
set -euo pipefail
exec /usr/bin/python3 -I -B "$(/usr/bin/dirname -- "$0")/backup_restore.py" retention "$@"
