package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"time"
)

// M140.40: one provider-neutral offline test environment for CODE, REVIEW
// and technical HELPER across Codex, Claude and local executors. The model
// controller never runs tests itself. The agent runs the operator-installed
// manager outside the model sandbox: before a model start (preflight) and for
// each roadmapper-test request (private copy, disposable HOME, offline cache).
const (
	testProfileFile  = ".roadmapper/test-profile.json"
	testRunnerClient = "roadmapper-test"
)

// Fixed operator-installed paths. Variables only so agent tests can point
// them at the repository copy; production never reassigns them.
var (
	testEnvironmentManager = isolatedInstall + "/test-environment.py"
	testEnvironmentPolicy  = isolatedInstall + "/test-environment.json"
	testEnvironmentTrusted = true
)

// Same trust rule as the isolated runner: root-owned and not writable by
// group or others, including every parent directory.
func commonTestRunnerInstalled() bool {
	return os.Geteuid() != 0 && trustedTestPath(testEnvironmentManager, false) && trustedTestPath(testEnvironmentPolicy, false)
}

func profileState(root *os.File) (bool, error) {
	file, err := openCandidateFile(root, testProfileFile)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return true, err
	}
	return true, file.Close()
}

type testPreflightReport struct {
	RuntimePath string `json:"runtime_path"`
	Policy      string `json:"policy_sha256"`
	Profile     string `json:"profile_sha256"`
	Candidate   string `json:"candidate_digest"`
	Status      string `json:"status"`
	Summary     string `json:"summary"`
	Reason      string `json:"reason"`
	Detail      string `json:"detail"`
	NPM         *struct {
		Path   string `json:"path"`
		Digest string `json:"cacache_digest"`
	} `json:"npm"`
	Items []testPreflightItem `json:"items"`
}

type testPreflightItem struct {
	Kind      string `json:"kind"`
	Mandatory bool   `json:"mandatory"`
	Reason    string `json:"reason"`
	Name      string `json:"name"`
	Status    string `json:"status"`
	Path      string `json:"path"`
	SHA256    string `json:"sha256"`
}

var unsafeDiagnostic = regexp.MustCompile(`[^A-Za-z0-9 _.,:;@/()+=-]`)
var fixtureEnvName = regexp.MustCompile(`[^A-Za-z0-9]`)

func testPreflightSummary(text string) string {
	text = unsafeDiagnostic.ReplaceAllString(strings.TrimSpace(text), " ")
	if len(text) > 400 {
		text = text[:400]
	}
	if text == "" {
		text = "Test environment not_ready: preflight did not return a result"
	}
	return text
}

// The manager receives the pinned tree as an inherited descriptor and sees
// it at /proc/self/fd/3. No host path from the job crosses its arguments.
func testEnvironmentCommand(ctx context.Context, work string, tree *os.File, stdin []byte, args ...string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, "/usr/bin/python3", append([]string{"-I", "-B", testEnvironmentManager}, args...)...)
	cmd.Dir = "/"
	cmd.Env = []string{"PATH=/usr/bin:/bin", "LANG=C.UTF-8", "HOME=/nonexistent", "TMPDIR=" + work}
	if tree != nil {
		cmd.ExtraFiles = []*os.File{tree}
	}
	cmd.Stdin = bytes.NewReader(stdin)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true, Pdeathsig: syscall.SIGKILL}
	cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
	cmd.WaitDelay = 2 * time.Second
	return cmd
}

func testIdentityArgs(job assignment) []string {
	return testRunArgs(job, "")
}

func testRunArgs(job assignment, comparisonRuntimes string) []string {
	args := []string{"--policy", testEnvironmentPolicy, "--role", job.Type, "--executor", job.Executor}
	if pkg := job.codePackage(); pkg != nil && len(pkg.TestRuntimes) > 0 {
		args = append(args, "--plan-runtimes", strings.Join(pkg.TestRuntimes, ","))
	}
	if comparisonRuntimes != "" {
		args = append(args, "--plan-runtimes", comparisonRuntimes)
	} else if spec := job.testContract(); spec != nil && len(spec.Runtimes) > 0 {
		args = append(args, "--plan-runtimes", strings.Join(spec.Runtimes, ","))
	}
	if testEnvironmentTrusted {
		args = append(args, "--trusted")
	}
	if job.Worktree != nil && filepath.IsAbs(job.Worktree.Repository) {
		args = append(args, "--project", job.Worktree.Repository)
	}
	return args
}

// preflightTestEnvironment checks the declared mandatory test profile of the
// exact candidate (and base for REVIEW) before any model start. Jobs without
// a declared profile keep their previous behavior.
func preflightTestEnvironment(workspace *os.File, review *reviewCopy, job assignment, dir string, cancelled func() bool) (report testPreflightReport, declared, ready bool) {
	// A released native package uses the workspace CLI policy. Its actual
	// tools are checked in that policy at probe, launch and verification.
	if pkg := job.codePackage(); pkg != nil && pkg.direct(job) && pkg.validRuntimes() {
		return report, false, true
	}
	if review != nil && job.developmentValidation() {
		if !developmentAvailable() {
			return testPreflightReport{Summary: "Development validation host opt-in unavailable"}, false, false
		}
		return report, false, true
	}
	var tree *os.File
	args := []string{"preflight"}
	spec := job.testContract()
	if spec != nil && (spec.Version != 1 || !(codePackage{TestRuntimes: spec.Runtimes}).validRuntimes()) {
		return testPreflightReport{Reason: "invalid_profile", Summary: "Test environment not_ready: invalid test runtime declaration"}, true, false
	}
	if review != nil {
		root, err := os.Open(review.source)
		if err != nil {
			return testPreflightReport{Summary: "Test environment not_ready: candidate export unavailable"}, true, false
		}
		defer root.Close()
		if declared, err := profileState(root); err != nil {
			return inaccessibleProfile(), true, false
		} else if !declared && (spec == nil || len(spec.Runtimes) == 0) {
			return report, false, true
		}
		args = append(args, "--candidate", review.source, "--base", review.base)
	} else {
		if declared, err := profileState(workspace); err != nil {
			return inaccessibleProfile(), true, false
		} else if pkg := job.codePackage(); pkg != nil && !pkg.validRuntimes() {
			return testPreflightReport{Reason: "invalid_profile", Summary: "Test environment not_ready: invalid package test_runtimes"}, true, false
		} else if !declared && (pkg == nil || len(pkg.TestRuntimes) == 0) && (spec == nil || len(spec.Runtimes) == 0) {
			return report, false, true
		}
		tree = workspace
		args = append(args, "--candidate", "/proc/self/fd/3")
	}
	if !commonTestRunnerInstalled() {
		return testPreflightReport{Status: "not_ready", Reason: "runner_unavailable", Summary: "Test environment not_ready: runner test-environment: runner_unavailable. " +
			"Operator: install the common test runner and policy under " + isolatedInstall}, true, false
	}
	return measureTestEnvironment(tree, job, dir, cancelled, args)
}

// The supervisor alone selects Git metadata. The manager gets only a
// descriptor to the verified export, never a candidate-supplied .git path.
func codeTestExport(ctx context.Context, workspace *os.File, job assignment, work string) (*os.File, string, error) {
	if !job.validCodeBinding() {
		return nil, "", errTestInput
	}
	objects, err := os.MkdirTemp(work, "test-objects-")
	if err != nil {
		return nil, "", err
	}
	defer os.RemoveAll(objects)
	head, tree := stagedCodeTree(ctx, workspace, work, job, objects)
	if tree == "" {
		return nil, "", errTestInput
	}
	source, err := os.MkdirTemp(work, "test-source-")
	if err != nil {
		return nil, "", err
	}
	root, err := os.Open(source)
	if err != nil {
		return nil, "", err
	}
	export := reviewCopy{objects: candidateObjects(job, objects)}
	if err := export.exportCode(ctx, job, tree, root); err != nil {
		root.Close()
		return nil, "", err
	}
	return root, head + ":" + tree, nil
}

// The caller has already checked the installed manager and pinned its inputs.
func measureTestEnvironment(tree *os.File, job assignment, dir string, cancelled func() bool, args []string) (report testPreflightReport, declared, ready bool) {
	work, err := os.MkdirTemp(dir, "test-preflight-")
	if err != nil {
		return testPreflightReport{Summary: "Test environment not_ready: private preflight directory unavailable"}, true, false
	}
	defer os.RemoveAll(work)
	ctx, cancel := context.WithTimeout(context.Background(), 6*time.Minute)
	defer cancel()
	go func() {
		ticker := time.NewTicker(processPoll)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				if cancelled() {
					cancel()
					return
				}
			}
		}
	}()
	source := tree
	var gitCandidate string
	if job.Type == "CODE" && job.Worktree != nil {
		source, gitCandidate, err = codeTestExport(ctx, tree, job, work)
		if err != nil {
			return testPreflightReport{Reason: "invalid_export", Summary: "Test environment not_ready: cannot export the private Git candidate. Check the index, file modes and supported paths."}, true, false
		}
		defer source.Close()
	}
	cmd := testEnvironmentCommand(ctx, work, source, nil, append(args, testIdentityArgs(job)...)...)
	var out bytes.Buffer
	cmd.Stdout = &limitedBuffer{buffer: &out, limit: 1 << 20}
	runErr := cmd.Run()
	if json.Unmarshal(out.Bytes(), &report) != nil {
		report = testPreflightReport{Reason: "runner_unavailable", Detail: "preflight output invalid or timed out; check installed manager version"}
	}
	if report.Status == "ready" && (runErr != nil || ctx.Err() != nil || testEnvironmentTrusted && !testDigestPattern.MatchString(report.Candidate)) {
		report = testPreflightReport{Summary: "Test environment not_ready: manager failed or lacks candidate binding"}
	}
	if report.Status == "ready" && job.codePackage() != nil {
		// Prove run + private copy + receipt verification before authorizing a paid turn.
		code, _, proof := runCommonTest(ctx, job, tree, work, "", "set -eu\ntest -w . && test -w \"$TMPDIR\"\n")
		if code != 0 || proof == nil || proof.GitCandidate != gitCandidate || proof.Digest != report.Candidate || proof.Profile != report.Profile {
			report.Status, report.Reason, report.Detail = "not_ready", "runner_unavailable", "package runner or candidate receipt verification failed"
		}
	}
	if report.Reason != "" {
		report.Summary = "Test environment not_ready: " + report.Reason + ": " + report.Detail
	}
	report.Summary = testPreflightSummary(report.Summary)
	return report, true, report.Status == "ready"
}

type limitedBuffer struct {
	buffer *bytes.Buffer
	limit  int
}

func (b *limitedBuffer) Write(p []byte) (int, error) {
	if left := b.limit - b.buffer.Len(); left > 0 {
		b.buffer.Write(p[:min(left, len(p))])
	}
	return len(p), nil
}

func matchesTestCandidate(expected string, declared bool, actual string) bool {
	if expected == "" {
		return true
	} // journaled orders from before the preflight protocol
	if !declared {
		return expected == "no_profile"
	}
	return testDigestPattern.MatchString(expected) && expected == actual
}

func inaccessibleProfile() testPreflightReport {
	return testPreflightReport{Reason: "profile_inaccessible", Summary: "Test environment not_ready: unsafe or unreadable .roadmapper/test-profile.json"}
}

// Only mount resources verified for the bound candidate and base.
func (r *reviewCopy) useTestEnvironment(report testPreflightReport) bool {
	r.profiled = true
	var sample workspaceObservation
	sample.describe(report)
	r.required = sample.Required
	r.runtimePath = report.RuntimePath
	r.testProfile = regressionHash(report.Profile + "/" + report.Policy)

	valid := true
	readOnly := func(path string) bool {
		return filepath.IsAbs(path) && filepath.Clean(path) == path && !strings.ContainsAny(path, "\n\x00") &&
			syscall.Access(path, 2) != nil && !missing(path)
	}
	r.emptyNPM = report.NPM != nil && report.NPM.Path == ""
	if report.NPM != nil && report.NPM.Path != "" {
		if readOnly(report.NPM.Path) && testDigestPattern.MatchString(report.NPM.Digest) {
			r.testCache = report.NPM.Path
			r.resources = append(r.resources, [2]string{report.NPM.Path, report.NPM.Digest})
		} else {
			valid = false
		}
	}
	for _, item := range report.Items {
		if (item.Kind == "fixture" || item.Kind == "cache") && item.Status == "ready" {
			if !readOnly(item.Path) || !testDigestPattern.MatchString(item.SHA256) {
				valid = false
				continue
			}
			r.resources = append(r.resources, [2]string{item.Path, item.SHA256})
			if item.Kind == "cache" {
				switch item.Name {
				case "go":
					r.testFixtures = append(r.testFixtures, [2]string{"GOMODCACHE", item.Path})
				case "python":
					r.testFixtures = append(r.testFixtures, [2]string{"PIP_FIND_LINKS", item.Path})
				default:
					valid = false
				}
				continue
			}
			name := strings.ToUpper(fixtureEnvName.ReplaceAllString(item.Name, "_"))
			r.testFixtures = append(r.testFixtures, [2]string{"ROADMAP_FIXTURE_" + name, item.Path})
		}
	}
	return valid
}

// serveCommonTests answers roadmapper-test requests that the CODE or HELPER
// tool sandbox writes to its private scratch directory, for Claude workspace
// tool calls as well as Codex development shells. Each request runs the
// manager against the current pinned worktree in a fresh private copy.
func serveCommonTests(ctx context.Context, job assignment, workspace *os.File, scratch, private string, watch *executionWatch, log func([]byte), model map[string][]commonTestProof) {
	ticker := time.NewTicker(processPoll)
	defer ticker.Stop()
	folder, err := os.Open(scratch)
	if err != nil {
		return
	}
	defer folder.Close()
	path := func(name string) string { return filepath.Join(scratch, name) }
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		if os.Rename(path("request"), path("running")) != nil {
			continue
		}
		code, output := 125, "ROADMAP_TEST_DIAGNOSTIC {\"source\":\"request\",\"kind\":\"infrastructure\",\"reason\":\"invalid_request\",\"exit\":125}\n"
		var requestDigest [32]byte
		receipt := "-"
		file, err := openCandidateFile(folder, "running")
		if err == nil {
			const scriptLimit = 128 * 1024
			body, readErr := io.ReadAll(io.LimitReader(file, scriptLimit+512))
			file.Close()
			header, script, ok := strings.Cut(string(body), "\n")
			target, requested, _ := strings.Cut(header, " ")
			if len(script) > scriptLimit || len(body) >= scriptLimit+512 {
				output = fmt.Sprintf("ROADMAP_TEST_DIAGNOSTIC {\"source\":\"request\",\"kind\":\"infrastructure\",\"reason\":\"request_budget\",\"script_max_bytes\":%d,\"exit\":125}\n", scriptLimit)
			} else if readErr == nil && ok && target == "candidate" && strings.TrimSpace(script) != "" &&
				validTestRequirements(requested) {
				if model != nil && !strings.HasSuffix(script, "\n") {
					script += "\n" // Same stdin framing as the package recheck.
				}
				requestDigest = sha256.Sum256([]byte(script))
				done := watch.begin()
				var proof *commonTestProof
				code, output, proof = runCommonTest(ctx, job, workspace, private, requested, script)
				if proof != nil {
					receipt = proof.Hash
					saveTestEvidence(filepath.Dir(private), job, proof.Digest, receipt, code, proof.Reason)
				}
				if model != nil {
					key := strings.TrimSuffix(script, "\n")
					if proof == nil || proof.Reason != "test" || len(key) > packageCheckBytes {
						delete(model, key)
					} else {
						// Distinct IDs may prescribe identical commands. Retain one
						// fresh proof per possible ID, consumed only after join.
						prior := model[key]
						if len(prior) >= 101 {
							prior = prior[1:]
						}
						model[key] = append(prior, *proof)
					}
				}
				done()
			}
		}
		outputDigest := sha256.Sum256([]byte(output))
		log(fmt.Appendf(nil, "Common test runner role=%s executor=%s exit=%d request_sha256=%x output_sha256=%x receipt_sha256=%s\n",
			job.Type, job.Executor, code, requestDigest, outputDigest, receipt))
		// Publish by rename. Never follow a response link created by the sandbox.
		reply, err := os.CreateTemp(filepath.Dir(scratch), ".rm-test-reply-")
		if err != nil {
			return
		}
		_, writeErr := fmt.Fprintf(reply, "%d\n%s", code, output)
		closeErr := reply.Close()
		if os.Remove(path("running")) != nil || writeErr != nil || closeErr != nil || os.Rename(reply.Name(), path("response")) != nil {
			os.Remove(reply.Name())
			return
		}
	}
}

type commonTestProof struct {
	Version                int                        `json:"execution_version"`
	Reason                 string                     `json:"execution_reason"`
	Path                   string                     `json:"path"`
	Stderr                 string                     `json:"stderr_sha256"`
	StderrBytes            int                        `json:"stderr_bytes"`
	Duration               int64                      `json:"duration_ms"`
	Requested              string                     `json:"-"`
	Raw                    string                     `json:"-"`
	Output                 string                     `json:"output_sha256"`
	GitCandidate           string                     `json:"git_candidate"`
	Request                string                     `json:"request_id"`
	Digest                 string                     `json:"candidate_digest"`
	Hash                   string                     `json:"receipt_sha256"`
	Script                 string                     `json:"script_sha256"`
	Profile                string                     `json:"profile_sha256"`
	Policy                 string                     `json:"policy_sha256"`
	Exit                   *int                       `json:"exit_code"`
	Cleanup                bool                       `json:"cleanup"`
	Integrity              []string                   `json:"integrity_failures"`
	Runtimes               map[string]json.RawMessage `json:"runtimes"`
	Role, Executor, Target string
}

// A legacy receipt cannot disambiguate the two reserved exits. Never
// derive an execution reason from script output or a client diagnostic.
func (proof commonTestProof) validExecution(code int) bool {
	if proof.Version != 2 || proof.Exit == nil || *proof.Exit != code {
		return false
	}
	switch proof.Reason {
	case "test":
		return code >= 0 && code <= 255 && testDigestPattern.MatchString(proof.Output) && testDigestPattern.MatchString(proof.Stderr)
	case "timeout":
		return code == 124
	case "runtime_missing", "infrastructure", "interrupted", "output_budget", "cancelled":
		return code == 125
	}
	return false
}

func (proof commonTestProof) covers(job assignment) bool {
	if pkg := job.codePackage(); pkg != nil {
		for _, name := range pkg.TestRuntimes {
			if len(proof.Runtimes[name]) == 0 {
				return false
			}
		}
	}
	return true
}

func runCommonTest(ctx context.Context, job assignment, workspace *os.File, private, requested, script string, review ...*regressionSide) (exit int, output string, result *commonTestProof) {
	work, err := os.MkdirTemp(private, "run-")
	if err != nil {
		return 125, "ROADMAP_TEST_DIAGNOSTIC {\"source\":\"candidate\",\"kind\":\"infrastructure\",\"reason\":\"runner_start\",\"exit\":125}\n", nil
	}
	regression := len(review) == 1 && job.Type == "REVIEW"
	if regression {
		defer func() {
			cleaned := cleanupReviewTest(work) == nil
			review[0].WorkCleanup = &cleaned
			if !cleaned {
				exit, output, result = 125, "private regression cleanup failed", nil
			}
		}()
	} else {
		defer func() {
			if cleanupReviewTest(work) != nil {
				exit, output, result = 125, "ROADMAP_TEST_DIAGNOSTIC {\"kind\":\"cleanup\",\"reason\":\"copy_cleanup\",\"exit\":125}\n", nil
			}
		}()
	}
	runCtx, cancel := testRunContext(ctx, false)
	defer cancel()
	args := []string{"run", "--candidate", "/proc/self/fd/3", "--target", "candidate", "--work-root", work, "--receipt-dir", filepath.Join(work, "receipts")}
	requestID := ""
	if job.codePackage() != nil {
		requestID = rand.Text()
		args = append(args, "--request-id", requestID)
	}
	if requested != "" {
		args = append(args, "--requires", requested)
	}
	source := workspace
	var gitCandidate, comparisonRuntimes string
	if regression {
		gitCandidate, requestID = review[0].Candidate, review[0].Request
		// A/B binds the exact same program and its own explicit runtime
		// overlay on each side, independent of the overall REVIEW preflight.
		args = append(args, "--git-candidate", gitCandidate, "--request-id", requestID)
		comparisonRuntimes = requested
	}
	if job.Type == "CODE" && job.Worktree != nil {
		source, gitCandidate, err = codeTestExport(runCtx, workspace, job, work)
		if err != nil {
			return 125, "ROADMAP_TEST_DIAGNOSTIC {\"source\":\"candidate\",\"kind\":\"infrastructure\",\"reason\":\"invalid_export\",\"exit\":125}\n", nil
		}
		defer source.Close()
		args = append(args, "--git-candidate", gitCandidate)
	}
	cmd := testEnvironmentCommand(runCtx, work, source, []byte(script), append(args, testRunArgs(job, comparisonRuntimes)...)...)
	// Let the manager reap its separate script group and remove short
	// socket directories. CommandContext still enforces WaitDelay.
	cmd.Cancel = func() error { return cmd.Process.Signal(syscall.SIGTERM) }
	var out bytes.Buffer
	sink := &limitedBuffer{buffer: &out, limit: (4 << 20) + (1 << 20)}
	cmd.Stdout, cmd.Stderr = sink, sink
	runErr := cmd.Run()
	switch {
	case runCtx.Err() == context.DeadlineExceeded:
		return 124, out.String() + "\nROADMAP_TEST_DIAGNOSTIC {\"source\":\"candidate\",\"kind\":\"timeout\",\"reason\":\"test_timeout\",\"exit\":124}\n", nil
	case runCtx.Err() != nil || errors.Is(runErr, exec.ErrWaitDelay) || cmd.ProcessState == nil || cmd.ProcessState.ExitCode() < 0:
		return 125, "ROADMAP_TEST_DIAGNOSTIC {\"source\":\"candidate\",\"kind\":\"infrastructure\",\"reason\":\"runner_start\",\"exit\":125}\n", nil
	}
	// Never take evidence from candidate-controlled stdout. Only the manager
	// writes this directory, outside the mounted test tree.
	code := cmd.ProcessState.ExitCode()
	var receipt *commonTestProof
	entries, _ := os.ReadDir(filepath.Join(work, "receipts"))
	if len(entries) == 1 && entries[0].Type().IsRegular() {
		var proof commonTestProof
		path := filepath.Join(work, "receipts", entries[0].Name())
		data, err := readFile(path, 1<<20, nil)
		if err == nil && json.Unmarshal(data, &proof) == nil && proof.Script == fmt.Sprintf("%x", sha256.Sum256([]byte(script))) &&
			proof.Request == requestID && proof.GitCandidate == gitCandidate && (proof.Reason != "test" || proof.covers(job)) && testDigestPattern.MatchString(proof.Profile) && testDigestPattern.MatchString(proof.Policy) &&
			proof.validExecution(code) && proof.Role == job.Type && proof.Executor == job.Executor && proof.Target == "candidate" &&
			testDigestPattern.MatchString(proof.Digest) && proof.Cleanup && proof.Integrity != nil && len(proof.Integrity) == 0 &&
			testDigestPattern.MatchString(proof.Hash) && entries[0].Name() == proof.Hash+".json" &&
			verifyManagerReceipt(runCtx, work, source, path, proof.Hash) &&
			(job.Type == "REVIEW" || gitCandidate == "" || codeCandidate(workspace, work, job) == gitCandidate) {
			proof.Raw, proof.Requested = string(data), requested
			receipt = &proof
		}
	}
	if receipt == nil && code == 125 {
		return code, out.String(), nil
	}
	if receipt == nil {
		return 125, "ROADMAP_TEST_DIAGNOSTIC {\"source\":\"candidate\",\"kind\":\"infrastructure\",\"reason\":\"receipt_missing\",\"exit\":125}\n", nil
	}
	return code, out.String(), receipt
}

// Use the manager's canonical encoding and exclusion rules. Re-read the
// pinned candidate, so a valid receipt for a superseded tree is not current.
func verifyManagerReceipt(ctx context.Context, work string, workspace *os.File, path, hash string) bool {
	cmd := testEnvironmentCommand(ctx, work, workspace, nil, "verify-receipt", path, "--candidate", "/proc/self/fd/3")
	data, err := cmd.Output()
	var check struct {
		Valid bool   `json:"valid"`
		Hash  string `json:"receipt_sha256"`
	}
	return err == nil && ctx.Err() == nil && json.Unmarshal(data, &check) == nil && check.Valid && check.Hash == hash
}

// commonTestChannel is how a CODE or HELPER model process reaches the common
// runner: a fresh private request directory bound into the isolated payload
// (Claude workspace tool and other supervisor-isolated executors, every
// profile), the job scratch (Codex shells) or none.
type commonTestChannel int

const (
	channelNone commonTestChannel = iota
	channelScratch
	channelCreate
)

func commonTestChannelFor(development, nativeCodex, ollama bool) commonTestChannel {
	switch {
	case nativeCodex && !ollama:
		return channelScratch
	case !nativeCodex:
		return channelCreate
	}
	return channelNone
}

// Local executors through the Codex CLI
// have no request directory outside the verified policy. A declared mandatory
// test profile then fails before the model start instead of a late
// blocked_unsupported result.
func commonTestsUnreachable(profile, executor string) string {
	return testPreflightSummary("Test environment not_ready: runner request channel: profile_unsupported (executor " + executor +
		", profile " + profile + "). Operator: run this job with the Claude workspace tool, a supervisor-isolated executor " +
		"or a supported Codex profile.")
}

// joinServe runs two supervisor helpers for the same model process and
// returns only after both have stopped.
func joinServe(a, b func(context.Context)) func(context.Context) {
	if a == nil {
		return b
	}
	if b == nil {
		return a
	}
	return func(ctx context.Context) {
		done := make(chan struct{})
		go func() { defer close(done); a(ctx) }()
		b(ctx)
		<-done
	}
}

const commonTestInstructions = `Run builds and tests of the exact current candidate through the common offline test runner. Send the script on stdin:
bash "$TMPDIR/roadmapper-test" candidate --requires=node,npm <<'TEST'
set -e
npm ci --offline
npm run build
npm test
TEST
List only the runtimes the script needs (as declared in package_execution.test_runtimes or .roadmapper/test-profile.json, e.g. node,npm,tsc,go,python,postgresql,chromium) or omit --requires for the full profile. Each call copies the current candidate without .git and node_modules (Git-bound CODE uses the private index including new versionable files and excluding ignored artifacts) into a private writable directory outside this sandbox, with a disposable HOME, private loopback and Unix sockets, the prepared offline npm cache (lifecycle scripts disabled) and declared read-only runtimes and fixtures (ROADMAP_FIXTURE_<NAME>). It returns the output and a ROADMAP_TEST_RECEIPT line bound to the candidate tree digest. Cite receipt_sha256 for verified checks. Use execution_reason in the manager receipt. A completed test may exit 124 or 125. Report timeout, runtime_missing, infrastructure or missing evidence as blocked. Correct errors in your test script here and repeat the check before finishing.

`
