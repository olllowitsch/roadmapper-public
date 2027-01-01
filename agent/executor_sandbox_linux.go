package main

import (
	"context"
	"encoding/binary"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"syscall"
	"time"
)

func isolatedExecutorRole(job assignment, profile string) bool {
	if profile != "restricted" && profile != "isolated-tests" {
		return false
	}
	switch job.Type {
	case "HELPER":
		return job.Profile == nil && !job.ReviewEnvironment && !job.RoadmapPlanner
	case "CODE", "REVIEW":
		return job.validDevelopmentDirectory() && (job.Type == "REVIEW" || !job.ReviewEnvironment)
	}
	return false
}

// The default sandbox is offline, including filesystem Unix sockets. A private
// network namespace alone does not isolate a Unix socket reachable by pathname.
func offlineExecutorFilter() ([]byte, bool) {
	const (
		loadWord = 0x20
		equal    = 0x15
		atLeast  = 0x35
		ret      = 0x06
		kill     = 0x80000000
		allow    = 0x7fff0000
		deny     = 0x00050000 | uint32(syscall.EPERM)
	)
	var arch uint32
	switch runtime.GOARCH {
	case "amd64":
		arch = 0xc000003e // AUDIT_ARCH_X86_64
	case "arm64":
		arch = 0xc00000b7 // AUDIT_ARCH_AARCH64
	default:
		return nil, false
	}
	program := []syscall.SockFilter{
		{Code: loadWord, K: 4}, // seccomp_data.arch
		{Code: equal, Jt: 1, K: arch},
		{Code: ret, K: kill},
		{Code: loadWord, K: 0},                // seccomp_data.nr
		{Code: atLeast, Jf: 1, K: 0x40000000}, // reject the x32 ABI
		{Code: ret, K: kill},
		{Code: equal, Jt: 3, K: syscall.SYS_SOCKET},
		{Code: equal, Jt: 2, K: syscall.SYS_CONNECT},
		{Code: equal, Jt: 1, K: 425}, // io_uring_setup on both supported architectures
		{Code: ret, K: allow},
		{Code: ret, K: deny},
	}
	encoded, err := binary.Append(nil, binary.NativeEndian, program)
	return encoded, err == nil
}

func isolateExecutor(payload *exec.Cmd, workspace *os.File, directory string, review *reviewCopy, job assignment, cancelled func() bool) (*exec.Cmd, func()) {
	return isolateExecutorScratch(payload, workspace, directory, review, "", job, cancelled)
}

// isolateExecutorScratch additionally binds a private request directory for
// the common test runner (M140.40) at /scratch for CODE and HELPER shells.
// Only request files cross it; tests run outside this sandbox.
func isolateExecutorScratch(payload *exec.Cmd, workspace *os.File, directory string, review *reviewCopy, testScratch string, job assignment, cancelled func() bool) (*exec.Cmd, func()) {
	filter, supported := offlineExecutorFilter()
	if !supported || os.Geteuid() == 0 || payload == nil || !filepath.IsAbs(payload.Path) || len(payload.Args) == 0 {
		return nil, nil
	}
	target, err := filepath.EvalSymlinks(payload.Path)
	if err != nil || !within("/usr/bin", target) {
		return nil, nil
	}
	paths, err := installedRunnerPaths()
	if err != nil {
		return nil, nil
	}
	args := []string{"--no-new-privs", paths.bwrap, "--unshare-all", "--unshare-user", "--unshare-net", "--unshare-pid",
		"--disable-userns", "--die-with-parent", "--cap-drop", "ALL",
		"--clearenv", "--setenv", "HOME", "/tmp", "--setenv", "TMPDIR", "/tmp", "--setenv", "LANG", "C.UTF-8",
		"--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
		"--proc", "/proc", "--dev", "/dev", "--size", "4294967296", "--tmpfs", "/tmp"}
	for _, path := range []string{"/usr/bin", "/usr/lib", "/usr/lib64", "/usr/share"} {
		if !missing(path) {
			args = append(args, "--ro-bind", path, path)
		}
	}
	args, err = paths.mountTools(args, "/usr/bin:/bin")
	if err != nil {
		return nil, nil
	}
	var files []*os.File
	type mountPoint struct {
		path string
		id   fileIdentity
	}
	var created []mountPoint
	cleanup := func() {
		for _, file := range files {
			file.Close()
		}
		for _, point := range created {
			emptyRevisionAdmin(point.path, point.id)
		}
	}
	ready := false
	defer func() {
		if !ready {
			cleanup()
		}
	}()
	bind := func(source, dest, mode string) bool {
		file, err := os.OpenFile(source, openPath|syscall.O_NOFOLLOW, 0)
		if err != nil {
			return false
		}
		info, err := file.Stat()
		if err != nil || (!info.IsDir() && !info.Mode().IsRegular()) {
			file.Close()
			return false
		}
		args = append(args, mode, strconv.Itoa(3+len(files)), dest)
		files = append(files, file)
		return true
	}

	cwd := "/workspace"
	source := descriptorPath(workspace) + "/"
	if review != nil {
		cwd = "/review/candidate"
		export := filepath.Dir(directory)
		if !developmentMountsSafe([]string{export, review.scratch}) ||
			!bind(export, "/review", "--ro-bind-fd") || !bind(review.scratch, "/scratch", "--bind-fd") {
			return nil, nil
		}
		args = append(args, "--setenv", "HOME", "/scratch", "--setenv", "TMPDIR", "/scratch")
	} else {
		pinned, err := os.Readlink(descriptorPath(workspace))
		if err != nil || pinned != job.Directory {
			return nil, nil
		}
		stop := time.Now().Add(15 * time.Second)
		if !developmentMountsSafe([]string{job.Directory}) ||
			!developmentSourceSafe(source, true, func() bool { return cancelled() || time.Now().After(stop) }) {
			return nil, nil
		}
		mode := "--ro-bind-fd"
		if job.Type == "CODE" {
			mode = "--bind-fd"
		}
		if !bind(source, cwd, mode) {
			return nil, nil
		}
		if job.Type == "CODE" {
			for _, name := range []string{".git", ".codex", ".agents", ".claude"} {
				path := filepath.Join(source, name)
				if name != ".git" && missing(path) {
					if os.Mkdir(path, 0700) != nil {
						return nil, nil
					}
					id, ok := identity(path)
					if !ok {
						return nil, nil
					}
					created = append(created, mountPoint{path, id})
				}
				if !bind(path, filepath.Join(cwd, name), "--ro-bind-fd") {
					return nil, nil
				}
			}
			common := filepath.Join(job.Worktree.Repository, ".git")
			// The linked worktree's immutable .git file references this path.
			for _, reserved := range []string{"/usr", "/bin", "/lib", "/lib64", "/proc", "/dev", cwd} {
				if within(reserved, common) {
					return nil, nil
				}
			}
			if !developmentMountsSafe([]string{common}) || !bind(common, common, "--ro-bind-fd") {
				return nil, nil
			}
		}
		if testScratch != "" {
			if !developmentMountsSafe([]string{testScratch}) || !bind(testScratch, "/scratch", "--bind-fd") {
				return nil, nil
			}
			args = append(args, "--setenv", "TMPDIR", "/scratch")
		}
	}

	command := func(ctx context.Context, path string, arguments ...string) (*exec.Cmd, error) {
		reader, writer, err := os.Pipe()
		if err != nil {
			return nil, err
		}
		if _, err := writer.Write(filter); err != nil {
			writer.Close()
			reader.Close()
			return nil, err
		}
		writer.Close()
		flags := append(append([]string{}, args...), "--remount-ro", "/", "--chdir", cwd,
			"--seccomp", strconv.Itoa(3+len(files)), "--", "/bin/sh", "-ec",
			// The payload must never inherit mount sources outside its namespace.
			`exec 3<&- 4<&- 5<&- 6<&- 7<&- 8<&- 9<&-; exec "$@"`, "roadmapper-executor", path)
		cmd := exec.CommandContext(ctx, "/usr/bin/setpriv", append(flags, arguments...)...)
		cmd.Dir = "/"
		cmd.Env = []string{"PATH=/usr/bin:/bin", "LANG=C.UTF-8"}
		cmd.ExtraFiles = append(append([]*os.File{}, files...), reader)
		return cmd, nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	namespaces := []string{"pid", "net", "mnt", "user", "ipc", "uts"}
	probeArgs := []string{"-ec", `
for ns in pid net mnt user ipc uts; do
  [ "$(readlink /proc/self/ns/$ns)" != "$1" ]
  shift
done
grep -Eq '^NoNewPrivs:[[:blank:]]+1$' /proc/self/status
grep -Eq '^CapEff:[[:blank:]]+0+$' /proc/self/status
test ! -e /run/credentials
test ! -w /
test -r .
test -x .
file=$(mktemp "$TMPDIR/.check.XXXXXXXX")
rm -- "$file"
case "$1" in
  CODE)
    test -w .
    for entry in .git .codex .agents .claude; do test ! -w "$entry"; done ;;
  *) test ! -w . ;;
esac
` + review.checkpointMountProbe(), "roadmapper-sandbox"}
	for _, ns := range namespaces {
		id, err := os.Readlink("/proc/self/ns/" + ns)
		if err != nil {
			return nil, nil
		}
		probeArgs = append(probeArgs, id)
	}
	probe, err := command(ctx, "/bin/sh", append(probeArgs, job.Type)...)
	if err != nil {
		return nil, nil
	}
	err = probe.Run()
	probe.ExtraFiles[len(files)].Close()
	if err != nil || cancelled() {
		return nil, nil
	}
	cmd, err := command(context.Background(), target, payload.Args[1:]...)
	if err != nil {
		return nil, nil
	}
	if payload.Stdout != nil {
		// Force os/exec to use a pipe even when the adapter supplies a file.
		cmd.Stdout = struct{ io.Writer }{payload.Stdout}
	}
	files = append(files, cmd.ExtraFiles[len(files)])
	ready = true
	return cmd, cleanup
}
