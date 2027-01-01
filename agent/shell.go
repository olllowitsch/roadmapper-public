package main

import (
	"fmt"
	"os"
	"os/exec"
	"strings"
	"sync"
	"syscall"
	"time"
)

const outputLimit = 256 * 1024

type limitedOutput struct {
	mu        sync.Mutex
	size      int
	truncated bool
	capture   func([]byte)
}

func (out *limitedOutput) Write(p []byte) (int, error) {
	out.mu.Lock()
	defer out.mu.Unlock()
	length := min(len(p), outputLimit-out.size)
	if length > 0 && out.capture != nil {
		out.capture(p[:length])
	}
	out.size += length
	out.truncated = out.truncated || length < len(p)
	return len(p), nil
}

type jobResult struct {
	OllamaPreflight      string              `json:"ollama_preflight,omitempty"`
	OllamaDetail         string              `json:"ollama_detail,omitempty"`
	ExecutionPreflight   string              `json:"execution_preflight,omitempty"`
	ClaudePreflight      string              `json:"claude_preflight,omitempty"`
	TestPreflight        string              `json:"test_preflight,omitempty"`
	PackageCommands      []packageCommand    `json:"package_commands,omitempty"`
	ReviewDiagnostics    []reviewDiagnostic  `json:"review_diagnostics,omitempty"`
	AdministrativeDetail string              `json:"administrative_detail,omitempty"`
	StrictReview         *strictReviewReport `json:"strict_review,omitempty"`
	CodexFinishedAt      string              `json:"codex_finished_at,omitempty"`
	OutputCount          *int                `json:"final_sequence,omitempty"`
	FinishedAt           string              `json:"finished_at"`
	ExitCode             *int                `json:"exit_code"`
	Failure              *string             `json:"failure"`
	Stdout               []byte              `json:"stdout"`
	Stderr               []byte              `json:"stderr"`
	StdoutTruncated      bool                `json:"stdout_truncated"`
	StderrTruncated      bool                `json:"stderr_truncated"`
	Usage                map[string]int64    `json:"usage,omitempty"` // legacy journal
	UsageEvents          []usageEvent        `json:"usage_events,omitempty"`
	TurnEvidence         *turnEvidence       `json:"turn_evidence,omitempty"`
	SessionID            string              `json:"session_id,omitempty"`
	Result               string              `json:"result,omitempty"`
	CodeCandidate        string              `json:"code_candidate,omitempty"`
	ReviewCandidate      string              `json:"review_candidate,omitempty"`
	Cancelled            bool                `json:"cancelled,omitempty"`
	LaunchID             string              `json:"launch_id,omitempty"`
}

func stamp() string {
	return time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
}

func jobFailure(reason string) *jobResult {
	return &jobResult{FinishedAt: stamp(), Failure: &reason, Stdout: []byte{}, Stderr: []byte{}}
}

func shell(workspace *os.File, prompt string, cancelled func() bool, started func(int), capture func(string, []byte)) *jobResult {
	cmd := exec.Command("/bin/sh", "-c", "umask 077; exec /bin/sh -s")
	// The child changes directory before exec closes the pinned directory fd.
	cmd.Dir = fmt.Sprintf("/proc/self/fd/%d", workspace.Fd())
	cmd.Env = []string{"PATH=/usr/bin:/bin", "HOME=/tmp", "TMPDIR=/tmp", "LANG=C"}
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true, Pdeathsig: syscall.SIGKILL}
	cmd.Stdin = strings.NewReader(prompt + "\n")
	stdout := limitedOutput{capture: func(data []byte) { capture("stdout", data) }}
	stderr := limitedOutput{capture: func(data []byte) { capture("stderr", data) }}
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	process := runProcess(cmd, cancelled, started)
	if !process.confirmed {
		return nil
	}
	if process.code == nil && !process.cancelled {
		return jobFailure("sandbox_start_failed")
	}
	return &jobResult{
		FinishedAt: stamp(), ExitCode: process.code, Cancelled: process.cancelled,
		StdoutTruncated: stdout.truncated, StderrTruncated: stderr.truncated,
	}
}
