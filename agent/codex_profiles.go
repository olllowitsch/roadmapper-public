package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"time"
)

var plannerDisabledFeatures = []string{
	"shell_tool", "unified_exec", "js_repl", "code_mode", "apps", "multi_agent", "plugins", "browser_use",
	"request_permissions_tool", "skill_mcp_dependency_install",
}

func plannerCodexPolicy() []string {
	policy := []string{"--strict-config", "-c", `sandbox_mode="read-only"`, "-c", `approval_policy="never"`, "-c", `web_search="disabled"`}
	for _, feature := range plannerDisabledFeatures {
		policy = append(policy, "-c", "features."+feature+"=false")
	}
	return policy
}

func codexPolicy(job assignment) (string, []string, bool) {
	if job.Type == "HELPER" {
		if job.RoadmapPlanner && job.Profile == nil && job.Executor == "codex" {
			return "roadmap-planner", plannerCodexPolicy(), true
		}
		if job.Profile != nil {
			return "", nil, false
		}
		return "restricted", permissionArgs(helperFilesystem(job), false), true
	}
	profile := "restricted"
	if job.Profile != nil {
		profile = *job.Profile
	}
	if (job.Type != "CODE" && job.Type != "REVIEW" && job.Type != "VALIDATE") || !job.validDevelopmentDirectory() {
		return "", nil, false
	}
	if (profile == "development" || profile == "development-db") && job.Type == "CODE" && job.Executor == "codex" && job.Test == nil && (job.Resume == "" || job.Session != nil) {
		return profile, nil, true
	}
	if (profile == "development-review" || profile == "administrative-review") && (!job.ReviewEnvironment || job.StrictReview == "" || job.Test != nil) {
		return "", nil, false
	}
	if profile != "restricted" && profile != "isolated-tests" && profile != "development-review" && profile != "administrative-review" {
		return "", nil, false
	}
	if job.privateExport() {
		// The actual policy can only be constructed after the private export.
		if job.Type == "VALIDATE" {
			return profile, nil, profile == "restricted" && (job.validMilestonePlan() || job.validationOrder() != nil)
		}
		return profile, nil, job.Type == "REVIEW" && job.Executor == "codex" && (job.Resume == "" || job.Session != nil)
	}
	return profile, permissionArgs(developmentFilesystem(job), false), true
}

func permissionArgs(filesystem map[string]string, network bool) []string {
	rules := make([]string, 0, len(filesystem))
	for _, root := range slices.Sorted(maps.Keys(filesystem)) {
		rules = append(rules, fmt.Sprintf("%q=%q", root, filesystem[root]))
	}
	permissions := fmt.Sprintf(`permissions.roadmapper={filesystem={%s}, network={enabled=%t}}`, strings.Join(rules, ", "), network)
	return []string{"--strict-config",
		"-c", `default_permissions="roadmapper"`,
		"-c", permissions,
		"-c", `approval_policy="never"`,
		"-c", `web_search="disabled"`,
		"--disable", "apps",
		"--disable", "plugins",
		"--disable", "browser_use",
		"--disable", "request_permissions_tool",
		"--disable", "skill_mcp_dependency_install",
	}
}

func offlineScratch(job assignment) bool {
	return !job.privateExport() && stringValue(job.Profile) != "development" && stringValue(job.Profile) != "development-db"
}

func developmentJobFilesystem(job assignment, scratch, spool string) map[string]string {
	if job.privateExport() {
		// Codex creates synthetic mount points (.git, .codex, etc.) in
		// writable roots. Keep CLI mount points in scratch and the
		// private runner's writable copies outside the CLI roots.
		return map[string]string{":minimal": "read", filepath.Join(filepath.Dir(scratch), "export"): "read", scratch: "write", "/run/credentials": "none"}
	}
	if offlineScratch(job) {
		paths := helperFilesystem(job)
		if job.Type != "HELPER" {
			paths = developmentFilesystem(job)
		}
		paths[scratch] = "write"
		paths["/run/credentials"] = "none"
		paths[spool] = "none"
		return paths
	}
	paths := developmentFilesystem(job)
	paths[scratch] = "write"
	if trustedTestPath(developmentBrowser, true) {
		paths[developmentBrowser] = "read"
	}
	if trustedTestPath(reviewCache, true) {
		paths[reviewCache] = "read"
	}
	// :minimal includes /etc/resolv.conf, whose systemd-resolved target is under /run.
	for _, path := range []string{"/run/systemd/resolve/stub-resolv.conf", "/run/systemd/resolve/resolv.conf"} {
		if info, err := os.Lstat(path); err == nil && info.Mode().IsRegular() {
			paths[path] = "read"
		}
	}
	paths[spool] = "none"
	paths["/run/credentials"] = "none"
	return paths
}

// Keep the interactive shell and supervisor repeats on the same job-local
// paths. The CLI sandbox subcommand does not construct an interactive shell.
func developmentShellSettings(job assignment, scratch string, database ...*testDBLease) []string {
	settings := []string{"HOME=" + scratch, "TMPDIR=" + scratch, "CODEX_HOME=" + filepath.Join(scratch, "codex"),
		"npm_config_cache=" + filepath.Join(scratch, "npm-cache")}
	if !job.privateExport() && !offlineScratch(job) {
		if pkg := job.codePackage(); pkg != nil && pkg.direct(job) {
			if _, view := job.environmentAccess(); view != "" {
				settings = append(settings, "ROADMAP_TEST_ENVIRONMENT="+view, "ROADMAP_TEST_SOCKET="+filepath.Join(scratch, "environment.sock"))
			}
			path := codexPath
			if slices.Contains(pkg.TestRuntimes, "go") {
				path += ":/usr/local/go/bin"
			}
			if slices.Contains(pkg.TestRuntimes, "postgresql") {
				path += ":/usr/lib/postgresql/16/bin"
			}
			if path != codexPath {
				settings = append(settings, "PATH="+path)
			}
		}
		paths, err := installedRunnerPaths()
		switch {
		case err != nil && !missing(runnerContractPath):
			settings = append(settings, "ROADMAP_NODE=/nonexistent", "ROADMAP_NPM=/nonexistent")
		case paths.node != "":
			settings = append(settings, "ROADMAP_NODE="+paths.node, "ROADMAP_NPM="+paths.npm)
		}
		if trustedTestPath(developmentBrowser, true) {
			settings = append(settings, "ROADMAP_PLAYWRIGHT_MODULE="+developmentBrowser+"/playwright-core",
				"ROADMAP_CHROMIUM_BIN="+developmentBrowser+"/chromium")
		}
		if trustedTestPath(reviewCache, true) {
			settings = append(settings, "ROADMAP_NPM_FIXTURE="+reviewCache)
		}
		settings = append(settings, "PYTHONDONTWRITEBYTECODE=1", "PYTHONPYCACHEPREFIX="+filepath.Join(scratch, "python-cache"))
	}
	if len(database) != 0 && database[0] != nil {
		settings = append(settings, database[0].settings(database[0].directory)...)
	}
	return settings
}

func developmentJobPolicy(job assignment, scratch, spool string, database ...*testDBLease) []string {
	settings := developmentShellSettings(job, scratch, database...)
	for i, setting := range settings {
		key, value, _ := strings.Cut(setting, "=")
		settings[i] = fmt.Sprintf("%s=%q", key, value)
	}
	return append(permissionArgs(developmentJobFilesystem(job, scratch, spool), !job.privateExport() && !offlineScratch(job)),
		"-c", "shell_environment_policy.set={"+strings.Join(settings, ",")+"}")
}

func helperFilesystem(job assignment) map[string]string {
	return map[string]string{":minimal": "read", job.Directory: "read", "/run/credentials": "none"}
}

func developmentFilesystem(job assignment) map[string]string {
	access := "read"
	if pkg := job.codePackage(); job.Type == "CODE" && (pkg == nil || !pkg.VerificationOnly) {
		access = "write"
	}
	// Linked worktrees need shared Git metadata to read diffs. The main
	// checkout and sibling revisions are outside the allowlist.
	return map[string]string{
		":minimal":                                     "read",
		job.Directory:                                  access,
		filepath.Join(job.Directory, ".git"):           "read",
		filepath.Join(job.Directory, ".codex"):         "read",
		filepath.Join(job.Directory, ".agents"):        "read",
		filepath.Join(job.Worktree.Repository, ".git"): "read",
	}
}

// Read the merged CLI configuration without starting a thread or reporting
// configuration contents. Codex merges permission tables and MCP servers across
// layers, so the overrides alone do not prove the intended configuration.
func checkCodexConfig(binary, directory string, env, policy []string, job assignment, scratch, spool string) string {
	return inspectCodexConfig(binary, directory, env, policy, job, scratch, spool, nil)
}

func inspectCodexConfig(binary, directory string, env, policy []string, job assignment, scratch, spool string, requiresLogin *bool) string {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	args := append(append([]string{"app-server"}, policy...), "--stdio")
	cmd := exec.CommandContext(ctx, binary, args...)
	cmd.Dir, cmd.Env = directory, env
	cmd.WaitDelay = time.Second
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
	input, err := cmd.StdinPipe()
	if err != nil {
		return "codex_profile_unsupported"
	}
	output, err := cmd.StdoutPipe()
	if err != nil {
		input.Close()
		return "codex_profile_unsupported"
	}
	if err := cmd.Start(); err != nil {
		if inaccessibleExec(err) {
			return "codex_binary_launch"
		}
		return "codex_profile_unsupported"
	}
	closePipes := func() { input.Close(); output.Close() }
	stopReading := context.AfterFunc(ctx, closePipes)
	defer func() {
		stopReading()
		cancel()
		closePipes()
		cmd.Wait()
	}()
	decoder := json.NewDecoder(io.LimitReader(output, 256*1024))
	type configReply struct {
		ID     int              `json:"id"`
		Error  *json.RawMessage `json:"error"`
		Result struct {
			Config struct {
				Provider  string `json:"model_provider"`
				Providers map[string]struct {
					URL           string `json:"base_url"`
					Wire          string `json:"wire_api"`
					Key           string `json:"env_key"`
					IdleMillis    int64  `json:"stream_idle_timeout_ms"`
					RequiresLogin bool   `json:"requires_openai_auth"`
				} `json:"model_providers"`
				Context            int                        `json:"model_context_window"`
				Features           map[string]json.RawMessage `json:"features"`
				WebSearch          json.RawMessage            `json:"web_search"`
				DefaultPermissions string                     `json:"default_permissions"`
				Approval           string                     `json:"approval_policy"`
				LegacyMode         *json.RawMessage           `json:"sandbox_mode"`
				LegacyWorkspace    *json.RawMessage           `json:"sandbox_workspace_write"`
				MCP                map[string]struct {
					Enabled *bool `json:"enabled"`
				} `json:"mcp_servers"`
				Permissions map[string]struct {
					Filesystem  map[string]*string          `json:"filesystem"`
					Network     map[string]*json.RawMessage `json:"network"`
					Extends     *json.RawMessage            `json:"extends"`
					Credentials *json.RawMessage            `json:"credentials"`
					Roots       *json.RawMessage            `json:"workspace_roots"`
				} `json:"permissions"`
			} `json:"config"`
		} `json:"result"`
	}
	var reply configReply
	readReply := func(id int) bool {
		for {
			reply = configReply{}
			if decoder.Decode(&reply) != nil {
				return false
			}
			if reply.ID != 0 {
				return reply.ID == id && reply.Error == nil
			}
		}
	}
	if _, err := fmt.Fprintln(input, `{"id":1,"method":"initialize","params":{"clientInfo":{"name":"roadmapper","version":"1"},"capabilities":{"experimentalApi":true}}}`); err != nil ||
		!readReply(1) {
		return "codex_profile_unsupported"
	}
	if _, err := io.WriteString(input, "{\"method\":\"initialized\"}\n"+
		`{"id":2,"method":"config/read","params":{"includeLayers":false}}`+"\n"); err != nil ||
		!readReply(2) {
		return "codex_profile_unsupported"
	}
	config := reply.Result.Config
	if requiresLogin != nil {
		*requiresLogin = config.Provider == "" || config.Provider == "openai" || config.Providers[config.Provider].RequiresLogin
	}
	if job.Executor == "ollama" {
		provider := config.Providers[config.Provider]
		if job.Binding == nil || config.Provider != stringValue(job.Binding.Provider) || provider.Wire != "responses" || provider.Key != "ROADMAP_LOOPBACK_TOKEN" ||
			!strings.HasPrefix(provider.URL, "http://127.0.0.1:") || !slices.Contains(policy, ollamaProviderFlag(config.Provider, provider.URL, provider.IdleMillis)) ||
			!slices.Contains(policy, fmt.Sprintf("model_context_window=%d", config.Context)) || string(config.WebSearch) != `"disabled"` || string(config.Features["hooks"]) != "false" {
			return "codex_profile_conflict"
		}
	}
	for _, server := range config.MCP {
		if server.Enabled == nil || *server.Enabled {
			return "codex_profile_external_tools"
		}
	}
	if job.RoadmapPlanner {
		for _, feature := range plannerDisabledFeatures {
			if string(config.Features[feature]) != "false" {
				return "codex_profile_external_tools"
			}
		}
		if string(config.WebSearch) != `"disabled"` || config.Approval != "never" || config.LegacyMode == nil ||
			string(*config.LegacyMode) != `"read-only"` || config.DefaultPermissions != "" || config.LegacyWorkspace != nil {
			return "codex_profile_conflict"
		}
		return ""
	}
	profile := config.Permissions["roadmapper"]
	var expected map[string]string
	networkEnabled := "false"
	if job.Type == "HELPER" {
		expected = helperFilesystem(job)
		expected["/run/credentials"] = "deny"
	} else {
		expected = developmentFilesystem(job)
	}
	if scratch != "" {
		expected = developmentJobFilesystem(job, scratch, spool)
		for path, access := range expected {
			if access == "none" {
				expected[path] = "deny" // The CLI serializes an explicit denial as deny.
			}
		}
		if !job.privateExport() && !offlineScratch(job) {
			networkEnabled = "true"
		}
	}
	if config.DefaultPermissions != "roadmapper" || config.Approval != "never" || config.LegacyMode != nil ||
		config.LegacyWorkspace != nil || profile.Extends != nil || profile.Credentials != nil || profile.Roots != nil {
		return "codex_profile_conflict"
	}
	for root, got := range profile.Filesystem {
		if root == "glob_scan_max_depth" && got == nil {
			continue
		}
		if want, ok := expected[root]; !ok || got == nil || *got != want {
			return "codex_profile_conflict"
		}
		delete(expected, root)
	}
	for key, value := range profile.Network {
		if key != "enabled" && value != nil {
			return "codex_profile_conflict"
		}
	}
	network := profile.Network["enabled"]
	if len(expected) != 0 || network == nil || string(*network) != networkEnabled {
		return "codex_profile_conflict"
	}
	return ""
}

func codexExecutionEvidence(profile string, policy []string, job assignment) []byte {
	var evidence bytes.Buffer
	fmt.Fprintf(&evidence, "Roadmapper execution profile: %s (%s)\nCodex CLI policy: %q\n", profile, job.Type, policy)

	// These kernel fields are inherited by the executor before its own sandbox.
	status, _ := os.ReadFile("/proc/self/status")
	for _, line := range strings.Split(string(status), "\n") {
		key, value, _ := strings.Cut(line, ":")
		switch key {
		case "NoNewPrivs", "CapBnd", "CapEff", "Seccomp":
			fmt.Fprintf(&evidence, "%s=%s\n", key, strings.TrimSpace(value))
		}
	}
	mounts, _ := os.ReadFile("/proc/self/mountinfo")
	for _, target := range []struct{ label, path string }{
		{"system", "/"}, {"home", "/home"}, {"tmp", "/tmp"}, {"worktree", job.Directory},
	} {
		fmt.Fprintf(&evidence, "executor mount %s: %s\n", target.label, executorMountOptions(string(mounts), target.path))
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if group := serviceGroup(); group != nil {
		cmd := exec.CommandContext(ctx, "/usr/bin/systemctl", "--system", "--no-pager", "show", filepath.Base(group.Path),
			"-p", "LoadState", "-p", "DynamicUser", "-p", "NoNewPrivileges", "-p", "ProtectSystem",
			"-p", "ProtectHome", "-p", "PrivateTmp", "-p", "PrivateDevices", "-p", "PrivateNetwork",
			"-p", "RestrictAddressFamilies", "-p", "CapabilityBoundingSet", "-p", "AmbientCapabilities")
		cmd.Env = []string{"LANG=C"}
		if output, err := cmd.Output(); err == nil && bytes.Contains(output, []byte("LoadState=loaded\n")) {
			evidence.WriteString("systemd manager properties (current unit):\n")
			evidence.Write(output)
			return evidence.Bytes()
		}
	}
	evidence.WriteString("systemd manager properties: unavailable from this executor\n")
	return evidence.Bytes()
}

// The longest matching mount point contributes the path's effective VFS flags.
func executorMountOptions(mountInfo, path string) string {
	unescape := strings.NewReplacer(`\040`, " ", `\011`, "\t", `\012`, "\n", `\134`, `\`)
	longest, options := 0, "unavailable"
	for _, line := range strings.Split(mountInfo, "\n") {
		fields := strings.Fields(line)
		if len(fields) < 6 {
			continue
		}
		point := unescape.Replace(fields[4])
		if len(point) >= longest && (point == path || point == "/" || strings.HasPrefix(path, point+"/")) {
			longest, options = len(point), fields[5]
		}
	}
	return options
}
