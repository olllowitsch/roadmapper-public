package main

import (
	"context"
	"crypto/sha256"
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
)

// Codex stays offline. A linked Development test may use the host network
// after live authorization. Other children must have a private network.
const reviewNamespaceProof = "Private REVIEW namespaces verified\n"
const reviewTestReady = "Private REVIEW runtime ready\n"

const reviewPrelude = testRuntimePrelude + `
set -eu
[ "$(id -u)" -ne 0 ]
for ns in pid net mnt user ipc uts; do
 if [ "$ns" = net ] && [ "${ROADMAP_VALIDATION_PROFILE:-}" = development ]; then
   [ "$(readlink /proc/self/ns/net)" = "$1" ]
 else
   [ "$(readlink /proc/self/ns/$ns)" != "$1" ]
 fi
 shift
done
grep -Eq '^NoNewPrivs:[[:blank:]]+1$' /proc/self/status
grep -Eq '^CapEff:[[:blank:]]+0+$' /proc/self/status
[ ! -e /run/credentials ]
[ ! -e .git ]
printf 'Private REVIEW namespaces verified\n'
mkdir -p /tmp/home /tmp/cache 2>/dev/null || runtime_failed temp
runtime_ready "${REVIEW_REQUIREMENTS:-}"
if test "${REVIEW_PROBE:-}" != 1; then
 case "${ROADMAP_VALIDATION_PROFILE:-},${REVIEW_REQUIREMENTS:-}," in
   development,*,npm,*|development,npm,*) runtime_cache ;;
   development,*) ;;
   *) runtime_cache ;;
 esac
fi
printf 'Private REVIEW runtime ready\n'
exec /bin/bash -s
`

func (r *reviewCopy) command(ctx context.Context, source, target, script string, probe ...bool) (*exec.Cmd, error) {
	return r.commandWithDatabase(ctx, source, target, script, nil, "", probe...)
}

func (r *reviewCopy) commandWithDatabase(ctx context.Context, source, target, script string, lease *testDBLease, requirements string, probe ...bool) (*exec.Cmd, error) {
	paths, err := installedRunnerPaths()
	if err != nil {
		return nil, err
	}
	return r.reviewRunnerCommand(ctx, source, target, script, lease, requirements, paths, probe...)
}

func (r *reviewCopy) reviewRunnerCommand(ctx context.Context, source, target, script string, lease *testDBLease, requirements string, paths runnerPaths, probe ...bool) (*exec.Cmd, error) {
	return r.testProcess(ctx, source, target, script, lease, requirements, paths, false, "", probe...)
}

func (r *reviewCopy) testProcess(ctx context.Context, source, target, script string, lease *testDBLease, requirements string, paths runnerPaths, direct bool, environmentView string, probe ...bool) (*exec.Cmd, error) {
	network := "--unshare-net"
	if direct {
		if !developmentAvailable() || r.testJob == nil || r.testJob.Type != "VALIDATE" || target != "candidate" || lease != nil {
			return nil, errTestInput
		}
		network = "--share-net"
	}
	var fsize syscall.Rlimit
	if err := syscall.Getrlimit(syscall.RLIMIT_FSIZE, &fsize); err != nil {
		return nil, fmt.Errorf("read inherited REVIEW file size limit: %w", err)
	}
	// Preserve stricter service limits, including a lower inherited soft limit.
	const maxFileSize = 1 << 30
	fileSizeArg := fmt.Sprintf("--fsize=%d:%d", min(fsize.Cur, maxFileSize), min(fsize.Max, maxFileSize))
	args := []string{"--no-new-privs", "/usr/bin/prlimit", "--core=0", fileSizeArg, "--cpu=2700", "--nofile=4096", "--nproc=2048", "--",
		paths.bwrap, "--unshare-all", "--unshare-user", network, "--unshare-pid", "--new-session", "--die-with-parent", "--cap-drop", "ALL",
		"--clearenv", "--setenv", "HOME", "/tmp/home", "--setenv", "TMPDIR", "/tmp",
		"--setenv", "LANG", "C.UTF-8", "--setenv", "npm_config_cache", "/tmp/cache", "--setenv", "npm_config_offline", "true",
		"--setenv", "REVIEW_REQUIREMENTS", requirements,
		"--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64", "--proc", "/proc", "--dev", "/dev",
		"--size", "4294967296", "--tmpfs", "/tmp", "--bind", source, "/" + target}
	if direct {
		args = append(args, "--setenv", "ROADMAP_VALIDATION_PROFILE", "development")
		if environmentView != "" {
			args = append(args, "--ro-bind", filepath.Join(r.root, "environment.sock"), "/tmp/environment.sock",
				"--setenv", "ROADMAP_TEST_SOCKET", "/tmp/environment.sock", "--setenv", "ROADMAP_TEST_ENVIRONMENT", environmentView)
		}
		if !missing("/etc/resolv.conf") {
			args = append(args, "--ro-bind", "/etc/resolv.conf", "/etc/resolv.conf")
		}
	}
	for _, path := range []string{"/usr/bin", "/usr/lib", "/usr/lib64", "/usr/share", "/usr/local/go", "/etc/fonts", "/etc/ssl/openssl.cnf", "/etc/ssl/certs/ca-certificates.crt"} {
		if !missing(path) {
			args = append(args, "--ro-bind", path, path)
		}
	}
	runtimePath := r.runtimePath
	if runtimePath == "" {
		runtimePath = "/usr/local/go/bin:/usr/bin:/bin"
		if slices.Contains(strings.Split(requirements, ","), "postgresql") {
			runtimePath = "/usr/lib/postgresql/16/bin:" + runtimePath
		}
	}
	args, err := paths.mountTools(args, runtimePath)
	if err != nil {
		return nil, err
	}
	if len(probe) > 0 && probe[0] {
		args = append(args, "--setenv", "REVIEW_PROBE", "1")
	}
	if trustedTestPath(developmentBrowser, true) {
		args = append(args, "--ro-bind", developmentBrowser, developmentBrowser,
			"--setenv", "ROADMAP_PLAYWRIGHT_MODULE", developmentBrowser+"/playwright-core",
			"--setenv", "ROADMAP_CHROMIUM_BIN", developmentBrowser+"/chromium")
	}
	if r.testCache != "" {
		args = append(args, "--ro-bind", r.testCache, "/cache", "--setenv", "ROADMAP_NPM_FIXTURE", "/cache",
			"--setenv", "npm_config_ignore_scripts", "true")
	} else if r.emptyNPM {
		args = append(args, "--setenv", "ROADMAP_EMPTY_NPM_CACHE", "1")
	} else if !r.profiled && trustedTestPath(reviewCache, true) {
		args = append(args, "--ro-bind", reviewCache, "/cache", "--setenv", "ROADMAP_NPM_FIXTURE", "/cache")
	}
	if r.profiled {
		if slices.Contains(r.required, "tsc") {
			args = append(args, "--setenv", "ROADMAP_LOCKED_TSC", "1")
		}
		args = append(args, "--setenv", "npm_config_ignore_scripts", "true", "--setenv", "GOPROXY", "off", "--setenv", "GOSUMDB", "off", "--setenv", "GOTOOLCHAIN", "local", "--setenv", "PIP_NO_INDEX", "1", "--setenv", "PIP_ONLY_BINARY", ":all:", "--setenv", "PIP_REQUIRE_HASHES", "1")
	}
	for _, fixture := range r.testFixtures {
		args = append(args, "--ro-bind", fixture[1], fixture[1], "--setenv", fixture[0], fixture[1])
	}
	if lease != nil {
		const pgHost = "/tmp/roadmapper-pg"
		args = append(args, "--ro-bind", lease.directory, pgHost)
		for _, setting := range lease.settings(pgHost) {
			key, value, _ := strings.Cut(setting, "=")
			args = append(args, "--setenv", key, value)
		}
	}
	for _, name := range []string{"passwd", "group", "hosts"} {
		args = append(args, "--ro-bind", filepath.Join(r.root, name), "/etc/"+name)
	}
	args = append(args, "--remount-ro", "/", "--chdir", "/"+target, "--", "/bin/sh", "-c", reviewPrelude, "review")
	for _, ns := range []string{"pid", "net", "mnt", "user", "ipc", "uts"} {
		id, err := os.Readlink("/proc/self/ns/" + ns)
		if err != nil {
			return nil, err
		}
		args = append(args, id)
	}
	if os.Geteuid() == 0 {
		return nil, errTestInput
	}
	cmd := exec.CommandContext(ctx, "/usr/bin/setpriv", args...)
	cmd.Dir = "/"
	cmd.Env = []string{"PATH=/usr/bin:/bin", "LANG=C.UTF-8"}
	cmd.SysProcAttr = &syscall.SysProcAttr{Pdeathsig: syscall.SIGKILL}
	cmd.Stdin = strings.NewReader(script)
	cmd.WaitDelay = time.Second
	return cmd, nil
}

const reviewClient = `#!/bin/bash
set -eu
request_failed() {
    printf 'ROADMAP_REVIEW_DIAGNOSTIC {"source":"request","kind":"infrastructure","reason":"%s","exit":125}\n' "$1" >&2
    exit 125
}
target=${1-candidate}
requirements=${2-}
checks=${3-}
if [[ "$requirements" == --checks=* && "$#" -eq 2 ]]; then checks=$requirements; requirements=; fi
if [ "$#" -gt 3 ] || { [ -n "$requirements" ] && [[ ! "$requirements" =~ ^--requires=[a-z]+(,[a-z]+)*$ ]]; } ||
   { [ -n "$checks" ] && { [ "$target" != candidate ] || [ "${0##*/}" != review-test ] || [[ ! "$checks" =~ ^--checks=[a-zA-Z0-9_./,-]+$ ]]; }; } ||
   { [ "$target" != candidate ] && [ "$target" != base ] &&
     ! [[ "${0##*/}" == review-test && ( "$target" =~ ^checkpoint-[1-9][0-9]{0,2}$ || ( "$target" =~ ^(AB-[a-f0-9]{60}|form|validate|validate-live|postgres-count)$ && "$#" -eq 1 ) ) ]]; }; then
    echo 'Usage: review-test [candidate|base|checkpoint-N] [--requires=node,npm,tsc,go,python,postgresql,chromium,blender,openblas] [--checks=ID,...]' >&2
    request_failed invalid_request
fi
operation=test
case "${0##*/}" in
    review-service) operation=service ;;
    review-db) operation=database ;;
esac
cd "$TMPDIR"
exec 9>client.lock
flock -n 9 || request_failed request_busy
# A previous client gave up on an accepted request. Its late response belongs
# to that request and is discarded, never returned for a new one.
if test -e abandoned; then
    test -f response || request_failed request_busy
    rm -f response abandoned
fi
if test -e request || test -e running; then request_failed request_busy; fi
rm -f response
if [ "$operation" = service ]; then
    [ -z "$requirements" ] || request_failed invalid_request
    printf 'service %s\n' "$target" > pending
else
    if [ "$operation" = database ]; then target="database $target"; fi
    { printf '%s%s%s\n' "$target" "${requirements:+ ${requirements#--requires=}}" "${checks:+ #${checks#--checks=}}"; cat; } > pending
fi
mv pending request
# Bounded wait: the longest supervisor run (40 min) plus copy
# and final verification, below the 45 min workspace tool call limit. The
# job's inactivity limit is suspended while the request runs (M10.70); the
# optional total limit still applies. A request the
# supervisor never accepted is withdrawn atomically so it can never start
# later; an accepted one is marked abandoned. No verification is reported.
give_up() {
    trap - INT TERM HUP
    if mv -fT request withdrawn 2>/dev/null; then
        rm -f withdrawn
        request_failed "$1"
    fi
    : > abandoned
    request_failed "$2"
}
trap 'give_up request_cancelled request_cancelled' INT TERM HUP
response_deadline=2640
SECONDS=0
until test -f response; do
    [ "$SECONDS" -lt "$response_deadline" ] || give_up supervisor_unavailable response_timeout
    sleep .2
done
trap - INT TERM HUP
tail -n +2 response
exit "$(head -1 response)"
`

func (r *reviewCopy) setup() error {
	uid, gid := os.Geteuid(), os.Getegid()
	for name, value := range map[string]string{
		"passwd": fmt.Sprintf("review:x:%d:%d:REVIEW:/tmp/home:/bin/bash\n", uid, gid),
		"group":  fmt.Sprintf("review:x:%d:\n", gid),
		"hosts":  "127.0.0.1 localhost\n::1 localhost\n",
	} {
		if err := os.WriteFile(filepath.Join(r.root, name), []byte(value), 0600); err != nil {
			return err
		}
	}
	return os.WriteFile(filepath.Join(r.scratch, "review-test"), []byte(reviewClient), 0700)
}

const reviewOutputBytes = 4 << 20

type reviewOutput struct {
	strings.Builder
	development                  bool
	environmentView              string
	diagnostics                  []reviewDiagnostic
	namespaces                   bool
	ready                        bool
	path, stdoutHash, stderrHash string
	overflow                     bool
}

func (out *reviewOutput) Write(p []byte) (int, error) {
	left := reviewOutputBytes - out.Len()
	if len(p) > left {
		out.overflow = true
	}
	if left > 0 {
		out.Builder.Write(p[:min(left, len(p))])
	}
	return len(p), nil
}

// Only the selected, verified tree is made writable. Generated output and
// installer state are discarded after each invocation.
func (r *reviewCopy) testCopy(ctx context.Context, target string) (_ string, _ map[string]reviewFile, failure error) {
	if err := ctx.Err(); err != nil {
		return "", nil, err
	}
	files, ok := r.exportTrees()[target]
	if !ok || !r.validComparison() {
		return "", nil, errTestInput
	}
	source := filepath.Join(filepath.Dir(r.source), target)
	if _, checkpoint := r.checkpoints[target]; checkpoint && !verifyReviewTree(source, files, func() bool { return ctx.Err() != nil }) {
		return "", nil, errTestInput
	}
	export, err := os.Open(source)
	if err != nil {
		return "", nil, err
	}
	defer export.Close()
	dir, err := os.MkdirTemp(r.root, "test-"+target+"-")
	if err != nil {
		return "", nil, err
	}
	complete := false
	defer func() {
		if !complete {
			failure = errors.Join(failure, cleanupReviewTest(dir))
		}
	}()
	root, err := os.Open(dir)
	if err != nil {
		return "", nil, err
	}
	defer root.Close()
	pinned := make(map[string]reviewFile, len(files))
	budget := int64(reviewBlobLimit)
	stop := func() bool { return ctx.Err() != nil }
	for name, want := range files {
		if stop() {
			return "", nil, ctx.Err()
		}
		input, err := openCandidateFile(export, name)
		if err != nil {
			return "", nil, reviewCopyPathError{safeReviewPath(name)}
		}
		err = writeReviewFile(dir, name, want.executable, func(output io.Writer) error {
			n, err := io.Copy(output, io.LimitReader(testCopyReader{input, stop}, budget+1))
			budget -= n
			if budget < 0 {
				return fmt.Errorf("private test copy byte budget exceeded: %w", errTestInput)
			}
			return err
		})
		input.Close()
		if err != nil {
			return "", nil, err
		}
		got, err := inspectBoundReviewFile(root, name, want.oid, &want, stop)
		if err != nil || got.oid != want.oid || got.executable != want.executable {
			return "", nil, reviewCopyPathError{safeReviewPath(name)}
		}
		pinned[name] = got
	}
	complete = true
	return dir, pinned, nil
}

type reviewCopyPathError struct{ path string }

func (e reviewCopyPathError) Error() string { return "private test copy source unavailable" }

var errReviewTestCleanup = errors.New("private test copy cleanup could not be confirmed")

func cleanupReviewTest(source string) error {
	if !developmentMountsSafe([]string{source}) || removeReviewTree(source) != nil || !missing(source) {
		return errReviewTestCleanup
	}
	return nil
}

func (r *reviewCopy) finishTestCopy(source string, out *reviewOutput, code int) int {
	if cleanupReviewTest(source) == nil {
		return code
	}
	r.testChanged = true
	out.diagnostics = append(out.diagnostics, reviewDiagnostic{Kind: "cleanup", Reason: "copy_cleanup"})
	return 125
}

func watchReviewTest(source string, additional ...string) (*reviewWatch, error) {
	watch, err := newReviewWatch()
	if err != nil {
		return nil, err
	}
	for _, name := range append([]string{"node_modules", "dist", "build", "target", "coverage", ".next", ".cache", "out"}, additional...) {
		if missing(filepath.Join(source, name)) {
			watch.outputs[name] = true
		}
	}
	if err := watch.addTree(source, ""); err != nil {
		syscall.Close(watch.fd)
		return nil, err
	}
	return watch, nil
}

// A silent test must have a wall-clock bound of its own. The client's wait
// deadline and the runner CPU limit cannot stop a sleeping child.
func testRunContext(ctx context.Context, developmentReview bool) (context.Context, context.CancelFunc) {
	limit := 40 * time.Minute
	if developmentReview {
		limit = 10 * time.Minute
	}
	return context.WithTimeout(ctx, limit)
}

func (r *reviewCopy) runTest(ctx context.Context, target, requirements, script string, out *reviewOutput, developmentReview bool, openDB ...func(context.Context, string) (*testDBLease, error)) (code int) {
	var process *os.ProcessState
	requirements = strings.Join(r.runtimeNames(requirements), ",")
	add := func(kind, reason string) {
		out.diagnostics = append(out.diagnostics, reviewDiagnostic{Kind: kind, Reason: reason})
	}
	defer func() {
		for i := range out.diagnostics {
			d := &out.diagnostics[i]
			d.Source, d.Exit = target, code
			if _, ok := r.checkpoints[target]; ok {
				// Keep the existing diagnostic wire enum. Qualify the path
				// with the exact export role, never attribute it to candidate.
				d.Source = "exports"
				d.Path = safeReviewPath(filepath.Join(target, d.Path))
				if d.Path == "" {
					d.Path = target
				}
			}
			d.setProcessStatus(process)
			r.recordDiagnostic(*d)
		}
	}()
	if !r.resourcesIntact(ctx) {
		add("infrastructure", "runner_resource_changed")
		return 125
	}
	defer func() {
		if !r.resourcesIntact(ctx) {
			add("infrastructure", "runner_resource_changed")
			code = 125
		}
	}()
	if r.testChanged {
		add("integrity", "prior_integrity_failure")
		return 125
	}
	defer r.limitWatch.begin()()
	copyCtx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	source, files, err := r.testCopy(copyCtx, target)
	copyTimeout := copyCtx.Err() == context.DeadlineExceeded
	cancel()
	if err != nil {
		r.testChanged = true
		var pathError reviewCopyPathError
		switch {
		case copyTimeout:
			add("timeout", "copy_timeout")
		case errors.As(err, &pathError):
			out.diagnostics = append(out.diagnostics, reviewDiagnostic{Kind: "integrity", Reason: "copy_failed", Path: pathError.path})
		default:
			add("integrity", "copy_failed")
		}
		if errors.Is(err, errReviewTestCleanup) {
			add("cleanup", "copy_cleanup")
		}
		return 125
	}
	defer func() {
		if ctx.Err() != nil {
			// The supervisor removes the job root after reaping sandbox descendants.
			return
		}
		code = r.finishTestCopy(source, out, code)
	}()
	var testDirs []string
	if developmentReview {
		testDirs = []string{".review-tests"}
	}
	watch, err := watchReviewTest(source, testDirs...)
	if err != nil {
		r.testChanged = true
		out.diagnostics = append(out.diagnostics, reviewDiagnostic{
			Kind: "integrity", Reason: "monitor_setup", Path: reviewWatchPath(source, "", err),
		})
		return 125
	}
	defer syscall.Close(watch.fd)
	runCtx, stop := testRunContext(ctx, developmentReview)
	defer stop()
	var lease *testDBLease
	if len(openDB) > 0 {
		started := time.Now()
		lease, err = openDB[0](runCtx, target)
		if err != nil {
			add("infrastructure", "database_unavailable")
			return 125
		}
		defer func() {
			if cleanupErr := lease.close(); cleanupErr != nil {
				r.testChanged = true
				code = 125
				add("cleanup", "database_cleanup")
			}
			fmt.Fprintf(out, "PostgreSQL test lease exit=%d duration_ms=%d source=%s\n", code, time.Since(started).Milliseconds(), target)
		}()
	}
	paths, err := installedRunnerPaths()
	if err != nil {
		add("infrastructure", runnerProblemReason(err))
		return 125
	}
	cmd, err := r.testProcess(runCtx, source, target, script, lease, requirements, paths, out.development, out.environmentView)
	if err != nil {
		add("infrastructure", runnerProblemReason(err))
		return 125
	}
	for i, arg := range cmd.Args {
		if arg == "--setenv" && i+2 < len(cmd.Args) && cmd.Args[i+1] == "PATH" {
			out.path = cmd.Args[i+2]
		}
	}
	var stderr reviewOutput
	cmd.Stdout, cmd.Stderr = out, &stderr
	runErr, interrupted := r.runWatchedTest(ctx, watch, cmd, out)
	process = cmd.ProcessState
	if interrupted {
		return 125
	}
	timedOut := runCtx.Err() == context.DeadlineExceeded
	namespaceOutput, namespaces := strings.CutPrefix(out.String(), reviewNamespaceProof)
	out.namespaces = namespaces
	ready := namespaces && strings.HasPrefix(namespaceOutput, reviewTestReady)
	if ready {
		out.ready = true
		out.stdoutHash = regressionHash(strings.TrimPrefix(namespaceOutput, reviewTestReady))
		out.stderrHash = regressionHash(stderr.String())
		if out.overflow || stderr.overflow || out.Len()+stderr.Len()+len("\n[REVIEW stderr]\n") > reviewOutputBytes {
			out.ready = false
			out.overflow = true
			add("infrastructure", "output_budget")
		}
	}
	if out.ready && stderr.Len() != 0 {
		fmt.Fprintf(out, "\n[REVIEW stderr]\n%s", stderr.String())
	}
	if !ready {
		reason := "runner_start"
		for _, resource := range []string{"temp", "node", "tsc", "python", "blender", "openblas", "chromium", "npm", "go", "postgresql"} {
			if namespaces && strings.HasPrefix(stderr.String(), "Roadmapper runtime preflight: "+resource+"\n") {
				reason = "runtime_" + resource
				break
			}
		}
		if reviewNamespaceDenied(stderr.String()) {
			reason = "namespace_unavailable"
		} else if output := stderr.String(); strings.HasPrefix(output, "bwrap:") ||
			strings.HasPrefix(output, "prlimit: failed to execute") {
			reason = "runner_bwrap_start"
		}
		out.Reset() // Unstructured bootstrap errors can contain private host paths.
		if !timedOut {
			add("infrastructure", reason)
		}
	}
	if timedOut {
		r.testChanged = true
		add("timeout", "test_timeout")
	}
	if errors.Is(runErr, exec.ErrWaitDelay) {
		r.testChanged = true
		add("cleanup", "process_cleanup")
	}
	verifyCtx, cancelVerification := context.WithTimeout(ctx, 2*time.Minute)
	defer cancelVerification()
	if issue := reviewFileIssue(source, files, func() bool { return verifyCtx.Err() != nil }); issue != nil {
		r.testChanged = true
		out.diagnostics = append(out.diagnostics, *issue)
	}
	if r.testChanged {
		if timedOut && len(out.diagnostics) == 1 {
			return 124
		}
		return 125
	}
	if !out.ready {
		return 125
	}
	if process == nil || process.ExitCode() < 0 {
		add("test", "test_signal")
		return 125
	}
	if process.ExitCode() != 0 {
		add("test", "test_exit")
	}
	return process.ExitCode()
}

func validationBlocked(code int, diagnostics []reviewDiagnostic) bool {
	return code != 0 && slices.ContainsFunc(diagnostics, func(d reviewDiagnostic) bool {
		return d.Kind != "test"
	})
}

func (r *reviewCopy) resourcesIntact(ctx context.Context) bool {
	for _, resource := range r.resources {
		actual, err := testTreeDigest(resource[0], func() bool { return ctx.Err() != nil })
		if err != nil || actual != resource[1] {
			return false
		}
	}
	return true
}

func reviewNamespaceDenied(output string) bool {
	for _, message := range []string{"No permissions to create new namespace", "Creating new namespace failed: Operation not permitted",
		"setting up uid map", "loopback: Failed RTM_NEWADDR"} {
		if strings.HasPrefix(output, "bwrap: "+message) {
			return true
		}
	}
	return false
}

func (r *reviewCopy) runWatchedTest(ctx context.Context, watch *reviewWatch, cmd *exec.Cmd, out *reviewOutput) (error, bool) {
	stopWatch := watch.monitor()
	err := cmd.Run()
	issue := stopWatch()
	interrupted := ctx.Err() != nil
	if interrupted {
		r.testChanged = true
		out.diagnostics = append(out.diagnostics, reviewDiagnostic{Kind: "infrastructure", Reason: "runner_interrupted"})
	}
	if issue != nil {
		r.testChanged = true
		out.diagnostics = append(out.diagnostics, *issue)
	}
	return err, interrupted
}

func (w *reviewWatch) monitor() func() *reviewDiagnostic {
	watchDone := make(chan struct{})

	watchResult := make(chan *reviewDiagnostic, 1)
	go func() {
		ticker := time.NewTicker(20 * time.Millisecond)
		defer ticker.Stop()
		var first *reviewDiagnostic
		poll := func() {
			if issue := w.drain(nil); issue != nil && (first == nil || issue.Reason == "monitor_overflow" || first.Reason == "source_event" && issue.Reason != "source_event") {
				first = issue
			}
		}
		for {
			select {
			case <-ticker.C:
				poll()
			case <-watchDone:
				poll()
				watchResult <- first
				return
			}
		}
	}()
	return func() *reviewDiagnostic {
		close(watchDone)
		return <-watchResult
	}
}

func reviewFileIssue(source string, files map[string]reviewFile, stop func() bool) *reviewDiagnostic {
	root, err := os.Open(source)
	if err != nil {
		return &reviewDiagnostic{Kind: "integrity", Reason: "source_unreadable"}
	}
	defer root.Close()
	for name, want := range files {
		got, err := inspectBoundReviewFile(root, name, want.oid, &want, stop)
		var reason string
		switch {
		case stop():
			return &reviewDiagnostic{Kind: "integrity", Reason: "verification_incomplete"}
		case errors.Is(err, os.ErrNotExist):
			reason = "source_missing"
		case err != nil:
			reason = "source_unreadable"
		case got.mode != want.mode:
			reason = "source_mode"
		case got.size != want.size || got.oid != want.oid:
			reason = "source_hash"
		case got.inode != want.inode || got.changed != want.changed:
			reason = "source_metadata"
		}
		if reason != "" {
			return &reviewDiagnostic{Kind: "integrity", Reason: reason, Path: safeReviewPath(name)}
		}
	}
	return nil
}

func reviewFilesUnchanged(source string, files map[string]reviewFile, stop func() bool) bool {
	return reviewFileIssue(source, files, stop) == nil
}

// A model cannot request host networking. Only the server's authenticated
// prepare reply for the frozen form and current permission may select it.
// Refuse mixed profiles, stale agents and unbound or unlinked checks.
func (r *reviewCopy) validationRoute(checks []string, profile string, tools []string, out *reviewOutput) bool {
	if r.testJob == nil {
		return false
	}
	order := r.testJob.validationOrder()
	if order == nil || !order.matchesRoute(checks, profile) {
		return false
	}
	if profile == "" {
		return true
	}
	if !developmentAvailable() || len(tools) != 0 && !(codePackage{TestRuntimes: tools}).validRuntimes() {
		return false
	}
	out.development = true
	return true
}

func (d *validationOrder) matchesRoute(checks []string, profile string) bool {
	if len(checks) == 0 || profile != "" && (profile != "development" || d.Private == nil) {
		return false
	}
	for _, id := range checks {
		if d.Private != nil && !d.points[id] || d.development[id] != (profile == "development") {
			return false
		}
	}
	return true
}

func (r *reviewCopy) serve(ctx context.Context, log func([]byte)) {
	r.serveReview(ctx, log, nil, nil)
}

func (r *reviewCopy) recordAdministrativeExit(code int) {
	// The administrative client reserves these exits even when the script returned them.
	r.administrativeBlocked = r.administrativeBlocked || code == 124 || code == 125
}

func (r *reviewCopy) serveReview(ctx context.Context, log func([]byte), service func(context.Context, string, io.Writer) int, database func(context.Context, string) (*testDBLease, error)) {
	ticker := time.NewTicker(processPoll)
	defer ticker.Stop()
	scratch, err := os.Open(r.scratch)
	if err != nil {
		return
	}
	defer scratch.Close()
	path := func(name string) string { return filepath.Join(r.scratch, name) }
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		if os.Rename(path("request"), path("running")) != nil {
			continue
		}
		code := 125
		target, requirements := "unknown", ""
		serviceRequest, databaseRequest, controlRequest := false, false, false
		var requestDigest [32]byte
		var checks []string
		var validationStamp string
		requestIssue := "invalid_request"
		started := time.Now()
		var out reviewOutput
		file, err := openCandidateFile(scratch, "running")
		if err == nil {
			const scriptLimit = 128 * 1024
			body, err := io.ReadAll(io.LimitReader(file, int64(2*scriptLimit+1)))
			file.Close()
			role, script, ok := strings.Cut(string(body), "\n")
			originalRole := role
			operation := ""
			for _, prefix := range []string{"database ", "service "} {
				if after, is := strings.CutPrefix(role, prefix); is {
					operation, role = strings.TrimSpace(prefix), after
					break
				}
			}
			role, names, linked := strings.Cut(role, " #")
			if linked {
				checks = requestedChecks(names)
			}
			role, requested, _ := strings.Cut(role, " ")
			_, checkpoint := r.checkpoints[role]
			if len(body) > 2*scriptLimit || len(script) > scriptLimit {
				requestIssue = "request_budget"
			}
			valid := err == nil && ok && requestIssue != "request_budget" &&
				(!linked || checks != nil && operation == "" && role == "candidate" && strings.TrimSpace(script) != "") && (role == "base" || role == "candidate" || checkpoint && operation == "") && validTestRequirements(requested)
			if err == nil && ok && requestIssue != "request_budget" && r.drafts != nil && r.drafts.accepts(role) && originalRole == role {
				target, controlRequest = role, true
				code = r.draftRequest(ctx, role, script, &out)
			} else if err == nil && ok && !linked && requestIssue != "request_budget" && operation == "" && requested == "" &&
				strings.HasPrefix(role, "AB-") && r.regressions != nil {
				target, controlRequest = role, true
				code = r.regressions.request(ctx, r, role, script, &out)
			} else if valid && operation == "" {
				target, requirements = role, requested
				requestDigest = sha256.Sum256([]byte(script))
				if linked && r.drafts != nil && r.drafts.postgres {
					var prepared strings.Builder
					validationStamp, _ = r.validationCall(ctx, map[string]any{"kind": "prepare", "checks": checks}, &prepared)
					var route struct {
						Profile     string   `json:"execution_profile"`
						Environment bool     `json:"project_environment"`
						Tools       []string `json:"test_runtimes"`
					}
					if json.Unmarshal([]byte(prepared.String()), &route) != nil ||
						!r.validationRoute(checks, route.Profile, route.Tools, &out) {
						validationStamp = ""
					}
					if route.Environment {
						if !out.development || r.environmentView == "" || r.environment == nil {
							validationStamp = ""
						}
						out.environmentView = r.environmentView
					}
					if out.development {
						requirements = strings.Join(mergeTools(requested, route.Tools), ",")
					}
					if !testDigestPattern.MatchString(validationStamp) {
						fmt.Fprintln(&out, "VALIDATE checks unavailable. Read the current form and use its element IDs.")
						controlRequest = true
					}
				}
				checkStand := func() bool {
					if out.environmentView == "" {
						return true
					}
					if reason := r.environment.check("prepare", r.observed); reason != "" {
						fmt.Fprintln(&out, "Test environment ·", reason)
						controlRequest, code = true, 125
						return false
					}
					return true
				}
				if !controlRequest && checkStand() {
					code = r.runTest(ctx, target, requirements, script, &out, service != nil)
					checkStand()
				}
			} else if valid && database != nil && operation == "database" {
				databaseRequest = true
				target, requirements = role, requested
				requestDigest = sha256.Sum256([]byte(script))
				code = r.runTest(ctx, target, requirements, script, &out, true, database)
			} else if valid && service != nil && script == "" && operation == "service" && requested == "" {
				serviceRequest = true
				target = role
				if r.testChanged {
					diagnostic := reviewDiagnostic{Source: target, Kind: "integrity", Reason: "prior_integrity_failure", Exit: 125}
					out.diagnostics = append(out.diagnostics, diagnostic)
					r.recordDiagnostic(diagnostic)
				} else {
					code = service(ctx, target, &out)
				}
			}
		}
		if target == "unknown" {
			diagnostic := reviewDiagnostic{Source: "request", Kind: "infrastructure", Reason: requestIssue, Exit: 125}
			out.diagnostics = append(out.diagnostics, diagnostic)
			r.recordDiagnostic(diagnostic)
		}
		verified := out.namespaces
		if !verified && !serviceRequest && !controlRequest && code != 124 {
			code = 125
		}
		var reply strings.Builder
		body := out.String()
		if verified && strings.HasPrefix(body, reviewNamespaceProof+reviewTestReady) {
			reply.WriteString(reviewNamespaceProof)
			body = strings.TrimPrefix(body, reviewNamespaceProof+reviewTestReady)
		}
		for _, diagnostic := range out.diagnostics {
			reply.Write(diagnostic.line())
		}
		reply.WriteString(body)
		if !databaseRequest && !serviceRequest && !controlRequest && target == "candidate" && checks != nil {
			var record strings.Builder
			attempt := r.recordAttempt(checks, fmt.Sprintf("%x", requestDigest), requirements, started, code, &out, &record)
			if validationStamp != "" && validationBlocked(code, out.diagnostics) {
				// Process exit codes alone (including 124/125) are not an
				// infrastructure diagnosis. Only forward supervisor failures.
				r.validationCall(ctx, map[string]any{"kind": "blocked", "checks": checks, "stamp": validationStamp}, io.Discard)
			}
			if validationStamp != "" && code == 0 {
				operation := map[string]any{"kind": "record", "stamp": validationStamp, "attempt": attempt}
				if _, status := r.validationCall(ctx, operation, io.Discard); status != 0 || attempt == nil {
					code = 125
					record.Reset()
					fmt.Fprintln(&reply, "VALIDATE proof unavailable or inputs changed. Read the form and rerun.")
				}
			}
			reply.WriteString(record.String())
		}
		if out.overflow {
			reply.WriteString("\n[REVIEW output exceeds 4194304 byte budget]\n")
		}
		outputDigest := sha256.Sum256([]byte(reply.String()))
		if r.evidence != nil && verified && out.ready && !serviceRequest && !databaseRequest && !r.testChanged && target == "candidate" &&
			!slices.ContainsFunc(out.diagnostics, func(d reviewDiagnostic) bool { return d.Reason != "test_exit" }) {
			r.evidence(fmt.Sprintf("%x", sha256.Sum256(fmt.Appendf(nil, "%s/%s/%x/%x/%d", r.observed, r.comparisonHash, requestDigest, outputDigest, code))), code)
		}
		if databaseRequest {
			r.recordAdministrativeExit(code)
			log(fmt.Appendf(nil, "REVIEW administrative PostgreSQL exit=%d source=%s request_sha256=%x output_sha256=%x requires=%q\n", code, target, requestDigest, outputDigest, requirements))
		} else if serviceRequest {
			log(fmt.Appendf(nil, "REVIEW separate service exit=%d source=%s output_sha256=%x captured=%d bytes\n", code, target, outputDigest, out.Len()))
		} else if !controlRequest {
			log(fmt.Appendf(nil, "REVIEW private test namespaces=%t exit=%d source=%s request_sha256=%x output_sha256=%x captured=%d bytes requires=%q\n", verified, code, target, requestDigest, outputDigest, out.Len(), requirements))
		}
		// Publish by rename from the inaccessible parent. Never follow a response
		// symlink, FIFO or hard link created by a sandboxed command.
		temp := filepath.Join(r.root, "reply")
		if os.Remove(path("running")) != nil || os.WriteFile(temp, []byte(fmt.Sprintf("%d\n%s", code, reply.String())), 0600) != nil ||
			os.Rename(temp, path("response")) != nil {
			return
		}
	}
}
