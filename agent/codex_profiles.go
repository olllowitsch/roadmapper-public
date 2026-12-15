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
	"time"
)

func codexPolicy(job assignment) (string, []string, bool) {
	if job.Type == "HELPER" {
		if job.Profile != nil {
			return "", nil, false
		}
		return "", []string{"--sandbox", "read-only", "--skip-git-repo-check"}, true
	}
	profile := "restricted"
	if job.Profile != nil {
		profile = *job.Profile
	}
	if (job.Type != "CODE" && job.Type != "REVIEW") || job.Worktree == nil || !job.Worktree.valid(job.Directory) {
		return "", nil, false
	}
	if profile == "development" && job.Type == "CODE" && job.Executor == "codex" && job.Test == nil && job.Resume == "" {
		return profile, nil, true
	}
	if profile != "restricted" && profile != "isolated-tests" {
		return "", nil, false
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

func developmentJobFilesystem(job assignment, scratch, spool string) map[string]string {
	paths := developmentFilesystem(job)
	paths[scratch] = "write"
	if trustedTestPath(developmentBrowser, true) {
		paths[developmentBrowser] = "read"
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

func developmentJobPolicy(job assignment, scratch, spool string) []string {
	// Use the same CLI home and provider selection as restricted jobs.
	return append(permissionArgs(developmentJobFilesystem(job, scratch, spool), true),
		"-c", fmt.Sprintf(`shell_environment_policy.set={HOME=%q,TMPDIR=%q,CODEX_HOME=%q,npm_config_cache=%q}`,
			scratch, scratch, filepath.Join(scratch, "codex"), filepath.Join(scratch, "npm-cache")))
}

func developmentFilesystem(job assignment) map[string]string {
	access := "read"
	if job.Type == "CODE" {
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
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	args := append(append([]string{"app-server"}, policy...), "--stdio")
	cmd := exec.CommandContext(ctx, binary, args...)
	cmd.Dir, cmd.Env = directory, env
	cmd.WaitDelay = time.Second
	input, err := cmd.StdinPipe()
	if err != nil {
		return "codex_profile_unsupported"
	}
	output, err := cmd.StdoutPipe()
	if err != nil || cmd.Start() != nil {
		return "codex_profile_unsupported"
	}
	defer func() {
		cancel()
		input.Close()
		cmd.Wait()
	}()
	decoder := json.NewDecoder(io.LimitReader(output, 256*1024))
	type configReply struct {
		ID     int              `json:"id"`
		Error  *json.RawMessage `json:"error"`
		Result struct {
			Config struct {
				DefaultPermissions string           `json:"default_permissions"`
				Approval           string           `json:"approval_policy"`
				LegacyMode         *json.RawMessage `json:"sandbox_mode"`
				LegacyWorkspace    *json.RawMessage `json:"sandbox_workspace_write"`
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
	for _, server := range config.MCP {
		if server.Enabled == nil || *server.Enabled {
			return "codex_profile_external_tools"
		}
	}
	profile := config.Permissions["roadmapper"]
	expected := developmentFilesystem(job)
	networkEnabled := "false"
	if scratch != "" {
		expected = developmentJobFilesystem(job, scratch, spool)
		for path, access := range expected {
			if access == "none" {
				expected[path] = "deny" // The CLI serializes an explicit denial as deny.
			}
		}
		networkEnabled = "true"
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
