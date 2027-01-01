package main

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync/atomic"
	"syscall"
	"time"
)

type executionProfile struct {
	Role    string `json:"job_type"`
	Profile string `json:"profile"`
}

type executionProbe struct {
	executionProfile
	Code       string `json:"code"`
	CLIVersion string `json:"cli_version,omitempty"`
	AgeMillis  int64  `json:"age_ms"`
	checked    time.Time
}

var codexExecutionProfiles = []executionProfile{
	{"CODE", "restricted"}, {"CODE", "isolated-tests"}, {"CODE", "development"}, {"CODE", "development-db"},
	{"REVIEW", "restricted"}, {"REVIEW", "isolated-tests"}, {"REVIEW", "development-review"}, {"REVIEW", "administrative-review"},
	{"VALIDATE", "restricted"},
}

func (job assignment) executionReadinessApplies() bool {
	return job.Executor == "codex" && (job.Type == "CODE" || job.Type == "REVIEW" || job.Type == "VALIDATE")
}

func (job assignment) readinessFailure(code, failure string) *jobResult {
	result := jobFailure(failure)
	if job.executionReadinessApplies() {
		result.ExecutionPreflight = code
	}
	return result
}

// LookPath can collapse inaccessible entries into ENOENT. Check candidate
// metadata, without invoking any alternate executable or publishing its path.
func executionBinary() (string, string) {
	binary, _ := findCodex()
	if binary != "" {
		return binary, ""
	}
	for directory := range strings.SplitSeq(os.Getenv("PATH"), string(os.PathListSeparator)) {
		path := filepath.Join(directory, "codex")
		if _, err := os.Lstat(path); err == nil || errors.Is(err, os.ErrPermission) {
			return "", "binary_inaccessible"
		}
	}
	return "", "binary_missing"
}

var numericCLIVersion = regexp.MustCompile(`^[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}`)

func executionLogin(ctx context.Context, launch *codexLaunch) string {
	switch probeCodexIn(ctx, launch.home, launch.directory, launch.binary, false) {
	case "login_present":
		return ""
	case "not_logged_in":
		return "login_required"
	default:
		return "login_check_failed"
	}
}

func executionConfig(failure string) string {
	switch failure {
	case "codex_binary_launch":
		return "binary_launch_failed"
	case "codex_profile_conflict":
		return "profile_conflict"
	case "codex_profile_external_tools":
		return "profile_external_tools"
	default:
		return "profile_invalid"
	}
}

func executionSandbox(launch *codexLaunch, marker string, review *reviewCopy, inaccessible ...string) (string, string, *os.ProcessState) {
	var stderr bytes.Buffer
	comparisonHash := ""
	if review != nil {
		comparisonHash = review.comparisonHash
	}
	reason, status := checkSandboxAccess(launch.binary, launch.directory, launch.env, launch.policy,
		&limitedBuffer{buffer: &stderr, limit: 16 << 10}, marker, comparisonHash, launch.scratch, review.checkpointMountProbe(), inaccessible...)
	code := sandboxProbeCode(reason, stderr.String(), reason != "" && appArmorUsernsRestricted())
	if reason == "" && code != "" {
		reason = "cli_sandbox_incomplete"
	}
	return code, reason, status
}

func appArmorUsernsRestricted() bool {
	restriction, _ := os.ReadFile("/proc/sys/kernel/apparmor_restrict_unprivileged_userns")
	return strings.TrimSpace(string(restriction)) == "1"
}

func reviewBrowserAvailable() bool {
	chromium := filepath.Join(developmentBrowser, "chromium")
	return trustedTestPath(developmentBrowser, true) &&
		trustedTestPath(developmentBrowser+"/playwright-core/package.json", false) &&
		syscall.Access(chromium, 1) == nil
}

func sandboxProbeCode(reason, stderr string, appArmorRestricted bool) string {
	if reason == "" {
		for line := range strings.SplitSeq(stderr, "\n") {
			if line == "Roadmapper isolation verified" {
				return ""
			}
		}
		return "sandbox_isolation_failed"
	}
	switch reason {
	case "cli_sandbox_timeout":
		return "sandbox_timeout"
	case "cli_sandbox_start":
		return "binary_launch_failed"
	}
	for line := range strings.SplitSeq(stderr, "\n") {
		line = strings.TrimSpace(line)
		if strings.HasPrefix(line, "bwrap:") && strings.Contains(strings.ToLower(line), "apparmor") {
			return "sandbox_apparmor"
		}
		if reviewNamespaceDenied(line) {
			if appArmorRestricted && !strings.HasPrefix(line, "bwrap: loopback:") {
				return "sandbox_apparmor_userns_restricted"
			}
			return "sandbox_userns_denied"
		}
		if strings.HasPrefix(line, "Sandbox probe failed at ") {
			return "sandbox_isolation_failed"
		}
		if strings.HasPrefix(line, "bwrap:") || strings.Contains(line, "bubblewrap") {
			return "sandbox_bwrap_failed"
		}
	}
	return "sandbox_probe_failed"
}

func testEnvironmentCode(report testPreflightReport) string {
	switch report.Reason {
	case "profile_inaccessible", "filesystem_unavailable":
		return "workspace_inaccessible"
	case "candidate_changed":
		return "binding_changed"
	case "runner_unavailable":
		return "runner_unavailable"
	}
	for _, item := range report.Items {
		if item.Kind == "isolation" && item.Status != "ready" {
			if item.Reason == "bwrap_missing" {
				return "sandbox_bwrap_failed"
			}
			return "sandbox_userns_denied"
		}
		if !item.Mandatory || item.Status == "ready" || item.Status == "notice" {
			continue
		}
		if item.Kind == "runtime" && item.Name == "chromium" && item.Reason != "runtime_unverified" {
			return "browser_unavailable"
		}
		if item.Kind == "cache" {
			return "cache_unavailable"
		}
		if item.Kind == "fixture" {
			return "fixture_unavailable"
		}
		if item.Kind == "runtime" && item.Reason != "runtime_unverified" {
			return "runtime_unavailable"
		}
		if item.Kind == "npm" && (item.Reason == "registry_not_allowed" || item.Reason == "cache_missing") {
			return "registry_or_cache"
		}
	}
	return "test_environment_unavailable"
}

// Run under the service account and its actual unit restrictions. Each
// profile gets a private synthetic workspace. Candidate-specific checks
// remain in the job supervisor, with the real workspace/export and lease.
func probeExecutionProfile(ctx context.Context, spool, broker string, profile executionProfile, launch codexLaunch) string {
	if strings.HasPrefix(profile.Profile, "development") || administrativeProfile(profile.Profile) {
		if !developmentAvailable() {
			return "development_disabled"
		}
	}
	if administrativeProfile(profile.Profile) && !administrativeHost(broker) {
		return "database_broker_unavailable"
	}
	root, err := os.MkdirTemp("/tmp", "rm-ready-")
	if err != nil {
		return "sandbox_probe_failed"
	}
	defer os.RemoveAll(root)

	workspace, scratch := filepath.Join(root, "candidate"), ""
	job := assignment{Executor: "codex", Type: profile.Role, Profile: &profile.Profile,
		Worktree: &codeWorktree{Repository: filepath.Join(root, "repository")}, ReviewEnvironment: profile.Role == "REVIEW"}
	if job.privateExport() {
		workspace = filepath.Join(root, "export", "candidate")
		scratch = filepath.Join(root, "scratch")
	} else {
		scratch = filepath.Join(root, "scratch")
	}
	job.Directory, launch.directory = workspace, workspace
	for _, path := range []string{workspace, filepath.Join(job.Worktree.Repository, ".git"), scratch} {
		if path != "" && os.MkdirAll(path, 0700) != nil {
			return "sandbox_probe_failed"
		}
	}
	if !job.privateExport() {
		for _, name := range []string{".git", ".codex", ".agents"} {
			if os.Mkdir(filepath.Join(workspace, name), 0700) != nil {
				return "sandbox_probe_failed"
			}
		}
	}
	if profile.Profile == "development-review" || profile.Profile == "administrative-review" {
		review := reviewCopy{root: root, scratch: scratch}
		if review.setup() != nil {
			return "test_environment_unavailable"
		}
		// The synthetic assignment has no candidate-bound Strict REVIEW roles.
		if code, _ := probeReviewToolsForAssignment(ctx, job, review.probeDevelopmentReviewTools); code != "" {
			return code
		}
	}
	launch.policy = permissionArgs(developmentFilesystem(job), false)
	if scratch != "" {
		launch.scratch = scratch
		launch.policy = developmentJobPolicy(job, scratch, spool)
	}
	var requiresLogin bool
	if failure := inspectCodexConfig(launch.binary, workspace, launch.env, launch.policy, job, scratch, spool, &requiresLogin); failure != "" {
		return executionConfig(failure)
	}
	canary, err := os.CreateTemp(spool, "readiness-canary-")
	if err != nil {
		return "sandbox_probe_failed"
	}
	canary.Close()
	defer os.Remove(canary.Name())
	code, _, _ := executionSandbox(&launch, canary.Name(), nil, filepath.Join(launch.home, "config.toml"))
	if code != "" || ctx.Err() != nil {
		return code
	}
	if requiresLogin {
		if code := executionLogin(ctx, &launch); code != "" {
			return code
		}
	}
	return "ready"
}

func monitorExecutionReadiness(ctx context.Context, spool, broker string, latest *atomic.Pointer[[]executionProbe]) {
	ticker := time.NewTicker(codexProbeInterval)
	defer ticker.Stop()
	for ctx.Err() == nil {
		binary, common := executionBinary()
		home := filepath.Join(spool, "codex")
		launch := codexLaunch{binary: binary, home: home, env: codexEnv(home)}
		version := ""
		if common == "" {
			if !validCodexHome(home) {
				if _, err := os.Lstat(home); errors.Is(err, os.ErrNotExist) {
					common = "login_required"
				} else {
					common = "home_invalid"
				}
			} else {
				probeCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
				version = numericCLIVersion.FindString(readCLIVersion(probeCtx, binary, home, launch.env))
				cancel()
				if version == "" {
					common = "binary_launch_failed"
				}
			}
		}
		results := make([]executionProbe, 0, len(codexExecutionProfiles))
		for _, profile := range codexExecutionProfiles {
			if ctx.Err() != nil {
				return
			}
			code := common
			checked := time.Now()
			if code == "" {
				code = probeExecutionProfile(ctx, spool, broker, profile, launch)
			}
			results = append(results, executionProbe{executionProfile: profile, Code: code, CLIVersion: version, checked: checked})
		}
		latest.Store(&results)
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

// An executable may exist but fail execve (for example a missing interpreter
// or linker). Keep the path private and retain the failing phase.
func inaccessibleExec(err error) bool {
	return errors.Is(err, syscall.EACCES) || errors.Is(err, syscall.ENOENT) || errors.Is(err, syscall.ENOEXEC)
}
