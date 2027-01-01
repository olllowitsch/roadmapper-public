package main

import "strings"

const reviewCache = isolatedInstall + "/review-cache/_cacache"

func validTestRequirements(value string) bool {
	if value == "" {
		return true
	}
	seen := map[string]bool{}
	for _, part := range strings.Split(value, ",") {
		switch part {
		case "node", "tsc", "python", "blender", "openblas", "chromium", "npm", "go", "postgresql":
		default:
			return false
		}
		if seen[part] {
			return false
		}
		seen[part] = true
	}
	return true
}

// Sourced from the fixed REVIEW prelude and the job-local Development CODE
// helper. The checked paths are system runtimes and operator-managed fixtures.
const testRuntimePrelude = `
runtime_failed() {
    printf 'Roadmapper runtime preflight: %s\n' "$1" >&2
    exit 125
}

runtime_node_versions() {
    "${ROADMAP_NODE:-/usr/bin/node}" --version </dev/null &&
    "${ROADMAP_NPM:-/usr/bin/npm}" --version </dev/null
}

runtime_ready() {
    requested=,$1,
    export PYTHONDONTWRITEBYTECODE=1
    export PYTHONPYCACHEPREFIX="$TMPDIR/python-cache"
    export XDG_CACHE_HOME="$TMPDIR/xdg-cache"
    export ROADMAP_TEST_OUTPUT="$TMPDIR/output"
    export ROADMAP_BLENDER_PYTHON_SETUP='import sys; sys.dont_write_bytecode = True'
    mkdir -p "$PYTHONPYCACHEPREFIX" "$XDG_CACHE_HOME" "$ROADMAP_TEST_OUTPUT" 2>/dev/null || runtime_failed temp
    case "$requested" in
      *,node,*|*,tsc,*)
        "${ROADMAP_NODE:-/usr/bin/node}" -e 'process.exit(6*7===42?0:1)' </dev/null >/dev/null 2>&1 || runtime_failed node ;;
    esac
    case "$requested" in
      *,tsc,*)
        # The manager checks all configured lockfiles, including nested projects.
        [ "${ROADMAP_LOCKED_TSC:-}" = 1 ] || "${ROADMAP_NODE:-/usr/bin/node}" -e 'const p=JSON.parse(require("fs").readFileSync("package-lock.json")); if (!p.packages?.["node_modules/typescript"]?.version) process.exit(1)' </dev/null >/dev/null 2>&1 || runtime_failed tsc ;;
    esac
    case "$requested" in
      *,python,*|*,openblas,*)
        /usr/bin/python3 -I -B -c 'import sys; assert sys.dont_write_bytecode' >/dev/null 2>&1 || runtime_failed python ;;
    esac
    case "$requested" in
      *,openblas,*)
        found=
        for library in /usr/lib/*-linux-gnu/libopenblas.so.0 /usr/lib/*-linux-gnu/openblas-*/libopenblas.so.0 /usr/lib/libopenblas.so.0; do
            if [ -f "$library" ] && /usr/bin/python3 -I -B -c 'import ctypes, sys; assert ctypes.CDLL(sys.argv[1]).openblas_get_config' "$library" >/dev/null 2>&1; then
                found=${library%/*}
                break
            fi
        done
        [ -n "$found" ] || runtime_failed openblas
        export ROADMAP_OPENBLAS_DIR="$found"
        export LD_LIBRARY_PATH="$found${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" ;;
    esac
    case "$requested" in
      *,blender,*)
        /usr/bin/blender --background --factory-startup --disable-autoexec --python-exit-code 1 --python-expr "$ROADMAP_BLENDER_PYTHON_SETUP" </dev/null >/dev/null 2>&1 || runtime_failed blender ;;
    esac
    case "$requested" in
      *,chromium,*)
        [ -n "${ROADMAP_CHROMIUM_BIN:-}" ] && "$ROADMAP_CHROMIUM_BIN" --version </dev/null >/dev/null 2>&1 &&
        "${ROADMAP_NODE:-/usr/bin/node}" -e 'require(process.env.ROADMAP_PLAYWRIGHT_MODULE)' </dev/null >/dev/null 2>&1 || runtime_failed chromium ;;
    esac
    case "$requested" in
      *,go,*)
        /usr/local/go/bin/go version </dev/null >/dev/null 2>&1 || runtime_failed go
        export GOTOOLCHAIN=local GOPROXY=off GOSUMDB=off GOCACHE="$TMPDIR/go-build" GOPATH="$TMPDIR/go" ;;
    esac
    case "$requested" in
      *,postgresql,*)
        /usr/lib/postgresql/16/bin/postgres --version </dev/null >/dev/null 2>&1 &&
        /usr/lib/postgresql/16/bin/initdb --version </dev/null >/dev/null 2>&1 || runtime_failed postgresql ;;
    esac
    case "$requested" in
      *,npm,*)
        { [ "${ROADMAP_EMPTY_NPM_CACHE:-}" = 1 ] || {
            [ -d "${ROADMAP_NPM_FIXTURE:-/nonexistent}/content-v2" ] &&
            [ -d "${ROADMAP_NPM_FIXTURE:-/nonexistent}/index-v5" ]
        }; } &&
        runtime_node_versions >/dev/null 2>&1 || runtime_failed npm ;;
    esac
}

runtime_cache() {
    if [ -n "${ROADMAP_NPM_FIXTURE:-}" ] && [ ! -d "$npm_config_cache/_cacache" ]; then
        (
            mkdir -p "$npm_config_cache" || exit 1
            staging=$(mktemp -d "$npm_config_cache/fixture.XXXXXX") || exit 1
            trap 'rm -rf -- "$staging"' EXIT
            cp -R "$ROADMAP_NPM_FIXTURE" "$staging/_cacache" || exit 1
            chmod -R u+rwX "$staging/_cacache" || exit 1
            mv -nT "$staging/_cacache" "$npm_config_cache/_cacache" || exit 1
            test -d "$npm_config_cache/_cacache"
        ) 2>/dev/null || runtime_failed npm
    fi
}
`

const codeRuntimeClient = "#!/bin/sh\nset -eu\n" + testRuntimePrelude + `
case "${1:-}" in
    --requires=*) requested=${1#--requires=}; shift ;;
    *) echo 'Usage: test-runtime --requires=node,npm,tsc,go,python,postgresql,chromium,blender,openblas [command ...]' >&2; exit 125 ;;
esac
case "$requested" in ""|*,) runtime_failed requirements ;; esac
seen=,
remaining=$requested
while [ -n "$remaining" ]; do
    name=${remaining%%,*}
    case "$seen" in *,"$name",*) runtime_failed requirements ;; esac
    seen=$seen$name,
    case "$name" in
        node|npm|tsc|go|python|postgresql|chromium|blender|openblas) ;;
        *) runtime_failed requirements ;;
    esac
    case "$remaining" in
        *,*) remaining=${remaining#*,} ;;
        *) break ;;
    esac
done
runtime_ready "$requested"
case ",$requested," in
    *,npm,*)
        npm_config_cache="$TMPDIR/offline-npm"
        export npm_config_cache npm_config_offline=true
        runtime_cache ;;
esac
printf 'Roadmapper runtime preflight passed\n'
if [ "$#" -gt 0 ]; then exec "$@"; fi
`
