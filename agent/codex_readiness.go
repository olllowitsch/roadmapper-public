package main

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"strconv"
	"sync"
	"syscall"
	"time"
)

const codexPath = "/usr/local/bin:/usr/bin:/bin"
const codexProbeInterval = time.Minute
const codexProbeLifetime = 2 * time.Minute
const codexRunLifetime = 15 * time.Minute

type codexReadiness struct {
	Status        string    `json:"status"`
	UID           int       `json:"uid"`
	Account       string    `json:"account,omitempty"`
	Home          string    `json:"home"`
	AlternateHome string    `json:"alternate_home,omitempty"`
	AgeMillis     int64     `json:"age_ms"`
	Run           *codexRun `json:"run,omitempty"`
}

type codexRun struct {
	Status    string `json:"status"`
	AgeMillis int64  `json:"age_ms"`
}

type codexEvidence struct {
	mu          sync.Mutex
	finished    time.Time
	status      string
	invalidated time.Time
}

func (e *codexEvidence) record(result jobResult) {
	if e == nil || result.Cancelled {
		return
	}
	finished, err := time.Parse(time.RFC3339Nano, result.FinishedAt)
	if err != nil || finished.After(time.Now()) {
		return
	}
	status := "execution_failed"
	if result.ExitCode != nil && *result.ExitCode == 0 && result.Failure == nil &&
		result.SessionID != "" && result.Result != "" {
		status = "succeeded"
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if finished.After(e.finished) || (finished.Equal(e.finished) && status == "execution_failed") {
		e.finished, e.status = finished, status
	}
}

func (e *codexEvidence) observe(status string, at time.Time) {
	if status != "login_present" {
		e.mu.Lock()
		defer e.mu.Unlock()
		e.invalidated = at
	}
}

func (e *codexEvidence) latest(now time.Time) *codexRun {
	e.mu.Lock()
	defer e.mu.Unlock()
	age := now.Sub(e.finished)
	if e.finished.IsZero() || age < 0 || age >= codexRunLifetime ||
		(e.status == "succeeded" && !e.finished.After(e.invalidated)) {
		return nil
	}
	return &codexRun{Status: e.status, AgeMillis: age.Milliseconds()}
}

func validCodexHome(home string) bool {
	info, err := os.Lstat(home)
	return err == nil && info.IsDir() && info.Mode().Perm() == 0o700 &&
		info.Sys().(*syscall.Stat_t).Uid == uint32(os.Geteuid())
}

func codexEnv(home string) []string {
	return []string{"PATH=" + codexPath, "HOME=" + home, "CODEX_HOME=" + home, "TMPDIR=/tmp", "LANG=C.UTF-8"}
}

// The supervisor resolves the executable on the service PATH. Codex
// itself receives the reduced environment below, as it does for jobs.
func findCodex() (string, bool) {
	path, err := exec.LookPath("codex")
	if err != nil {
		return "", errors.Is(err, exec.ErrNotFound)
	}
	path, err = filepath.Abs(path)
	if err != nil {
		return "", false
	}
	return path, false
}

// Recognize one fixed line without retaining subprocess output. Some CLI
// versions print authentication details when login status succeeds.
type notLoggedInLine struct {
	matched bool
	length  int
}

const notLoggedIn = "Not logged in"

func (line *notLoggedInLine) Write(data []byte) (int, error) {
	for _, b := range data {
		switch {
		case b == '\n':
			line.matched = line.matched || line.length == len(notLoggedIn)
			line.length = 0
		case line.length >= 0 && line.length < len(notLoggedIn) && b == notLoggedIn[line.length]:
			line.length++
		default:
			line.length = -1
		}
	}
	return len(data), nil
}

func (line notLoggedInLine) found() bool { return line.matched || line.length == len(notLoggedIn) }

func probeCodex(ctx context.Context, home, binary string, missing bool) string {
	return probeCodexIn(ctx, home, home, binary, missing)
}

func probeCodexIn(ctx context.Context, home, directory, binary string, missing bool) string {
	switch {
	case binary == "" && missing:
		return "cli_missing"
	case binary == "":
		return "probe_failed"
	}
	if _, err := os.Lstat(home); errors.Is(err, os.ErrNotExist) {
		// Jobs create this private directory on first use.
		return "not_logged_in"
	}
	if !validCodexHome(home) {
		return "home_invalid"
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, binary, "login", "status")
	cmd.Env, cmd.Dir = codexEnv(home), directory
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
	cmd.WaitDelay = time.Second
	var stdout, stderr notLoggedInLine
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	err := cmd.Run()
	var exit *exec.ExitError
	switch {
	case ctx.Err() != nil:
		return "probe_failed"
	case err == nil:
		return "login_present"
	case errors.As(err, &exit) && exit.ExitCode() == 1 && (stdout.found() || stderr.found()):
		return "not_logged_in"
	default:
		return "probe_failed"
	}
}

type codexSample struct {
	report codexReadiness
	at     time.Time
}

func monitorCodex(ctx context.Context, spool string, evidence *codexEvidence, publish func(codexSample)) {
	home := filepath.Join(spool, "codex")
	report := codexReadiness{UID: os.Geteuid(), Home: home}
	if account, err := user.LookupId(strconv.Itoa(report.UID)); err == nil {
		report.Account = account.Username
		if filepath.IsAbs(account.HomeDir) {
			report.AlternateHome = filepath.Join(account.HomeDir, ".codex")
		}
	}
	if serviceHome := os.Getenv("HOME"); filepath.IsAbs(serviceHome) {
		report.AlternateHome = filepath.Join(serviceHome, ".codex")
	}
	if alternate := filepath.Clean(os.Getenv("CODEX_HOME")); filepath.IsAbs(alternate) && alternate != home {
		report.AlternateHome = alternate
	}
	if report.AlternateHome == home {
		report.AlternateHome = ""
	}
	ticker := time.NewTicker(codexProbeInterval)
	defer ticker.Stop()
	for ctx.Err() == nil {
		binary, missing := findCodex()
		report.Status = probeCodex(ctx, home, binary, missing)
		at := time.Now()
		evidence.observe(report.Status, at)
		publish(codexSample{report, at})
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}
