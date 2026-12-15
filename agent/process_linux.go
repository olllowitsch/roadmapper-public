package main

import (
	"errors"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const processPoll = 100 * time.Millisecond
const waitAll = 0x40000000 // Linux __WALL, also wait for clone children.

func enableSubreaper() error {
	const setChildSubreaper = 36
	_, _, errno := syscall.Syscall6(syscall.SYS_PRCTL, setChildSubreaper, 1, 0, 0, 0, 0)
	if errno != 0 {
		return errno
	}
	return nil
}

// The supervisor has no children unrelated to this execution. A child in a
// separate session is still adopted here when its parent exits.
func signalChildren() bool {
	signalled := false
	threads, _ := os.ReadDir("/proc/self/task")
	for _, thread := range threads {
		children, _ := os.ReadFile(filepath.Join("/proc/self/task", thread.Name(), "children"))
		for _, child := range strings.Fields(string(children)) {
			pid, err := strconv.Atoi(child)
			if err != nil || pid <= 1 {
				continue
			}
			process, err := os.FindProcess(pid)
			if err != nil {
				continue
			}
			// Refuse numeric-PID signalling. Check parentage after opening
			// the pidfd, then signal only through that same process handle.
			if process.WithHandle(func(uintptr) {}) == nil && isLiveChild(pid) && process.Kill() == nil {
				signalled = true
			}
			_ = process.Release()
		}
	}
	return signalled
}

func isLiveChild(pid int) bool {
	fields, err := processStat(pid)
	return err == nil && fields[0] != "Z" && fields[0] != "X" && fields[1] == strconv.Itoa(os.Getpid())
}

type processResult struct {
	exitedAt  string
	code      *int
	cancelled bool
	confirmed bool
}

func runProcess(cmd *exec.Cmd, cancelled func() bool, started func(int)) processResult {
	return runProcessMode(cmd, cancelled, started, false)
}

func runProcessMode(cmd *exec.Cmd, cancelled func() bool, started func(int), cleanupOnExit bool) processResult {
	if cancelled() {
		return processResult{cancelled: true, confirmed: true}
	}
	// Pdeathsig follows the OS thread that starts the executor.
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	if cmd.Start() != nil {
		return processResult{confirmed: true}
	}
	started(cmd.Process.Pid)

	waited := make(chan error, 1)
	go func() { waited <- cmd.Wait() }()
	ticker := time.NewTicker(processPoll)
	defer ticker.Stop()
	var root syscall.WaitStatus
	var exitedAt string
	var rootWaited, signalled, killed bool
	for {
		select {
		case err := <-waited:
			var exit *exec.ExitError
			if cmd.ProcessState == nil || (err != nil && !errors.As(err, &exit) &&
				!(cleanupOnExit && errors.Is(err, exec.ErrWaitDelay))) {
				return processResult{}
			}
			status, ok := cmd.ProcessState.Sys().(syscall.WaitStatus)
			if !ok || (!status.Exited() && !status.Signaled()) {
				return processResult{}
			}
			root, rootWaited, exitedAt = status, true, stamp()
			killed = root.Signaled() && root.Signal() == syscall.SIGKILL
		case <-ticker.C:
		}
		if rootWaited {
			for {
				var status syscall.WaitStatus
				pid, err := syscall.Wait4(-1, &status, syscall.WNOHANG|waitAll, nil)
				if errors.Is(err, syscall.ECHILD) {
					code := root.ExitStatus()
					if root.Signaled() {
						code = 128 + int(root.Signal())
					}
					return processResult{exitedAt: exitedAt, code: &code, cancelled: signalled && killed, confirmed: true}
				}
				if errors.Is(err, syscall.EINTR) {
					continue
				}
				if err != nil {
					return processResult{}
				}
				if pid == 0 {
					break
				}
				killed = killed || (status.Signaled() && status.Signal() == syscall.SIGKILL)
			}
		}
		if cancelled() {
			signalled = signalChildren() || signalled
		} else if cleanupOnExit && rootWaited {
			signalChildren()
		}
	}
}

func (a jobAgent) startSupervisor(dir string, job assignment, done chan struct{}) bool {
	open := a.spool.openWorkspace
	if job.Type == "HELPER" {
		open = a.spool.openHelperWorkspace
	}
	workspace, err := open(job.Directory)
	if workspace != nil {
		defer workspace.Close()
	}
	if err != nil || (job.Worktree != nil && !verifyCodeWorktree(a.spool.root.Name(), workspace, job)) {
		switch {
		case errors.Is(err, errSymlinkDirectory):
			log.Print("Job workspace path contains a symlink; save the canonical directory on the assigned agent")
		case errors.Is(err, errWorkspaceSpelling):
			log.Print("Job workspace path is relative or has unsupported segments; save its absolute canonical directory")
		}
		zero := 0
		result := jobFailure("workspace_unavailable")
		result.OutputCount = &zero
		close(done)
		return saveRecord(dir, "result.json", result) == nil
	}
	if saveRecord(dir, "spawn.json", true) != nil {
		return false
	}
	cmd := workspaceSupervisorCommand(dir, workspace)
	if cmd.Start() != nil {
		zero := 0
		result := jobFailure("sandbox_start_failed")
		result.OutputCount = &zero
		close(done)
		return saveRecord(dir, "result.json", result) == nil
	}
	go func() {
		if cmd.Wait() != nil {
			log.Print("Job supervisor stopped without a confirmed result; retained in spool")
		}
		close(done)
	}()
	return true
}

func workspaceSupervisorCommand(dir string, workspace *os.File) *exec.Cmd {
	cmd := exec.Command("/proc/self/exe", "--supervise-helper", dir)
	cmd.Env = []string{"PATH=" + os.Getenv("PATH")}
	// Pass the exact descriptor checked by the agent as fd 3.
	cmd.ExtraFiles = []*os.File{workspace}
	return cmd
}

func supervise(dir string) error {
	if os.Geteuid() == 0 {
		return errors.New("Job requires an unprivileged supervisor")
	}
	workspace := os.NewFile(3, "workspace")
	defer workspace.Close()
	syscall.CloseOnExec(3)
	if info, err := workspace.Stat(); err != nil || !info.IsDir() {
		return errors.New("invalid Job workspace descriptor")
	}
	var job assignment
	var launch string
	var spawn bool
	if loadRecord(dir, "order.json", &job) != nil || !job.valid() || filepath.Base(dir) != job.ID ||
		loadRecord(dir, "launch.json", &launch) != nil || launch == "" ||
		loadRecord(dir, "spawn.json", &spawn) != nil || !spawn {
		return errors.New("incomplete Job supervisor order")
	}
	if err := os.Mkdir(filepath.Join(dir, "supervisor"), 0o700); err != nil {
		return err
	}
	if err := syncDirectory(dir); err != nil {
		return err
	}
	if err := enableSubreaper(); err != nil {
		return err
	}
	capture := captureOutput{dir: dir}
	var started string
	var startError error
	onStart := func(pid int) {
		started = stamp()
		identity := executionProcess{
			BootID: bootID(), Launch: launch, StartedAt: started,
			Supervisor: identifyProcess(os.Getpid()), Executor: identifyProcess(pid),
			Group: serviceGroup(),
		}
		if identity.valid(launch, started) {
			if err := saveRecord(dir, "process.json", identity); err != nil {
				log.Print("Job process identity could not be recorded")
			}
		}
		startError = saveRecord(dir, "start.json", started)
	}
	cancelled := func() bool { return cancelRecorded(dir, job) }
	var result *jobResult
	if job.Executor == "codex" {
		result = runCodex(workspace, dir, filepath.Join(filepath.Dir(dir), "codex"), job, cancelled, onStart, capture.write)
	} else {
		result = shell(workspace, job.Prompt, cancelled, onStart, capture.write)
	}
	if result == nil || capture.err != nil || startError != nil {
		return errors.New("Job state or capture is unresolved")
	}
	if result.FinishedAt < started {
		result.FinishedAt = started
	}
	if result.Cancelled {
		result.LaunchID = launch
	}
	result.OutputCount = &capture.count
	if job.Test != nil {
		if result.CodexFinishedAt != "" {
			result.CodexFinishedAt = max(started, result.CodexFinishedAt)
		}
		reason := "codex_unsuccessful"
		switch {
		case result.Cancelled || cancelled():
			reason = "cancelled"
		case result.ExitCode != nil && *result.ExitCode == 0 && result.Failure == nil:
			if err := saveRecord(dir, "codex-result.json", result); err != nil {
				return err
			}
			reason = runIsolatedTest(workspace, dir, job.Test.Plan, launch, cancelled)
			if reason == "" {
				return errors.New("Isolated test process tree exit is unresolved")
			}
		}
		if err := saveRecord(dir, "test-result.json", reason); err != nil {
			return err
		}
		result.FinishedAt = max(result.FinishedAt, stamp())
	}
	return saveRecord(dir, "result.json", result)
}
