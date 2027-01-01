package main

import (
	"context"
	"log"
	"net"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

// A pull challenge carries only the authorized inputs for observation.
// It has no execution, prompt, session, lease or command.
type workspaceChallenge struct {
	Agent        string  `json:"agent_id"`
	Binding      string  `json:"binding"`
	PackageInput *string `json:"package_input,omitempty"`
	assignment
}

type workspaceObservation struct {
	EnvironmentInputs int  `json:"environment_inputs,omitempty"`
	DevelopmentTests  int  `json:"development_tests,omitempty"`
	ResultContract    int  `json:"result_contract,omitempty"`
	AcceptanceExports int  `json:"acceptance_exports,omitempty"`
	MilestoneExports  int  `json:"milestone_exports,omitempty"`
	VerificationOnly  bool `json:"verification_only,omitempty"`
	PackageRunner     int  `json:"package_runner,omitempty"`
	executionProfile
	Executor  string   `json:"executor"`
	Binding   string   `json:"binding"`
	Code      string   `json:"code"`
	Cause     string   `json:"cause,omitempty"`
	Resource  string   `json:"resource,omitempty"`
	Candidate string   `json:"candidate,omitempty"`
	Required  []string `json:"required,omitempty"`
	Available []string `json:"available,omitempty"`
	Caches    []string `json:"caches,omitempty"`
	Age       int64    `json:"age_ms"`
	checked   time.Time
}

func (q workspaceChallenge) validFor(agent string) bool {
	j := q.assignment
	// PostgreSQL returns canonical UUIDs even for an uppercase agent configuration.
	if !uuidPattern.MatchString(agent) || q.Agent != strings.ToLower(agent) || !uuidPattern.MatchString(j.ID) || !testDigestPattern.MatchString(q.Binding) ||
		!j.validDevelopmentDirectory() || j.ExecutionID != "" || j.Prompt != "" || j.Binding != nil || j.Session != nil ||
		q.PackageInput != nil && j.Type != "CODE" || j.ReviewEnvironment && j.Type != "REVIEW" || j.sealedCandidate() != nil && !j.sealedCandidate().valid(j) {
		return false
	}
	profile := stringValue(j.Profile)
	if profile == "" {
		profile = "restricted"
	}
	switch j.Executor {
	case "codex":
		if j.Type == "VALIDATE" {
			return j.MilestoneReview == nil && profile == "restricted" && validPackageCandidate(j.ExpectedCandidate, len(j.Worktree.Base))
		}
		for _, p := range codexExecutionProfiles {
			if p.Role == j.Type && p.Profile == profile {
				return true
			}
		}
	case "claude", "ollama":
		return (j.Type == "CODE" || j.Type == "REVIEW") && isolatedExecutorRole(j, profile)
	}
	return false
}

func (o *workspaceObservation) describe(report testPreflightReport) {
	o.Candidate = report.Candidate
	o.Cause = report.Reason
	for _, item := range report.Items {
		if item.Kind == "runtime" {
			if item.Mandatory {
				o.Required = append(o.Required, item.Name)
			}
			if item.Status == "ready" {
				o.Available = append(o.Available, item.Name)
			}
		}
		if item.Kind == "cache" && item.Status == "ready" {
			o.Caches = append(o.Caches, item.Name)
		}
		if o.Cause == "" && (item.Mandatory || item.Kind == "isolation") && item.Status != "ready" && item.Status != "notice" {
			o.Cause = item.Reason
			if item.Kind == "runtime" || item.Kind == "cache" {
				o.Resource = item.Name
			}
		}
	}
	if report.NPM != nil && report.NPM.Path != "" {
		o.Caches = append(o.Caches, "npm")
	}
}

// Use the same pinned checkout, export code, manager and tool sandbox as
// the eventual supervisor. Only the supervisor can request a DB lease.
func (a jobAgent) measureWorkspace(ctx context.Context, q workspaceChallenge) (o workspaceObservation) {
	j := q.assignment
	profile := stringValue(j.Profile)
	if profile == "" {
		profile = "restricted"
	}
	o = workspaceObservation{Binding: q.Binding, Executor: j.Executor, executionProfile: executionProfile{j.Type, profile}, Code: "binding_changed"}
	defer func() { o.checked = time.Now() }()
	if !q.validFor(a.id) {
		return
	}
	ctx, cancel := context.WithTimeout(ctx, 9*time.Minute)
	defer cancel()
	stop := func() bool { return ctx.Err() != nil }
	root, err := a.spool.openWorkspace(j.Directory)
	if err != nil {
		o.Code = "workspace_inaccessible"
		return
	}
	defer root.Close()
	if j.sealedCandidate() == nil {
		if !verifyCodeWorktree(a.spool.root.Name(), root, j) {
			return
		}
	} else if !within(a.spool.root.Name(), j.Worktree.Workspace) || j.Worktree.Workspace == a.spool.root.Name() || !j.sealedCandidate().matches(root, j.Worktree) {
		return
	}
	if j.Type == "CODE" && syscall.Faccessat(int(root.Fd()), ".", 7, 0) != nil {
		o.Code = "workspace_inaccessible"
		return
	}
	o.Code = "scratch_unavailable"
	dir, err := os.MkdirTemp(a.spool.path, ".readiness-")
	if err != nil {
		return
	}
	defer func() {
		if os.RemoveAll(dir) != nil {
			o.Code = "scratch_unavailable"
		}
	}()
	scratch, err := os.MkdirTemp("/tmp", "rm-ready-")
	if err != nil {
		return
	}
	defer func(path string) {
		if os.RemoveAll(path) != nil {
			o.Code = "scratch_unavailable"
		}
	}(scratch)
	listener, err := net.Listen("unix", filepath.Join(scratch, "probe.sock"))
	if err != nil {
		return
	}
	listener.Close()
	if administrativeProfile(profile) && !administrativeHost(a.testDBBroker) {
		o.Code = "database_broker_unavailable"
		return
	}
	if (strings.HasPrefix(profile, "development") || administrativeProfile(profile) || j.developmentValidation()) && !developmentAvailable() {
		o.Code = "development_disabled"
		return
	}
	var review *reviewCopy
	original := j.Directory
	if j.privateExport() {
		review, err = prepareBoundExport(root, dir, j, stop)
		if err != nil {
			o.Code = "binding_changed"
			return
		}
		defer func() {
			if cleanupReview(dir) != nil {
				o.Code = "sandbox_export_integrity"
			}
		}()
		if j.sealedCandidate() != nil {
			watch, err := review.watch()
			if err != nil {
				o.Code = "sandbox_export_integrity"
				return
			}
			defer syscall.Close(watch.fd)
			defer func() {
				if !review.verifyExportBinding(watch, nil, stop) || !j.sealedCandidate().matches(root, j.Worktree) {
					o.Code = "sandbox_export_integrity"
				} else if o.Code == "ready" || o.Code == "no_profile" {
					o.MilestoneExports = 1
					if review.acceptanceVerified {
						o.AcceptanceExports = 1
					}
				}
			}()
		}
		if review.setup() != nil {
			return
		}
		j.Directory = review.source
	} else if q.PackageInput != nil && !(codePackage{Input: *q.PackageInput}).matchesInput(root, dir, j) {
		o.Code = "binding_changed"
		return
	} else if j.Type == "CODE" && (j.hasMilestonePlan() || j.ExpectedCandidate != "") && !j.matchesCodeInput(root, dir, j.ExpectedCandidate) {
		o.Code = "binding_changed"
		return
	}
	report, declared, ready := preflightTestEnvironment(root, review, j, dir, stop)
	o.describe(report)
	if !ready {
		o.Code = testEnvironmentCode(report)
		return
	}
	if declared && review == nil && (j.Executor == "ollama" || j.Type == "REVIEW") {
		o.Code = "test_channel_unavailable"
		return
	}
	if review != nil {
		if declared && !review.useTestEnvironment(report) {
			o.Code = "cache_unavailable"
			return
		}
		if problem := review.probeWorkspaceRunner(ctx, report); problem != "" {
			o.Code = problem
			return
		}
	}
	if j.Executor == "codex" {
		home := filepath.Join(a.spool.path, "codex")
		if err := os.Mkdir(home, 0700); err == nil {
			log.Print("Workspace preflight created the private Codex home")
		} else if !os.IsExist(err) {
			o.Code = "home_invalid"
			return
		}
		if !validCodexHome(home) {
			o.Code = "home_invalid"
			return
		}
		binary, problem := executionBinary()
		if problem != "" {
			o.Code = problem
			return
		}
		launch := codexLaunch{binary: binary, home: home, directory: j.Directory, env: codexEnv(home), policy: permissionArgs(developmentFilesystem(j), false)}
		protected := []string{filepath.Join(home, "config.toml")}
		if review != nil {
			scratch = review.scratch
			protected = append(protected, original, j.Worktree.Repository)
		} else if !declared && offlineScratch(j) {
			scratch = ""
		}
		launch.scratch = scratch
		if scratch != "" {
			launch.policy = developmentJobPolicy(j, scratch, a.spool.path)
		}
		var login bool
		if failure := inspectCodexConfig(binary, j.Directory, launch.env, launch.policy, j, scratch, a.spool.path, &login); failure != "" {
			o.Code = executionConfig(failure)
			return
		}
		marker := filepath.Join(dir, "canary")
		if os.WriteFile(marker, []byte("private"), 0600) != nil {
			return
		}
		if code, _, _ := executionSandbox(&launch, marker, review, protected...); code != "" {
			o.Code = code
			return
		}
		if pkg := j.codePackage(); pkg != nil && pkg.direct(j) {
			launch.checkEnv = developmentShellSettings(j, scratch)
			if name, ok := launch.probeDevelopmentTools(ctx, *pkg, scratch); !ok {
				o.Code, o.Resource, o.Cause = "runtime_unavailable", name, "runtime_missing"
				return
			}
			o.Available, o.DevelopmentTests = pkg.TestRuntimes, 1
		}
		if login {
			if code := executionLogin(ctx, &launch); code != "" {
				o.Code = code
				return
			}
		}
	} else if j.Executor == "claude" {
		if status, _ := claudePreflight(ctx, filepath.Join(a.spool.path, "claude")); status != "ready" {
			o.Code = "executor_unavailable"
			return
		}
		if !declared {
			scratch = ""
		}
		cmd, cleanup := (claudeWorkspace{root: root, directory: j.Directory, review: review, job: j, scratch: scratch}).shell(stop)
		if cmd == nil {
			o.Code = "sandbox_bwrap_failed"
			return
		}
		cleanup()
	}
	if stop() {
		o.Code = "sandbox_timeout"
		return
	}
	o.Code = "ready"
	o.ResultContract = 2
	o.EnvironmentInputs = 2
	if pkg := j.codePackage(); pkg != nil && pkg.VerificationOnly && q.PackageInput != nil && j.Executor == "codex" {
		o.VerificationOnly = true
	}
	if declared && q.PackageInput != nil {
		o.PackageRunner = 2
	}
	if j.developmentValidation() {
		o.DevelopmentTests = 1
	}
	if !declared {
		o.Code = "no_profile"
	}
	return
}

// Exercise the actual REVIEW bootstrap, mounts and write monitor. The
// manager verified the functional probes, but REVIEW has its own namespaces.
func (r *reviewCopy) probeWorkspaceRunner(ctx context.Context, report testPreflightReport) string {
	if !r.validComparison() {
		return "sandbox_export_integrity"
	}
	var sample workspaceObservation
	sample.describe(report)
	var output reviewOutput
	if r.runTest(ctx, "candidate", strings.Join(sample.Required, ","), "set -eu\ntest -r .\ntest -w .\ntest -w \"$TMPDIR\"\n", &output, false) == 0 {
		return ""
	}
	if r.testChanged {
		return "sandbox_export_integrity"
	}
	for _, diagnostic := range output.diagnostics {
		switch diagnostic.Reason {
		case "runner_util_linux", "runner_toolchain_contract", "runner_npm_path", "runner_bwrap_path":
			return diagnostic.Reason
		case "namespace_unavailable":
			return "sandbox_userns_denied"
		case "runner_resource_changed":
			return "cache_unavailable"
		case "runtime_chromium":
			return "browser_unavailable"
		case "runtime_temp":
			return "scratch_unavailable"
		}
		if strings.HasPrefix(diagnostic.Reason, "runtime_") {
			return "runtime_unavailable"
		}
	}
	return "sandbox_bwrap_failed"
}

func (o workspaceObservation) log() {
	log.Printf("Workspace preflight executor=%s role=%s profile=%s binding=%s code=%s private scratch and socket probe finished", o.Executor, o.Role, o.Profile, o.Binding, o.Code)
}

type testEvidence struct {
	Version int    `json:"execution_version,omitempty"`
	Reason  string `json:"execution_reason,omitempty"`
	executionProfile
	Executor  string    `json:"executor"`
	Candidate string    `json:"candidate"`
	Receipt   string    `json:"receipt"`
	Exit      int       `json:"exit"`
	Finished  time.Time `json:"finished_at"`
}

func saveTestEvidence(dir string, job assignment, digest, receipt string, code int, reasons ...string) {
	version, reason := 0, ""
	if len(reasons) == 1 {
		version, reason = 2, reasons[0]
	}
	if code < 0 || code > 255 || version == 0 && (code == 124 || code == 125) || job.Type == "HELPER" || !testDigestPattern.MatchString(digest) || !testDigestPattern.MatchString(receipt) {
		return
	}
	profile := stringValue(job.Profile)
	if profile == "" {
		profile = "restricted"
	}
	evidence := testEvidence{version, reason, executionProfile{job.Type, profile}, job.Executor, digest, receipt, code, time.Now().UTC()}
	if saveRecord(dir, "last-test.json", evidence) != nil {
		log.Print("Could not save private test observation")
	}
}
