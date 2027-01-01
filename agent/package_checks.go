package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"
)

// M10.40: deterministic package check contract. The model declares one
// structured check per authorized case in its final receipt (version 2).
// The agent alone executes each declared command in the job's verified CLI
// sandbox or common offline runner, observes the exit status and computes the Git candidate before and
// after it. No marker format, snapshot script or free-text interpretation is
// involved. Missing, unauthorized or ambiguous checks are never executed.

const (
	packageEvidenceBytes = 416 << 10
	packageCheckBytes    = codexResultLimit - 1 // one framing LF for the runner
	packageCheckTimeout  = 10 * time.Minute
	packageCheckBudget   = 30 * time.Minute
	packageCheckOutput   = 8 * 1024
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
			SameAs  *string `json:"same_as"`
		} `json:"checks"`
	}
	if len(message) > codexResultLimit {
		return nil, fmt.Sprintf("result has %d bytes, maximum %d bytes", len(message), codexResultLimit)
	}
	if json.Unmarshal([]byte(message), &report) != nil || report.Version != 2 || report.Checks == nil {
		return nil, "final receipt declares no version 2 checks"
	}
	ids := pkg.commandIDs(job)
	declared := map[string]string{}
	shared := map[string]string{}
	for index, check := range report.Checks {
		if check.ID == nil || (check.Command == nil) == (check.SameAs == nil) {
			return nil, fmt.Sprintf("checks.%d lacks id or command", index)
		}
		id := *check.ID
		if !slices.Contains(ids, id) {
			return nil, fmt.Sprintf("checks.%d.id is not authorized by the package contract", index)
		}
		if _, dup := declared[id]; dup || shared[id] != "" {
			return nil, fmt.Sprintf("checks.%d.id is declared more than once", index)
		}
		if check.SameAs != nil {
			if id == "@package" || *check.SameAs == "" || pkg.Shared[id] != *check.SameAs {
				return nil, "unauthorized shared check"
			}
			shared[id] = *check.SameAs
			continue
		}
		command := *check.Command
		if strings.TrimSpace(command) == "" || len(command) > packageCheckBytes || !utf8.ValidString(command) || strings.ContainsRune(command, '\x00') {
			return nil, fmt.Sprintf("checks.%d.command is empty or invalid (%d bytes, maximum %d)", index, len(command), packageCheckBytes)
		}
		declared[id] = command
	}
	for _, leader := range shared {
		if declared[leader] == "" {
			return nil, "missing shared check leader"
		}
	}
	var checks []packageCheck
	for _, id := range ids {
		if command, ok := declared[id]; ok {
			checks = append(checks, packageCheck{id, command})
		}
	}
	return checks, ""
}

// Both receipts originate in private manager directories. The model
// channel is joined before rechecking, so no client can replace evidence.
type packageTestEvidence struct {
	GitCandidate string `json:"git_candidate"`
	ModelDigest  string `json:"model_candidate_digest"`
	Digest       string `json:"candidate_digest"`
	Model        string `json:"model_receipt_sha256"`
	Agent        string `json:"receipt_sha256"`
	Script       string `json:"script_sha256"`
}

type packageTestRunner struct {
	execution *executionResult
	job       assignment
	workspace *os.File
	private   string
	profile   string
	model     map[string][]commonTestProof
}

func (r *packageTestRunner) check(ctx context.Context, command string, output io.Writer, ids ...string) (int, *packageTestEvidence, error) {
	proofs := r.model[command]
	requested := ""
	if len(proofs) > 0 {
		requested = proofs[len(proofs)-1].Requested
	}
	code, text, proof := runCommonTest(ctx, r.job, r.workspace, r.private, requested, command+"\n")
	r.execution = nil
	if r.job.ResultContract == 2 {
		r.execution = &executionResult{Version: 2, Reason: "receipt_missing", Exit: code}
		if proof != nil {
			r.execution.Reason, r.execution.Receipt = proof.Reason, proof.Hash
		} else if ctx.Err() == context.DeadlineExceeded {
			r.execution.Reason = "timeout"
		} else if ctx.Err() == context.Canceled {
			r.execution.Reason = "cancelled"
		}
	}
	if proof != nil {
		line, _ := agentJSON(proof.attempt(r.job, ids...))
		fmt.Fprintf(output, "ROADMAP_TEST_ATTEMPT %s\n", line)
	}
	io.WriteString(output, text)
	if proof == nil || proof.Profile != r.profile {
		return code, nil, errors.New("runner unavailable, profile changed or unverified receipt")
	}
	saveTestEvidence(filepath.Dir(r.private), r.job, proof.Digest, proof.Hash, code, proof.Reason)
	if proof.Reason != "test" {
		return code, nil, errors.New(proof.Reason)
	}
	if len(proofs) == 0 {
		return code, nil, errors.New("missing model-turn receipt for the declared script")
	}
	prior := proofs[len(proofs)-1]
	r.model[command] = proofs[:len(proofs)-1]
	if prior.Reason != "test" || prior.GitCandidate == "" || prior.GitCandidate != proof.GitCandidate || prior.Script != proof.Script || prior.Digest != proof.Digest || !sameTestEnvironment(&prior, proof) ||
		prior.Exit == nil || *prior.Exit != code {
		return code, nil, errors.New("missing or inconsistent model-turn receipt for the same script and candidate")
	}
	return code, &packageTestEvidence{proof.GitCandidate, prior.Digest, proof.Digest, prior.Hash, proof.Hash, proof.Script}, nil
}

type packageCheckRunner struct {
	environment *environmentSession
	common      *packageTestRunner
	final       string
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
	if state == nil || ctx.Err() != nil || errors.Is(err, exec.ErrWaitDelay) {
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
		if r.environment != nil {
			if start != r.final {
				return nil
			}
			if reason := r.environment.check("prepare", start); reason != "" {
				fmt.Fprintln(r.log, "Test environment ·", reason)
				return nil
			}
		}
		output := &cappedWriter{limit: packageCheckOutput}
		ctx, cancel := jobStepContext(min(remaining, packageCheckTimeout), r.stop)
		if ctx.Err() != nil {
			cancel()
			fmt.Fprintf(r.log, "Agent package checks stopped before %s.\n", check.ID)
			break
		}
		var code int
		var err error
		var evidence *packageTestEvidence
		if r.common != nil {
			if start == "" || start != r.final {
				cancel()
				fmt.Fprintf(r.log, "Agent package check %s stopped: final candidate changed.\n", check.ID)
				break
			}
			code, evidence, err = r.common.check(ctx, check.Command, output, check.ID)
			if evidence != nil && evidence.GitCandidate != start {
				evidence, err = nil, errors.New("runner exported a different Git candidate")
			}
		} else {
			code, err = r.run(ctx, check.Command, output)
		}
		interrupted := ctx.Err() != nil
		cancel()
		if r.stop() {
			fmt.Fprintf(r.log, "Agent package check %s cancelled.\n", check.ID)
			break
		}
		end := r.observe()
		if reason := r.environment.check("prepare", end); reason != "" {
			fmt.Fprintln(r.log, "Test environment ·", reason)
			return nil
		}
		expected := 0
		record := packageCommand{Common: evidence, ID: check.ID, Command: check.Command, ExitCode: code, Runner: "agent",
			Package: pkg.ID, PlanHash: pkg.PlanHash, Start: start, End: end, Expected: &expected}
		if r.common != nil {
			record.Execution = r.common.execution
		}
		if start != "" && start == end && err == nil && !interrupted {
			candidate := start
			record.Candidate = &candidate
		}
		commands = append(commands, record)
		fmt.Fprintf(r.log, "Agent package check %s · exit=%d expected=0 start=%s end=%s\n", check.ID, code, orNone(start), orNone(end))
		if err != nil {
			fmt.Fprintf(r.log, "Agent package check %s unverified: %v.\n", check.ID, err)
		}
		if evidence != nil {
			fmt.Fprintf(r.log, "Model receipt_sha256=%s agent receipt_sha256=%s candidate_digest=%s\n", evidence.Model, evidence.Agent, evidence.Digest)
		}
		_, _ = r.log.Write(output.Bytes())
		if interrupted || r.common != nil && (err != nil || start != end) {
			break
		}
	}
	// 128 KiB final JSON, at most double for Unicode line separators,
	// plus 101 full records with SHA-256 Git IDs and paired receipts.
	if data, err := agentJSON(commands); err != nil || len(data) > packageEvidenceBytes {
		fmt.Fprintln(r.log, "Agent package check evidence exceeds 416 KiB. No commands recorded.")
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
	if len(c.checkEnv) != 0 {
		// env is inside the existing sandbox. Never expose the CLI home or
		// change the environment of the supervisor or the CLI itself.
		args = append(args, "--", "/usr/bin/env")
		args = append(args, c.checkEnv...)
	} else {
		args = append(args, "--")
	}
	args = append(args, "/bin/sh", "-c", command, "roadmapper-check")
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
	if cmd.ProcessState == nil || errors.Is(err, exec.ErrWaitDelay) {
		return code, err
	}
	return code, nil
}

func runPackageChecks(pkg codePackage, job assignment, codex *codexLaunch, common *packageTestRunner, environment *environmentSession, scratch, message, observed string,
	observe func() string, cancelled func() bool, log io.Writer) []packageCommand {
	if common == nil && (len(pkg.TestRuntimes) != 0 && !pkg.direct(job) || testDigestPattern.MatchString(job.TestCandidate)) {
		fmt.Fprintln(log, "Required common package runner unavailable. No commands recorded.")
		return nil
	}
	if common == nil && (codex == nil || codex.local != nil) {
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
	if pkg.direct(job) && (common != nil || codex == nil || codex.profile != pkg.Profile) {
		fmt.Fprintln(log, "Development package execution profile changed.")
		return nil
	}
	return pkg.execute(checks, packageCheckRunner{common: common, environment: environment, final: observed,
		run: func(ctx context.Context, command string, output io.Writer) (int, error) {
			if pkg.direct(job) {
				command = developmentCheck(pkg.Profile, pkg.TestRuntimes, command)
			}
			return codex.checkCommand(ctx, command, scratch, output)
		},
		observe: observe, stop: cancelled, log: log,
	})
}
