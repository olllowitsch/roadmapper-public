#!/bin/bash
# M140.40: install or update the common offline test manager next to the
# isolated runner (run/fixture.cjs). Idempotent. The operator policy is
# installed from the template only when absent and is never overwritten.
# Usage (root, from an extracted release or checkout):
#   scripts/install-test-environment.sh [--check]
# --target DIR is only for tests with a private directory (non-root).
set -euo pipefail
umask 022
release=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)
target=/usr/local/lib/roadmapper-isolated/v1
check=false
while [ "$#" -gt 0 ]; do
    case "$1" in
        --check) check=true ;;
        --target) target=${2:?--target needs a directory}; shift ;;
        *) echo "Usage: $0 [--check] [--target DIR]" >&2; exit 2 ;;
    esac
    shift
done
default=false
[ "$target" = /usr/local/lib/roadmapper-isolated/v1 ] && default=true
if $default && [ "$(id -u)" -ne 0 ] && ! $check; then
    echo "Run as root: the manager and policy must be root-owned and not writable by the agent." >&2
    exit 2
fi
manager_src=$release/scripts/test-environment.py
template=$release/config/roadmapper-test-environment.example.json
for f in "$manager_src" "$template"; do
    [ -f "$f" ] && [ ! -L "$f" ] || { echo "Missing release file $f" >&2; exit 2; }
done

# Same trust rule as the agent: path and every parent not writable by group
# or others, root-owned for the production location.
trusted() {
    local p=$1
    while :; do
        local mode owner
        mode=$(stat -c %a "$p") owner=$(stat -c %u "$p")
        if (( 8#$mode & 8#022 )) && [ ! -k "$p" ]; then echo "$p is writable by group or others" >&2; return 1; fi
        if $default && [ "$owner" -ne 0 ]; then echo "$p is not owned by root" >&2; return 1; fi
        [ "$p" = / ] && return 0
        p=$(dirname "$p")
    done
}

status=0
if $check; then
    for f in "$target/test-environment.py" "$target/test-environment.json"; do
        if [ ! -f "$f" ]; then echo "missing: $f"; status=3; continue; fi
        trusted "$f" || status=3
    done
    if [ -f "$target/test-environment.py" ] && ! cmp -s "$manager_src" "$target/test-environment.py"; then
        echo "outdated: $target/test-environment.py differs from this release"; status=3
    fi
else
    install -d -m 0755 "$target"
    trusted "$target"
    if cmp -s "$manager_src" "$target/test-environment.py" 2>/dev/null; then
        echo "unchanged: $target/test-environment.py"
    else
        tmp=$(mktemp "$target/.test-environment.py.XXXXXX")
        cat "$manager_src" > "$tmp"
        chmod 0644 "$tmp"
        mv -f "$tmp" "$target/test-environment.py"
        echo "installed: $target/test-environment.py"
    fi
    if [ -e "$target/test-environment.json" ]; then
        echo "kept: $target/test-environment.json (operator policy is never overwritten; compare with $template)"
    else
        tmp=$(mktemp "$target/.test-environment.json.XXXXXX")
        cat "$template" > "$tmp"
        chmod 0644 "$tmp"
        mv -n "$tmp" "$target/test-environment.json"
        rm -f "$tmp"
        echo "installed: $target/test-environment.json from the template; review store and runtime paths before the first job"
    fi
fi
# Validate the policy with the installed manager without any project tree.
if [ -f "$target/test-environment.py" ] && [ -f "$target/test-environment.json" ]; then
    empty=$(mktemp -d)
    trap 'rmdir "$empty"' EXIT
    if out=$(env -i PATH=/usr/bin:/bin LANG=C.UTF-8 HOME=/nonexistent TMPDIR=/tmp /usr/bin/python3 -I -B "$target/test-environment.py" \
            preflight --policy "$target/test-environment.json" --candidate "$empty"); then
        echo "policy: valid"
    else
        echo "policy: invalid: $(printf '%s' "$out" | tr -d '\n' | cut -c1-300)" >&2
        status=3
    fi
fi
exit "$status"
