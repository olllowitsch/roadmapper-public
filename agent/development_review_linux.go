package main

import (
	"context"
	"encoding/base64"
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

// Development REVIEWs use the configured execution limits (M10.70; previously a fixed hour).

const developmentReviewProbe = `set -eu
report_version() {
 name=$1
 shift
 if ! output=$("$@" 2>&1); then
    printf '%s version probe failed: %s\n' "$name" "$output" >&2
    exit 125
 fi
 printf 'REVIEW tool %s: %s\n' "$name" "$(printf '%s\n' "$output" | tail -n 1)"
}
if [ "${ROADMAP_REVIEW_SERVICE_REQUIRED:-}" = 1 ]; then
    report_version codex /usr/bin/codex --version
fi
report_version node node --version
report_version npm npm --version
report_version postgres /usr/lib/postgresql/16/bin/postgres --version
/usr/lib/postgresql/16/bin/initdb --version
report_version chromium "$ROADMAP_CHROMIUM_BIN" --version
if ! node -e 'require(process.env.ROADMAP_PLAYWRIGHT_MODULE)' ||
   ! "$ROADMAP_CHROMIUM_BIN" --headless --no-sandbox --disable-gpu --disable-dev-shm-usage \
     --dump-dom 'data:text/html,<p>ready</p>' 2>/dev/null | grep -q '<p>ready</p>'; then
   printf 'Chromium functional probe failed\n' >&2
   exit 125
fi
node -e 'const net = require("node:net"); const tcp = net.createServer(); const unix = net.createServer(); tcp.listen(0, "127.0.0.1", () => tcp.close()); unix.listen("/tmp/review-probe.sock", () => unix.close());'
`

var reviewToolVersion = regexp.MustCompile(`^(?:codex-cli |postgres \(PostgreSQL\) |v)?[0-9]{1,6}\.[0-9]{1,6}(?:\.[0-9]{1,6})?`)

func developmentReviewVersionDiagnostic(output string) string {
	// Match the fixed service harness policy for tools shared with this runner.
	probes := []struct {
		name, expected string
		exact          bool
	}{
		{"codex", "codex-cli 0.173.0", true},
		{"node", "v24.", false},
		{"npm", "11.", false},
		{"postgres", "postgres (PostgreSQL) 16.", false},
	}
	for _, probe := range probes {
		prefix := "REVIEW tool " + probe.name + ": "
		_, version, found := strings.Cut("\n"+output, "\n"+prefix)
		if !found {
			return fmt.Sprintf("Private Development REVIEW did not report the %s version.", probe.name)
		}
		version, _, _ = strings.Cut(version, "\n")
		version = strings.TrimSpace(version)
		if (probe.exact && version != probe.expected) || (!probe.exact && !strings.HasPrefix(version, probe.expected)) {
			actual := reviewToolVersion.FindString(version)
			if actual == "" {
				actual = "unrecognized"
			}
			return fmt.Sprintf("Incompatible %s version in the private Development REVIEW runner (expected %s, found %s).",
				probe.name, probe.expected, actual)
		}
	}
	return ""
}

func (r *reviewCopy) probeDevelopmentReviewTools(ctx context.Context, requiredService bool) (code, detail string) {
	if !developmentAvailable() {
		return "development_disabled", "The development host has not been enabled by the operator."
	}
	paths, err := installedRunnerPaths()
	if err != nil {
		return "test_environment_unavailable", "Private Development REVIEW toolchain: " + runnerProblemReason(err) + "."
	}
	for _, path := range []string{
		"/usr/bin/flock", "/usr/bin/git", "/usr/local/go/bin/go",
		"/usr/lib/postgresql/16/bin/postgres", "/usr/lib/postgresql/16/bin/initdb",
		"/usr/lib/postgresql/16/bin/pg_ctl", "/usr/lib/postgresql/16/bin/psql",
	} {
		if syscall.Access(path, 1) != nil {
			return "test_environment_unavailable", "Development REVIEW is missing a required Git, Go, PostgreSQL or locking tool."
		}
	}
	const browserUnavailable = "The managed Chromium and Playwright bundle is unavailable."
	if !reviewBrowserAvailable() {
		return "browser_unavailable", browserUnavailable
	}
	probe, err := os.MkdirTemp(r.root, "probe-")
	if err != nil {
		return "test_environment_unavailable", "Could not allocate a private Development REVIEW preflight directory."
	}
	defer func() {
		if !developmentMountsSafe([]string{probe}) || removeReviewTree(probe) != nil {
			code, detail = "test_environment_unavailable", "Private Development REVIEW preflight cleanup could not be confirmed."
		}
	}()
	ctx, stop := context.WithTimeout(ctx, 20*time.Second)
	defer stop()
	script := developmentReviewProbe
	if requiredService {
		script = "ROADMAP_REVIEW_SERVICE_REQUIRED=1\n" + script
		if paths.node != "" {
			// The separate strict service has its own probe. Verify the shared
			// CLI version here without mounting a model client into the test runner.
			native := filepath.Join(filepath.Dir(filepath.Dir(paths.bwrap)), "bin/codex")
			if !trustedTestPath(native, false) {
				return "binary_inaccessible", "Development REVIEW requires the verified native Codex CLI."
			}
			command := exec.CommandContext(ctx, native, "--version")
			command.Dir = probe
			command.Env = []string{"PATH=/usr/bin:/bin", "HOME=" + probe, "CODEX_HOME=" + probe}
			version, err := command.Output()
			if err != nil || strings.TrimSpace(string(version)) != "codex-cli 0.173.0" {
				return "profile_invalid", "Development REVIEW requires codex-cli 0.173.0."
			}
			script = "printf '%s\n' 'REVIEW tool codex: codex-cli 0.173.0'\n" + developmentReviewProbe
		}
	}
	cmd, err := r.reviewRunnerCommand(ctx, probe, "candidate", script, nil, "", paths, true)
	var out, stderr reviewOutput
	if err == nil {
		cmd.Stdout, cmd.Stderr = &out, &stderr
		err = cmd.Run()
	}
	if err != nil || !strings.HasPrefix(out.String(), "Private REVIEW namespaces verified\n") {
		diagnostic := out.String() + stderr.String()
		if strings.Contains(diagnostic, "chromium version probe failed:") || strings.Contains(diagnostic, "Chromium functional probe failed") {
			return "browser_unavailable", browserUnavailable
		}
		if code := sandboxProbeCode("cli_sandbox_exit", diagnostic, appArmorUsernsRestricted()); code != "sandbox_probe_failed" {
			return code, "Private REVIEW runner sandbox setup failed."
		}
		return "test_environment_unavailable", "Private namespace, tool or loopback preflight failed."
	}
	if requiredService {
		if diagnostic := developmentReviewVersionDiagnostic(out.String()); diagnostic != "" {
			return "test_environment_unavailable", diagnostic
		}
	}
	return "", ""
}

func probeReviewToolsForAssignment(ctx context.Context, job assignment, probe func(context.Context, bool) (string, string)) (string, string) {
	return probe(ctx, len(job.requiredStrictReviewRoles()) != 0)
}

func (r *reviewCopy) developmentReviewPreflight(job assignment, cancelled func() bool) (*strictReviewReport, string, string) {
	blocked := func(code, detail string) (*strictReviewReport, string, string) {
		return &strictReviewReport{State: "blocked", Detail: detail}, "base", code
	}
	for role := range r.exportTrees() {
		root := filepath.Join(filepath.Dir(r.source), role)
		if !missing(filepath.Join(root, ".review-tests")) {
			return blocked("test_environment_unavailable", "The exported tree already uses the reserved .review-tests directory.")
		}
	}
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	go func() {
		ticker := time.NewTicker(processPoll)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				if cancelled() {
					stop()
					return
				}
			}
		}
	}()
	if code, detail := probeReviewToolsForAssignment(ctx, job, r.probeDevelopmentReviewTools); code != "" {
		return blocked(code, detail)
	}
	if report, role := r.developmentServicePreflight(job, cancelled); report != nil {
		return report, role, "test_environment_unavailable"
	}
	if err := os.WriteFile(filepath.Join(r.scratch, "review-service"), []byte(reviewClient), 0700); err != nil {
		return blocked("test_environment_unavailable", "Could not install the job-local strict REVIEW request client.")
	}
	return nil, "", ""
}

func (r *reviewCopy) developmentServicePreflight(job assignment, cancelled func() bool) (*strictReviewReport, string) {
	// Check only the required roles, without uploading a tree.
	for _, role := range job.requiredStrictReviewRoles() {
		if service := r.reviewServicePreflight(job, cancelled, role); service != nil {
			return service, role
		}
	}
	return nil, ""
}

func (r *reviewCopy) reviewServicePreflight(job assignment, cancelled func() bool, role string) *strictReviewReport {
	service := r.strictExchange(job, cancelled, 75*time.Second, role, true)
	if service.State == strictWorkerReady {
		return nil
	}
	if service.State == "unavailable" {
		service.State = "blocked"
		if service.Detail == "" {
			service.Detail = "The configured separate strict REVIEW socket is unavailable."
		}
	}
	return service
}

func reviewServiceAttempted(report *strictReviewReport) bool {
	return report != nil && (report.State != "unavailable" || report.Detail != "")
}

func (r *reviewCopy) runReviewService(ctx context.Context, job assignment, pair *strictReviewReport, source string, out io.Writer) int {
	slot := &pair.Base
	switch source {
	case "base":
	case "candidate":
		slot = &pair.Candidate
	default:
		fmt.Fprintln(out, "REVIEW service · Unsupported source role.")
		return 125
	}
	if reviewServiceAttempted(*slot) {
		fmt.Fprintln(out, "REVIEW service · This source role already has a service response.")
		return 125
	}
	if !r.validComparison() {
		*slot = &strictReviewReport{State: "invalid", Detail: "The private REVIEW exports no longer match their binding."}
		fmt.Fprintln(out, "REVIEW service · Invalid source binding.")
		return 125
	}
	defer r.limitWatch.begin()()
	cancelled := func() bool { return ctx.Err() != nil }
	report := r.reviewServicePreflight(job, cancelled, source)
	preflightFailed := report != nil
	if !preflightFailed {
		report = r.strictSource(job, cancelled, 26*time.Minute, source)
	}
	*slot = report
	if report.State != "reported" {
		if report.State == "unavailable" {
			report.Detail = "The configured separate strict REVIEW socket is unavailable."
		}
		fmt.Fprintf(out, "REVIEW service · %s · %s\n%s\n", source, report.State, report.Detail)
		if report.State == "timeout" {
			return 124
		}
		return 125
	}
	raw, err := base64.StdEncoding.DecodeString(report.Payload)
	var receipt struct {
		Binding       strictReviewBinding
		State, Reason string
	}
	expected := r.strictBinding(job, os.Getenv("ROADMAP_STRICT_REVIEW_AGENT"), source)
	if err != nil || json.Unmarshal(raw, &receipt) != nil || receipt.Binding != expected ||
		((receipt.State == "pass" || receipt.State == "fail") && (preflightFailed || !strictExecuted(report, expected))) {
		*slot = &strictReviewReport{State: "invalid"}
		fmt.Fprintln(out, "REVIEW service · Invalid response binding.")
		return 125
	}
	switch receipt.State {
	case "pass":
		fmt.Fprintf(out, "REVIEW service · %s · Receipt collected. The server verifies the signature and test plan after REVIEW.\n", source)
		return 0
	case "fail":
		fmt.Fprintf(out, "REVIEW service · %s · Reported failure, pending server verification.\n%s\n", source, receipt.Reason)
		return 1
	case "timeout":
		fmt.Fprintf(out, "REVIEW service · %s · Reported timeout.\n%s\n", source, receipt.Reason)
		return 124
	default:
		fmt.Fprintf(out, "REVIEW service · %s · Service did not complete the test.\n%s\n", source, receipt.Reason)
		return 125
	}
}
