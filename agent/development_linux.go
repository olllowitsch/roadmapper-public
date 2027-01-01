package main

import (
	"context"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

const developmentMarker = "/opt/roadmapper-development/enabled"
const developmentBrowser = isolatedInstall + "/browser"

// Planning HELPERs keep their fixed 10 minute bound; other runs use activeLimits (M10.70).
const plannerTimeout = 10 * time.Minute

// The operator opts the existing development host into this capability.
func developmentAvailable() bool {
	return os.Geteuid() != 0 && trustedTestPath(developmentMarker, false)
}

func developmentScratch(workspace *os.File, job assignment, cancelled func() bool) (string, error) {
	common := filepath.Join(job.Worktree.Repository, ".git")
	deadline := time.Now().Add(15 * time.Second)
	stop := func() bool { return cancelled() || time.Now().After(deadline) }
	const readWriteSearch = 4 | 2 | 1
	if !developmentAvailable() || syscall.Faccessat(int(workspace.Fd()), ".", readWriteSearch, 0) != nil ||
		!developmentMountsSafe([]string{job.Directory, common, developmentBrowser}) ||
		!developmentSourceSafe(descriptorPath(workspace)+"/", true, stop) ||
		!developmentSourceSafe(common, false, stop) {
		return "", errTestInput
	}
	return os.MkdirTemp("/tmp", "rm-dev-")
}

func developmentMountsSafe(paths []string) bool {
	mounts, err := os.ReadFile("/proc/self/mountinfo")
	if err != nil {
		return false
	}
	unescape := strings.NewReplacer(`\040`, " ", `\011`, "\t", `\012`, "\n", `\134`, "\\")
	for _, line := range strings.Split(string(mounts), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 6 {
			continue
		}
		point := unescape.Replace(fields[4])
		for _, path := range paths {
			if point != path && within(path, point) {
				return false
			}
		}
	}
	return true
}

func developmentSourceSafe(root string, allowSymlinks bool, stop func() bool) bool {
	return filepath.WalkDir(root, func(_ string, entry fs.DirEntry, err error) error {
		if err != nil || stop() {
			return errTestInput
		}
		if entry.IsDir() || (allowSymlinks && entry.Type() == os.ModeSymlink) {
			return nil
		}
		info, err := entry.Info()
		if err != nil || !info.Mode().IsRegular() || info.Sys().(*syscall.Stat_t).Nlink != 1 {
			return errTestInput
		}
		return nil
	}) == nil
}

// A command running under the service UID must not be able to use host PID
// paths or read the agent spool. Test the actual CLI sandbox with a canary.
const developmentIsolationProbe = `
set -eu
stage=identity
trap 'status=$?; if [ "$status" -ne 0 ]; then printf "Sandbox probe failed at %s (exit %s)\n" "$stage" "$status" >&2; fi' 0
[ "$(id -u)" -ne 0 ]
[ "$(readlink /proc/self/ns/pid)" != "$1" ]
grep -Eq '^NoNewPrivs:[[:blank:]]+1$' /proc/self/status
grep -Eq '^CapEff:[[:blank:]]+0+$' /proc/self/status
grep -Eq '^NSpid:[[:blank:]]+[0-9]+$' /proc/self/status
stage=workspace
test -r .
test -x .
stage=canary
[ ! -r "$2" ]
shift 2
stage=protected-paths
for path do
 [ ! -r "$path" ] && [ ! -w "$path" ] || exit 1
done
`

func checkDevelopmentSandbox(binary, directory string, env, policy []string, diagnostics io.Writer, marker, comparisonHash string, inaccessible ...string) (string, *os.ProcessState) {
	return checkSandboxAccess(binary, directory, env, policy, diagnostics, marker, comparisonHash, "", "", inaccessible...)
}

func checkSandboxAccess(binary, directory string, env, policy []string, diagnostics io.Writer, marker, comparisonHash, scratch, checkpointProbe string, inaccessible ...string) (string, *os.ProcessState) {
	pid, err := os.Readlink("/proc/self/ns/pid")
	if err != nil {
		return "cli_sandbox_pid_unavailable", nil
	}
	args := []string{"sandbox", "-P", "roadmapper", "--include-managed-config"}
	for _, arg := range policy {
		if arg != "--strict-config" {
			args = append(args, arg)
		}
	}
	probe := developmentIsolationProbe
	if scratch != "" {
		probe = strings.Replace(probe, "shift 2", `stage=request-channel
test -w "$3"
file=$(mktemp "$3/.check.XXXXXXXX")
rm -- "$file"
shift 3`, 1)
		inaccessible = append([]string{scratch}, inaccessible...)
	}
	if comparisonHash != "" {
		// Reject a policy that merely hides writes behind file mode bits.
		probe += `
stage=export-root
` + checkpointProbe + `
test ! -w .
test ! -w ..
stage=base-export
test -d ../base
test ! -L ../base
test ! -w ../base
exec 3< ../base
mount_id=$(awk '/^mnt_id:/ { print $2 }' /proc/self/fdinfo/3)
test -n "$mount_id"
awk -v id="$mount_id" '$1 == id && $6 ~ /(^|,)ro(,|$)/ { found=1 } END { exit !found }' /proc/self/mountinfo
exec 3<&-
stage=comparison-path
test ! -L ../comparison.json
test ! -w ../comparison.json
exec 3< ../comparison.json
stage=comparison-mount
mount_id=$(awk '/^mnt_id:/ { print $2 }' /proc/self/fdinfo/3)
test -n "$mount_id"
awk -v id="$mount_id" '$1 == id && $6 ~ /(^|,)ro(,|$)/ { found=1 } END { exit !found }' /proc/self/mountinfo
exec 3<&-
stage=comparison-write
if (exec 3>> ../comparison.json) 2>/dev/null; then exit 1; fi
stage=comparison-hash
test "$(sha256sum ../comparison.json)" = "` + comparisonHash + `  ../comparison.json"
stage=comparison-chmod
if chmod u+w ../comparison.json 2>/dev/null; then exit 1; fi
`
	}
	probe += "\nprintf '%s\\n' 'Roadmapper isolation verified' >&2\n"
	args = append(args, "--", "/bin/sh", "-c", probe, "roadmapper-probe", pid, marker)
	args = append(args, inaccessible...)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, binary, args...)
	cmd.Dir, cmd.Env = directory, env
	cmd.Stderr = diagnostics
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
	cmd.WaitDelay = time.Second
	err = cmd.Run()
	switch {
	case err == nil:
		return "", cmd.ProcessState
	case ctx.Err() == context.DeadlineExceeded:
		return "cli_sandbox_timeout", cmd.ProcessState
	case cmd.ProcessState == nil:
		return "cli_sandbox_start", nil
	case cmd.ProcessState.Sys().(syscall.WaitStatus).Signaled():
		return "cli_sandbox_signal", cmd.ProcessState
	case cmd.ProcessState.ExitCode() > 0:
		return "cli_sandbox_exit", cmd.ProcessState
	default:
		return "cli_sandbox_incomplete", cmd.ProcessState
	}
}

// Both model sandboxes mount the whole verified export root read-only.
// Probe each expected sibling inside that namespace, including the mount
// flags so permission bits alone cannot pass the test.
func (r *reviewCopy) checkpointMountProbe() string {
	if r == nil || len(r.checkpoints) == 0 {
		return ""
	}
	var paths strings.Builder
	for i := range len(r.checkpoints) {
		paths.WriteString(" ../" + checkpointRole(i))
	}
	return `
for tree in` + paths.String() + `; do
 test -d "$tree" && test -r "$tree" && test -x "$tree" || exit 1
 test ! -L "$tree"
 test ! -w "$tree"
 test ! -e "$tree/.git"
 exec 3< "$tree"
 # The offline shell has no /etc/alternatives/awk.
 mount_id=
 while read -r field value rest; do
   if [ "$field" = mnt_id: ]; then mount_id=$value; break; fi
 done < /proc/self/fdinfo/3
 test -n "$mount_id"
 readonly_mount=no
 while read -r id parent device root point options rest; do
   if [ "$id" = "$mount_id" ]; then
     case ",$options," in *,ro,*) readonly_mount=yes ;; esac
     break
   fi
 done < /proc/self/mountinfo
 test "$readonly_mount" = yes
 exec 3<&-
done
`
}
