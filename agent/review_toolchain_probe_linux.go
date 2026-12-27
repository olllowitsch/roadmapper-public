package main

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// Use the pinned Node runtime so mount verification also works with the
// sandbox's reduced /etc, where distribution alternatives are absent.
const reviewToolMountProbe = `
check_review_tool_mounts() {
    node_path=$(command -v node) || return 1
    npm_path=$(command -v npm) || return 1
    "$node_path" -e '
        const fs = require("node:fs");
        const [mountinfo, ...tools] = process.argv.slice(1);
        const mounts = fs.readFileSync(mountinfo, "utf8").trimEnd().split("\n").map(line => {
            const fields = line.split(" ");
            const point = fields[4].replace(/\\(040|011|012|134)/g,
                (_, octal) => String.fromCharCode(parseInt(octal, 8)));
            // Field 6 reports the mount flags. A bind can be read-only on a
            // writable filesystem, whose flags follow the separator.
            const options = fields[5].split(",");
            return { point, readOnly: options.includes("ro") && !options.includes("rw") };
        });
        for (const tool of tools) {
            const path = fs.realpathSync(tool);
            let longest = 0;
            let readOnly = false;
            for (const mount of mounts) {
                const { point } = mount;
                if (point !== "/" && path !== point && !path.startsWith(point + "/")) continue;
                if (point.length > longest) {
                    longest = point.length;
                    readOnly = mount.readOnly;
                } else if (point.length === longest) {
                    // Fail closed on conflicting flags at a stacked mountpoint.
                    readOnly = readOnly && mount.readOnly;
                }
            }
            if (!readOnly) process.exit(1);
        }
    ' "$1" "$node_path" "$npm_path"
}
`

// This entry point receives only synthetic markers and pinned versions from
// the installer. It runs the same command and prelude as REVIEW tests, without
// a model, job, repository, database, or npm cache lease.
func probeReviewToolchain(node, npm, marker, credential, attachment string) string {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	root, err := os.MkdirTemp("/tmp", "roadmapper-review-probe-")
	if err != nil {
		return "temp"
	}
	defer os.RemoveAll(root)
	source := filepath.Join(root, "source")
	if os.Mkdir(source, 0700) != nil ||
		os.WriteFile(filepath.Join(source, "visible"), []byte("visible"), 0600) != nil {
		return "temp"
	}
	r := reviewCopy{root: root, scratch: root}
	if r.setup() != nil {
		return "temp"
	}
	for _, canary := range []string{marker, credential} {
		if data, err := os.ReadFile(canary); err != nil || string(data) != "roadmapper-probe" {
			return "canary"
		}
	}
	script := reviewToolchainProbeScript(node, npm, marker, credential, attachment)
	cmd, err := r.command(ctx, source, "candidate", script, true)
	if err != nil {
		return runnerProblemReason(err)
	}
	var out reviewOutput
	cmd.Stdout, cmd.Stderr = &out, &out
	if err := cmd.Run(); err != nil {
		switch {
		case ctx.Err() != nil:
			return "timeout"
		case reviewNamespaceDenied(out.String()):
			return "userns-denied"
		case strings.HasPrefix(out.String(), reviewNamespaceProof+reviewTestReady):
			for _, stage := range []string{"paths", "pid", "attachment", "tool-mounts", "tools"} {
				if strings.HasSuffix(out.String(), "restricted-review:"+stage+"\n") {
					return stage
				}
			}
			return "assertions"
		default:
			return "namespace-preflight"
		}
	}
	if out.String() != reviewNamespaceProof+reviewTestReady+"Restricted REVIEW toolchain verified\n" {
		return "incomplete"
	}
	return ""
}

func reviewToolchainProbeScript(node, npm, marker, credential, attachment string) string {
	quote := func(value string) string {
		return "'" + strings.ReplaceAll(value, "'", "'\"'\"'") + "'"
	}
	return "set -eu\n" + reviewToolMountProbe + fmt.Sprintf("set -- %s %s %s %s %s\n",
		quote(node), quote(npm), quote(marker), quote(credential), quote(attachment)) + `
stage=paths
trap 'rc=$?; if [ "$rc" -ne 0 ]; then printf "restricted-review:%s\n" "$stage" >&2; fi' EXIT
for canary in "$3" "$4" /var/lib/roadmapper-agent /run/credentials; do
    test ! -e "$canary"
done
test -r visible
touch scratch-file
rm scratch-file
stage=pid
grep -Eq '^NSpid:[[:blank:]]+[0-9]+$' /proc/self/status
stage=attachment
if [ -n "$5" ]; then
    test "$(cat /proc/self/attr/current)" = "$5 (enforce)"
fi
stage=tool-mounts
check_review_tool_mounts /proc/self/mountinfo
stage=tools
# The prelude's shell functions are gone after exec /bin/bash -s.
node_version=$("$ROADMAP_NODE" --version </dev/null)
npm_version=$("$ROADMAP_NPM" --version </dev/null)
test "$node_version" = "$1"
test "$npm_version" = "$2"
node_assertion=$("$ROADMAP_NODE" -p 'require("node:assert").strictEqual(process.version, process.argv[1]) || 42' "$1" </dev/null)
test "$node_assertion" = 42
npm_version=$("$ROADMAP_NPM" --version </dev/null)
test "$npm_version" = "$2"
printf 'Restricted REVIEW toolchain verified\n'
`
}
