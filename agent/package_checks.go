package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"slices"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"
)

// M10.40: deterministic package check contract. The model declares one
// structured check per authorized case in its final receipt (version 2).
// The agent alone executes each declared command in the job's verified CLI
// sandbox, observes the exit status and computes the Git candidate before and
// after it. No marker format, snapshot script or free-text interpretation is
// involved. Missing, unauthorized or ambiguous checks are never executed.

const (
	packageCheckBytes   = 4096
	packageCheckTimeout = 10 * time.Minute
	packageCheckBudget  = 30 * time.Minute
	packageCheckOutput  = 8 * 1024
)

type packageCheck struct{ ID, Command string }

// Select the declared checks for authorized IDs in the released order.
// Any unauthorized, duplicate or malformed entry rejects the whole set.
func (pkg codePackage) declaredChecks(job assignment, message string) ([]packageCheck, string) {
	var report struct {
		Version int `json:"version"`
		Checks  []struct {
			ID      *string `json:"id"`
			Command *string `json:"command"`
		} `json:"checks"`
	}
	if json.Unmarshal([]byte(message), &report) != nil || report.Version != 2 || report.Checks == nil {
		return nil, "final receipt declares no version 2 checks"
	}
	ids := pkg.commandIDs(job)
	declared := map[string]string{}
	for _, check := range report.Checks {
		if check.ID == nil || check.Command == nil {
			return nil, "a declared check lacks id or command"
		}
		id, command := *check.ID, *check.Command
		if !slices.Contains(ids, id) {
			return nil, fmt.Sprintf("check %q is not authorized by the package contract", id)
		}
		if _, dup := declared[id]; dup {
			return nil, fmt.Sprintf("check %q is declared more than once", id)
		}
		if strings.TrimSpace(command) == "" || len(command) > packageCheckBytes || !utf8.ValidString(command) || strings.ContainsRune(command, '\x00') {
			return nil, fmt.Sprintf("check %q has an empty, oversized or invalid command", id)
		}
		declared[id] = command
	}
	var checks []packageCheck
	for _, id := range ids {
		if command, ok := declared[id]; ok {
			checks = append(checks, packageCheck{id, command})
		}
	}
	return checks, ""
}

type packageCheckRunner struct {
	// run executes one command under the job's sandbox and returns its exit status.
	run     func(ctx context.Context, command string, output io.Writer) (int, error)
	observe func() string
	stop    func() bool
	log     io.Writer
}

func checkExit(state *os.ProcessState, err error, ctx context.Context) int {
	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return 124
	}
	if state == nil {
		return 125
	}
	if status, ok := state.Sys().(syscall.WaitStatus); ok && status.Signaled() {
		return 128 + int(status.Signal())
	}
	if code := state.ExitCode(); code >= 0 && code <= 255 {
		return code
	}
	return 125
}

// Execute declared checks sequentially and bind each record to the
// candidate observed immediately before and after it.
func (pkg codePackage) execute(checks []packageCheck, r packageCheckRunner) []packageCommand {
	deadline := time.Now().Add(packageCheckBudget)
	var commands []packageCommand
	for _, check := range checks {
		if r.stop() {
			fmt.Fprintf(r.log, "Agent package checks stopped before %s.\n", check.ID)
			break
		}
		remaining := time.Until(deadline)
		if remaining <= 0 {
			fmt.Fprintf(r.log, "Agent package check budget exhausted before %s.\n", check.ID)
			break
		}
		start := r.observe()
		output := &cappedWriter{limit: packageCheckOutput}
		ctx, cancel := context.WithTimeout(context.Background(), min(remaining, packageCheckTimeout))
		code, err := r.run(ctx, check.Command, output)
		cancel()
		end := r.observe()
		expected := 0
		record := packageCommand{ID: check.ID, Command: check.Command, ExitCode: code, Runner: "agent",
			Package: pkg.ID, PlanHash: pkg.PlanHash, Start: start, End: end, Expected: &expected}
		if start != "" && start == end && err == nil {
			candidate := start
			record.Candidate = &candidate
		}
		commands = append(commands, record)
		fmt.Fprintf(r.log, "Agent package check %s · exit=%d expected=0 start=%s end=%s\n", check.ID, code, orNone(start), orNone(end))
		if err != nil {
			fmt.Fprintf(r.log, "Agent package check %s could not run in the sandbox.\n", check.ID)
		}
		_, _ = r.log.Write(output.Bytes())
	}
	if data, err := json.Marshal(commands); err != nil || len(data) > 96*1024 {
		fmt.Fprintln(r.log, "Agent package check evidence exceeds 96 KiB. No commands recorded.")
		return nil
	}
	return commands
}

func orNone(value string) string {
	if value == "" {
		return "unavailable"
	}
	return value
}

type cappedWriter struct {
	data      []byte
	limit     int
	truncated bool
}

func (w *cappedWriter) Write(p []byte) (int, error) {
	if room := w.limit - len(w.data); room > 0 {
		w.data = append(w.data, p[:min(room, len(p))]...)
	}
	if len(w.data) >= w.limit && len(p) > 0 {
		w.truncated = true
	}
	return len(p), nil
}

func (w *cappedWriter) Bytes() []byte {
	if w.truncated {
		return append(w.data, "\n[check output truncated]\n"...)
	}
	if len(w.data) > 0 && w.data[len(w.data)-1] != '\n' {
		return append(w.data, '\n')
	}
	return w.data
}

// Run a declared check through the same native CLI sandbox and verified
// permission policy as the model's tool commands. The agent never widens
// filesystem, network or write access for a check.
func (c *codexLaunch) checkCommand(ctx context.Context, command, tmp string, output io.Writer) (int, error) {
	args := []string{"sandbox", "-P", "roadmapper", "--include-managed-config"}
	for _, arg := range c.policy {
		if arg != "--strict-config" {
			args = append(args, arg)
		}
	}
	args = append(args, "--", "/bin/sh", "-c", command, "roadmapper-check")
	cmd := exec.CommandContext(ctx, c.binary, args...)
	cmd.Dir, cmd.Env = c.directory, slices.Clone(c.env)
	if tmp != "" {
		cmd.Env = append(slices.DeleteFunc(cmd.Env, func(v string) bool { return strings.HasPrefix(v, "TMPDIR=") }), "TMPDIR="+tmp)
	}
	cmd.Stdout, cmd.Stderr = output, output
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true, Pdeathsig: syscall.SIGKILL}
	cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
	cmd.WaitDelay = time.Second
	err := cmd.Run()
	code := checkExit(cmd.ProcessState, err, ctx)
	if cmd.ProcessState == nil {
		return code, err
	}
	return code, nil
}

func runPackageChecks(pkg codePackage, job assignment, codex *codexLaunch, scratch, message, observed string,
	observe func() string, cancelled func() bool, log io.Writer) []packageCommand {
	if codex == nil || codex.local != nil {
		fmt.Fprintln(log, "Agent package checks need the native Codex CLI sandbox. No commands recorded.")
		return nil
	}
	if observed == "" {
		fmt.Fprintln(log, "Agent package checks skipped: the final candidate could not be observed.")
		return nil
	}
	checks, reason := pkg.declaredChecks(job, message)
	if reason != "" {
		fmt.Fprintf(log, "Agent package checks not executed: %s.\n", reason)
		return nil
	}
	return pkg.execute(checks, packageCheckRunner{
		run: func(ctx context.Context, command string, output io.Writer) (int, error) {
			return codex.checkCommand(ctx, command, scratch, output)
		},
		observe: observe, stop: cancelled, log: log,
	})
}
