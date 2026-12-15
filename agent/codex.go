package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"
)

const codexResultLimit = 128 * 1024

// Parse the small control events independently of the live stdout capture limit.
type codexOutput struct {
	limitedOutput
	line      []byte
	discard   bool
	session   string
	completed bool
	failed    bool
	invalid   bool
}

func (out *codexOutput) Write(p []byte) (int, error) {
	out.limitedOutput.Write(p)
	size := len(p)
	for len(p) > 0 {
		part, rest, newline := bytes.Cut(p, []byte{'\n'})
		if !out.discard {
			if len(out.line)+len(part) <= 16*1024 {
				out.line = append(out.line, part...)
			} else {
				out.discard = true
			}
		}
		if newline {
			if !out.discard {
				out.event()
			}
			out.line = out.line[:0]
			out.discard = false
		}
		p = rest
	}
	return size, nil
}

func (out *codexOutput) event() {
	var event struct {
		Type     string `json:"type"`
		ThreadID string `json:"thread_id"`
	}
	if json.Unmarshal(out.line, &event) != nil {
		return
	}
	switch event.Type {
	case "thread.started":
		if !uuidPattern.MatchString(event.ThreadID) || out.session != "" {
			out.invalid = true
		} else {
			out.session = strings.ToLower(event.ThreadID)
		}
	case "turn.completed":
		out.completed = true
	case "turn.failed":
		out.failed = true
	}
}

func runCodex(workspace *os.File, dir, home string, job assignment, cancelled func() bool, started func(int), capture func(string, []byte)) (result *jobResult) {
	profile, policy, ok := codexPolicy(job)
	if !ok {
		return jobFailure("codex_profile_unsupported")
	}
	development := profile == "development"
	if err := os.Mkdir(home, 0o700); err != nil && !errors.Is(err, os.ErrExist) {
		return jobFailure("sandbox_start_failed")
	}
	if !validCodexHome(home) {
		return jobFailure("sandbox_start_failed")
	}
	binary, _ := findCodex()
	if binary == "" {
		return jobFailure("sandbox_start_failed")
	}
	directory := descriptorPath(workspace)
	env := codexEnv(home)
	scratch, spool := "", filepath.Dir(dir)
	if development {
		var err error
		scratch, err = developmentScratch(workspace, job, cancelled)
		if cancelled() {
			if err == nil {
				_ = os.RemoveAll(scratch)
			}
			return &jobResult{FinishedAt: stamp(), Cancelled: true}
		}
		if err != nil {
			return jobFailure("codex_profile_unsupported")
		}
		defer func() {
			if result != nil && os.RemoveAll(scratch) != nil {
				result = nil // Leave recovery unresolved if cleanup could not be confirmed.
			}
		}()
		policy = developmentJobPolicy(job, scratch, spool)
	}
	lastMessage := filepath.Join(dir, "codex-last-message")
	args := append([]string{"exec", "--json", "--color", "never"}, policy...)
	instructions := "Analyze only the assigned workspace (the current working directory). Use read-only inspection. " +
		"Do not alter files, inspect credentials, or access other workspaces. End with a concise result summary.\n\n"
	if job.Type == "CODE" {
		instructions = "Implement the task only in the assigned revision worktree (the current working directory). " +
			"Keep modifications in that worktree. Leave the main branch and checkout untouched. " +
			"Do not access other repositories, inspect credentials, push, merge, or change the sandbox or approval policy. " +
			"End with a concise summary of the outcome and verification.\n\n" +
			"Checkpoint definition (JSON):\n" + string(job.Definition) + "\n\n"
	} else if job.Type == "REVIEW" {
		instructions = "Review the current candidate only in the assigned revision worktree. " +
			"Use the prepared review instructions in the checkpoint definition and report findings with supporting evidence. " +
			"Do not modify files, inspect credentials, access other workspaces, or change the sandbox or approval policy. " +
			"Leave acceptance to the operator. End with a concise review summary.\n\n" +
			"Checkpoint definition (JSON):\n" + string(job.Definition) + "\n\n"
	}
	if job.Test != nil {
		instructions += "A separate test stage is configured and requires its own authorization after successful Codex execution. Report checks requiring that stage as pending. Keep all commands within the assigned sandbox.\n\n"
	} else if profile == "isolated-tests" {
		instructions += "The isolated test stage is blocked (unsupported). Report any checks that require it as unverified. Keep all commands within the assigned sandbox.\n\n"
	}
	if development {
		instructions += "Run and repeat builds and functional tests within this job. Use private loopback and Unix sockets and keep disposable test files and database clusters under /tmp. " +
			"The managed browser bundle is at " + developmentBrowser + " and PostgreSQL 16 binaries are at /usr/lib/postgresql/16/bin. " +
			"Use npm normally and keep caches and private sockets under your job's TMPDIR. " +
			"Report any checks you could not run.\n\n"
		args = append(args, "--ephemeral")
	}
	args = append(args, "--output-last-message", lastMessage)
	if job.Model != "" {
		args = append(args, "--model", job.Model)
	}
	if job.Reasoning != "" {
		args = append(args, "-c", fmt.Sprintf("model_reasoning_effort=%q", job.Reasoning))
	}
	if job.Resume != "" {
		args = append(args, "resume", job.Resume)
	}
	if profile != "" {
		if cancelled() {
			return &jobResult{FinishedAt: stamp(), Cancelled: true}
		}
		failure := checkCodexConfig(binary, directory, env, policy, job, scratch, spool)
		if cancelled() {
			return &jobResult{FinishedAt: stamp(), Cancelled: true}
		}
		if failure != "" {
			return jobFailure(failure)
		}
	}
	if development {
		marker := filepath.Join(dir, "development-canary")
		if os.WriteFile(marker, []byte("synthetic canary\n"), 0o600) != nil {
			return jobFailure("sandbox_start_failed")
		}
		defer os.Remove(marker)
		sandboxOK := checkDevelopmentSandbox(binary, directory, env, policy, marker)
		if cancelled() {
			return &jobResult{FinishedAt: stamp(), Cancelled: true}
		}
		if !sandboxOK {
			log.Print("Development sandbox preflight failed. Check the private PID namespace and spool isolation.")
			return jobFailure("sandbox_start_failed")
		}
	}
	cmd := exec.Command(binary, append(args, "-")...)
	cmd.Dir, cmd.Env = directory, env
	if development {
		cmd.WaitDelay = time.Second
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true, Pdeathsig: syscall.SIGKILL}
	cmd.Stdin = strings.NewReader(
		instructions + "Selected project context (JSON document array):\n" + string(job.Context) + "\n\nTask:\n" + job.Prompt + "\n")
	stdout := codexOutput{limitedOutput: limitedOutput{capture: func(data []byte) { capture("stdout", data) }}}
	stderr := limitedOutput{capture: func(data []byte) { capture("stderr", data) }}
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	if profile != "" {
		evidence := codexExecutionEvidence(profile, policy, job)
		stderr.size = len(evidence)
		notify := started
		started = func(pid int) {
			notify(pid)
			capture("stderr", evidence)
		}
	}
	stop := cancelled
	if development {
		deadline := time.Now().Add(developmentTimeout)
		stop = func() bool { return cancelled() || time.Now().After(deadline) }
	}
	process := runProcessMode(cmd, stop, started, development)
	if development && process.cancelled && !cancelled() {
		process.cancelled = false
		code := 124
		process.code = &code
		stderr.Write([]byte("Development execution timed out.\n"))
	}
	if !process.confirmed {
		return nil
	}
	if process.code == nil {
		if process.cancelled {
			return &jobResult{FinishedAt: stamp(), Cancelled: true}
		}
		return jobFailure("sandbox_start_failed")
	}
	if len(stdout.line) > 0 && !stdout.discard {
		stdout.event()
	}
	result = &jobResult{
		FinishedAt: stamp(), ExitCode: process.code, Cancelled: process.cancelled,
		StdoutTruncated: stdout.truncated, StderrTruncated: stderr.truncated,
	}
	if job.Test != nil {
		result.CodexFinishedAt = process.exitedAt
	}
	if !stdout.invalid {
		result.SessionID = stdout.session
	}
	if !process.cancelled && job.Resume != "" && result.SessionID != job.Resume {
		failure := "codex_session_unavailable"
		result.Failure = &failure
		return result
	}
	if *process.code == 0 {
		message, err := readFile(lastMessage, codexResultLimit, nil)
		if stdout.completed && !stdout.failed && result.SessionID != "" && err == nil &&
			utf8.Valid(message) && !bytes.ContainsRune(message, '\x00') && strings.TrimSpace(string(message)) != "" {
			result.Result = string(message)
		} else if !process.cancelled {
			failure := "codex_protocol_error"
			result.Failure = &failure
		}
	}
	return result
}
