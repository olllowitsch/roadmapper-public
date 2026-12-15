package main

import (
	"context"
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
const developmentTimeout = 45 * time.Minute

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
[ "$(id -u)" -ne 0 ]
[ "$(readlink /proc/self/ns/pid)" != "$1" ]
grep -Eq '^NoNewPrivs:[[:blank:]]+1$' /proc/self/status
grep -Eq '^CapEff:[[:blank:]]+0+$' /proc/self/status
grep -Eq '^NSpid:[[:blank:]]+[0-9]+$' /proc/self/status
[ ! -r "$2" ]
`

func checkDevelopmentSandbox(binary, directory string, env, policy []string, marker string) bool {
	pid, err := os.Readlink("/proc/self/ns/pid")
	if err != nil {
		return false
	}
	args := []string{"sandbox", "-P", "roadmapper", "--include-managed-config"}
	for _, arg := range policy {
		if arg != "--strict-config" {
			args = append(args, arg)
		}
	}
	args = append(args, "--", "/bin/sh", "-c", developmentIsolationProbe, "roadmapper-probe", pid, marker)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, binary, args...)
	cmd.Dir, cmd.Env = directory, env
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
	cmd.WaitDelay = time.Second
	return cmd.Run() == nil
}
