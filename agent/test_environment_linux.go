package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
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

var testRequirementList = regexp.MustCompile(`^[a-z][a-z0-9-]{0,31}(,[a-z][a-z0-9-]{0,31}){0,15}$`)

// Same trust rule as the isolated runner: root-owned and not writable by
// group or others, including every parent directory.
func commonTestRunnerInstalled() bool {
	return os.Geteuid() != 0 && trustedTestPath(testEnvironmentManager, false) && trustedTestPath(testEnvironmentPolicy, false)
}

func testProfileDeclared(root *os.File) bool {
	file, err := openCandidateFile(root, testProfileFile)
	if err != nil {
		return false
	}
	file.Close()
	return true
}

type testPreflightReport struct {
	Status  string `json:"status"`
	Summary string `json:"summary"`
	Reason  string `json:"reason"`
	Detail  string `json:"detail"`
	NPM     *struct {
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
	args := []string{"--policy", testEnvironmentPolicy, "--role", job.Type, "--executor", job.Executor}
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
	var tree *os.File
	args := []string{"preflight"}
	if review != nil {
		root, err := os.Open(review.source)
		if err != nil {
			return testPreflightReport{Summary: "Test environment not_ready: candidate export unavailable"}, true, false
		}
		defer root.Close()
		if !testProfileDeclared(root) {
			return report, false, true
		}
		args = append(args, "--candidate", review.source, "--base", review.base)
	} else {
		if !testProfileDeclared(workspace) {
			return report, false, true
		}
		tree = workspace
		args = append(args, "--candidate", "/proc/self/fd/3")
	}
	if !commonTestRunnerInstalled() {
		return testPreflightReport{Status: "not_ready", Summary: "Test environment not_ready: runner test-environment: runner_unavailable. " +
			"Operator: install the common test runner and policy under " + isolatedInstall}, true, false
	}
	work, err := os.MkdirTemp(dir, "test-preflight-")
	if err != nil {
		return testPreflightReport{Summary: "Test environment not_ready: private preflight directory unavailable"}, true, false
	}
	defer os.RemoveAll(work)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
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
	cmd := testEnvironmentCommand(ctx, work, tree, nil, append(args, testIdentityArgs(job)...)...)
	var out bytes.Buffer
	cmd.Stdout = &limitedBuffer{buffer: &out, limit: 1 << 20}
	_ = cmd.Run()
	if json.Unmarshal(out.Bytes(), &report) != nil {
		report = testPreflightReport{Summary: "Test environment not_ready: preflight output invalid or timed out"}
	}
	if report.Status == "" && report.Reason != "" {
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

// Bind the generation and fixtures that preflight verified for this REVIEW
// into the existing private REVIEW runner instead of the legacy shared cache.
func (r *reviewCopy) useTestEnvironment(report testPreflightReport) {
	readOnly := func(path string) bool {
		return filepath.IsAbs(path) && filepath.Clean(path) == path && !strings.ContainsAny(path, "\n\x00") &&
			syscall.Access(path, 2) != nil && !missing(path)
	}
	if report.NPM != nil && readOnly(report.NPM.Path) {
		r.testCache = report.NPM.Path
	}
	for _, item := range report.Items {
		if item.Kind == "fixture" && item.Status == "ready" && readOnly(item.Path) && testDigestPattern.MatchString(item.SHA256) {
			name := strings.ToUpper(fixtureEnvName.ReplaceAllString(item.Name, "_"))
			r.testFixtures = append(r.testFixtures, [2]string{"ROADMAP_FIXTURE_" + name, item.Path})
		}
	}
}

// serveCommonTests answers roadmapper-test requests that the CODE or HELPER
// tool sandbox writes to its private scratch directory, for Claude workspace
// tool calls as well as Codex development shells. Each request runs the
// manager against the current pinned worktree in a fresh private copy.
func serveCommonTests(ctx context.Context, job assignment, workspace *os.File, scratch, private string, watch *executionWatch, log func([]byte)) {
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
		done := watch.begin() // a running bound test is activity (M10.70)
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
			if readErr == nil && ok && target == "candidate" && len(script) <= scriptLimit && strings.TrimSpace(script) != "" &&
				(requested == "" || testRequirementList.MatchString(requested)) {
				requestDigest = sha256.Sum256([]byte(script))
				code, output = runCommonTest(ctx, job, workspace, private, requested, script)
				for line := range strings.SplitSeq(output, "\n") {
					if value, found := strings.CutPrefix(line, "ROADMAP_TEST_RECEIPT "); found {
						var parsed struct {
							Hash string `json:"receipt_sha256"`
						}
						if json.Unmarshal([]byte(value), &parsed) == nil && testDigestPattern.MatchString(parsed.Hash) {
							receipt = parsed.Hash
						}
					}
				}
			}
		}
		done()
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

func runCommonTest(ctx context.Context, job assignment, workspace *os.File, private, requested, script string) (int, string) {
	work, err := os.MkdirTemp(private, "run-")
	if err != nil {
		return 125, "ROADMAP_TEST_DIAGNOSTIC {\"source\":\"candidate\",\"kind\":\"infrastructure\",\"reason\":\"runner_start\",\"exit\":125}\n"
	}
	defer os.RemoveAll(work)
	runCtx, cancel := context.WithTimeout(ctx, 40*time.Minute)
	defer cancel()
	args := []string{"run", "--candidate", "/proc/self/fd/3", "--target", "candidate", "--work-root", work}
	if requested != "" {
		args = append(args, "--requires", requested)
	}
	cmd := testEnvironmentCommand(runCtx, work, workspace, []byte(script), append(args, testIdentityArgs(job)...)...)
	var out bytes.Buffer
	sink := &limitedBuffer{buffer: &out, limit: 4 << 20}
	cmd.Stdout, cmd.Stderr = sink, sink
	_ = cmd.Run() // the exit status is evaluated below
	switch {
	case runCtx.Err() == context.DeadlineExceeded:
		return 124, out.String() + "\nROADMAP_TEST_DIAGNOSTIC {\"source\":\"candidate\",\"kind\":\"timeout\",\"reason\":\"test_timeout\",\"exit\":124}\n"
	case cmd.ProcessState == nil || cmd.ProcessState.ExitCode() < 0:
		return 125, "ROADMAP_TEST_DIAGNOSTIC {\"source\":\"candidate\",\"kind\":\"infrastructure\",\"reason\":\"runner_start\",\"exit\":125}\n"
	}
	return cmd.ProcessState.ExitCode(), out.String()
}

// commonTestChannel is how a CODE or HELPER model process reaches the common
// runner: a fresh private request directory bound into the isolated payload
// (Claude workspace tool and other supervisor-isolated executors, every
// profile), the existing job scratch (Codex development shells) or none.
type commonTestChannel int

const (
	channelNone commonTestChannel = iota
	channelScratch
	channelCreate
)

func commonTestChannelFor(development, nativeCodex, ollama bool) commonTestChannel {
	switch {
	case development && nativeCodex && !ollama:
		return channelScratch
	case !nativeCodex:
		return channelCreate
	}
	return channelNone
}

// Codex restricted/isolated-tests and local executors through the Codex CLI
// have no request directory outside the verified policy. A declared mandatory
// test profile then fails before the model start instead of a late
// blocked_unsupported result.
func commonTestsUnreachable(profile, executor string) string {
	return testPreflightSummary("Test environment not_ready: runner request channel: profile_unsupported (executor " + executor +
		", profile " + profile + "). Operator: run this job with the Claude workspace tool, a supervisor-isolated executor " +
		"or the Codex development profile, or remove the mandatory test profile.")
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
List only the runtimes the script needs (as declared in .roadmapper/test-profile.json, e.g. node,npm,tsc,go,python,postgresql,chromium) or omit --requires for the full profile. Each call copies the current worktree without .git and node_modules into a private writable directory outside this sandbox, with a disposable HOME, private loopback and Unix sockets, the prepared offline npm cache (lifecycle scripts disabled) and declared read-only runtimes and fixtures (ROADMAP_FIXTURE_<NAME>). It returns the output and a ROADMAP_TEST_RECEIPT line bound to the candidate tree digest. Cite receipt_sha256 for verified checks. Exit 125 with ROADMAP_TEST_DIAGNOSTIC is an infrastructure result, not a test failure; report it as unverified and do not change the candidate to work around it.

`
