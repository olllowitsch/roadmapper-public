package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"time"
)

const (
	claudeVersion    = "2.1.357"
	claudeBinary     = "/usr/local/lib/roadmapper-claude/" + claudeVersion + "/claude"
	claudeTool       = "mcp__roadmapper__workspace"
	claudeOutputTool = "StructuredOutput"
	claudeMCP        = `{"mcpServers":{"roadmapper":{"command":"/relay","args":["--claude-stdio"]}}}`
	claudeSettings   = `{"disableAllHooks":true,"forceLoginMethod":"claudeai"}`
)

type claudeAdapter struct{}
type claudeLaunch struct{ home, account string }

func (claudeAdapter) Discover() executorCapability {
	provider := "anthropic"
	return executorCapability{Version: 1, Executor: "claude", Provider: &provider,
		Roles: []string{"CODE", "REVIEW", "HELPER"}, Profiles: []string{"restricted", "isolated-tests"},
		Features: []string{"live", "cancel", "fresh", "resume", "review_snapshot", "model", "reasoning"},
		Tokens:   "events", Quota: "unknown", Models: []modelOption{
			{"claude-sonnet-4-6", []string{"low", "medium", "high", "max"}},
			{"claude-opus-5-5", []string{"low", "medium", "high", "xhigh", "max"}},
		}}
}

func (claudeAdapter) Quota(context.Context, string) ([]quotaWindow, bool) { return nil, false }

// Opt in locally, outside any assignment. Only the CLI reads the login.
// Neither the account identity nor its local resume comparison leaves the host.
func claudePreflight(ctx context.Context, home string) (string, string) {
	if missing(home) {
		return "", ""
	}
	if !validCodexHome(home) {
		return "private_home_required", ""
	}
	marker := filepath.Join(home, "enabled")
	if info, err := os.Lstat(marker); err != nil || !info.Mode().IsRegular() {
		return "approval_required", ""
	}
	approval, err := readFile(marker, 64, func(m os.FileMode) bool { return m == 0600 })
	if err != nil || string(approval) != "personal-subscription-no-extra-usage\n" {
		return "approval_required", ""
	}
	if missing(claudeBinary) {
		return "cli_missing", ""
	}
	// No alternate profiles from the service HOME. Do not mask an existing
	// organization policy on a host provisioned for a different login method.
	if !missing("/etc/claude-code") {
		return "account_unsupported", ""
	}
	if !validCodexHome(filepath.Join(home, "config")) {
		return "private_home_required", ""
	}
	digest := map[string]string{
		"amd64": "13a0a73b1ffac5dd027d6ae91715fe2d23f5c64d6a48ddf70b7012f9ece5dc62",
		"arm64": "24c6673a7169401174a57bda888e38ed27fa0d8823b6214db9c90d907b285754",
	}[runtime.GOARCH]
	if digest == "" || !trustedTestPath(claudeBinary, false) {
		return "cli_mismatch", ""
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	if got, err := testFileDigest(claudeBinary, func() bool { return ctx.Err() != nil }); err != nil || got != digest {
		return "cli_mismatch", ""
	}
	cmd := claudeController(ctx, home, "", nil, "--restricted", "--setting-sources", "", "--settings", claudeSettings, "auth", "status", "--json")
	var data bytes.Buffer
	out := &limitedOutput{capture: func(b []byte) { data.Write(b) }}
	cmd.Stdout = out
	err = cmd.Run()
	var status struct {
		LoggedIn                                                bool
		LoginExpiresAt                                          *time.Time
		AuthMethod, APIProvider, SubscriptionType, Email, OrgID string
		ForcedLoginMethod, ConfigDirectory                      string
	}
	if out.truncated || json.Unmarshal(data.Bytes(), &status) != nil {
		return "sandbox_unavailable", ""
	}
	if err != nil || !status.LoggedIn || (status.LoginExpiresAt != nil && !status.LoginExpiresAt.After(time.Now())) {
		return "login_required", ""
	}
	if status.AuthMethod != "claude.ai" || status.APIProvider != "firstParty" || status.Email == "" ||
		status.ForcedLoginMethod != "claudeai" || status.ConfigDirectory != "/config" {
		return "account_unsupported", ""
	}
	switch strings.ToLower(status.SubscriptionType) {
	case "pro", "max", "ultra":
	default:
		return "account_unsupported", ""
	}
	return "ready", fmt.Sprintf("%x", sha256.Sum256([]byte(status.Email+"\x00"+status.OrgID+"\x00"+status.SubscriptionType)))
}

func monitorClaude(ctx context.Context, spool string, state *atomic.Pointer[string]) {
	ticker := time.NewTicker(time.Minute)
	defer ticker.Stop()
	for ctx.Err() == nil {
		status, _ := claudePreflight(ctx, filepath.Join(spool, "claude"))
		state.Store(&status)
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func (claudeAdapter) Prepare(_ assignment, home string) (executorLaunch, executorFailure) {
	status, account := claudePreflight(context.Background(), home)
	if status == "" {
		status = "approval_required"
	}
	if status != "ready" {
		return nil, executorFailure(status)
	}
	return &claudeLaunch{home, account}, ""
}

func (c *claudeLaunch) Resolve(j assignment) (startResolution, string) {
	model, effort := resolvedValue{j.Model, "override"}, resolvedValue{j.Reasoning, "override"}
	if j.Model == "" {
		model = resolvedValue{"claude-sonnet-4-6", "config"}
	}
	if j.Reasoning == "" {
		effort = resolvedValue{"medium", "config"}
	}
	return startResolution{Provider: "anthropic", Model: model, Reasoning: effort, Version: claudeVersion}, c.account
}

// The networked controller has no workspace, Git, agent configuration, job
// journal or test mounts. It sees just its own CLI home and a per-job relay.
// All model-directed commands run in separate offline namespaces.
func claudeController(ctx context.Context, home, bridge string, relay *os.File, flags ...string) *exec.Cmd {
	args := []string{"--no-new-privs", "/usr/bin/bwrap", "--unshare-all", "--share-net", "--unshare-user", "--unshare-pid", "--disable-userns", "--die-with-parent", "--cap-drop", "ALL",
		"--clearenv", "--setenv", "PATH", "/usr/bin:/bin", "--setenv", "LANG", "C.UTF-8", "--setenv", "HOME", "/home/claude", "--setenv", "TMPDIR", "/tmp",
		"--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64", "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--dir", "/work",
		"--tmpfs", "/home/claude", "--setenv", "CLAUDE_CONFIG_DIR", "/config",
		"--bind", filepath.Join(home, "config"), "/config", "--ro-bind", claudeBinary, "/claude"}
	for _, name := range []string{"NONESSENTIAL_TRAFFIC", "ATTACHMENTS", "FILE_MENTIONS", "FAST_MODE", "AUTO_MEMORY", "CLAUDE_MDS", "BACKGROUND_TASKS", "ARTIFACT", "BUNDLED_SKILLS", "OFFICIAL_MARKETPLACE_AUTOINSTALL", "MCP_TASK_BACKGROUND"} {
		args = append(args, "--setenv", "CLAUDE_CODE_DISABLE_"+name, "1")
	}
	for _, p := range []string{"/usr/bin", "/usr/lib", "/usr/lib64", "/usr/share", "/etc/ssl/certs", "/etc/hosts", "/etc/resolv.conf", "/etc/nsswitch.conf"} {
		if !missing(p) {
			args = append(args, "--ro-bind", p, p)
		}
	}
	if relay != nil {
		// Copy the supervisor's executable from fd 3 into the private root.
		// Bubblewrap consumes the descriptor before exec and seals the root below.
		args = append(args, "--ro-bind", bridge, "/bridge", "--perms", "0500", "--file", "3", "/relay")
	}
	args = append(args, "--remount-ro", "/", "--chdir", "/work", "--", "/claude")
	cmd := exec.CommandContext(ctx, "/usr/bin/setpriv", append(args, flags...)...)
	cmd.Dir = "/"
	cmd.Env = []string{"PATH=/usr/bin:/bin", "LANG=C.UTF-8"}
	if relay != nil {
		cmd.ExtraFiles = []*os.File{relay}
	}
	cmd.WaitDelay = time.Second
	return cmd
}

func claudeArgs(j assignment, r startResolution) []string {
	prompt := "Use the roadmapper workspace tool for every inspection, edit and test. Each call runs a new offline Bash in the assigned directory. Only workspace changes and REVIEW scratch persist between calls."
	args := []string{"--print", "--verbose", "--output-format", "stream-json", "--model", r.Model.Value, "--effort", r.Reasoning.Value,
		"--restricted", "--permission-mode", "dontAsk", "--permission-prompts", "none", "--tools", "", "--allowedTools", claudeTool,
		"--disable-slash-commands", "--strict-mcp-config", "--setting-sources", "", "--settings", claudeSettings, "--mcp-config", claudeMCP}
	if j.Type == "REVIEW" && !j.hasMilestonePlan() {
		prompt += " Submit the final REVIEW report using StructuredOutput, following the assigned REVIEW format and snapshot."
		// null is rejected locally by the pinned CLI if an older server did not
		// supply the schema. Every Claude REVIEW requires structured output.
		schema := string(j.ClaudeReviewSchema)
		if !bytes.HasPrefix(bytes.TrimSpace(j.ClaudeReviewSchema), []byte("{")) {
			schema = "null"
		}
		args = append(args, "--json-schema", schema)
	} else {
		prompt += " Return the requested result as plain text, with no Markdown fences around JSON."
	}
	args = append(args, "--append-system-prompt", prompt)
	if j.Resume != "" {
		return append(args, "--resume", j.Resume)
	}
	if j.Session == nil {
		args = append(args, "--no-session-persistence")
	}
	return append(args, "--session-id", j.ID)
}

func (c *claudeLaunch) Command(j assignment, dir, observed string, write func([]byte)) executorCommand {
	// Linux pins the running inode here even if the installed path was replaced.
	// Open it in the supervisor, never through another process's proc entry.
	relay, err := os.Open("/proc/self/exe")
	if err != nil {
		return executorCommand{}
	}
	info, err := relay.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size() == 0 {
		relay.Close()
		return executorCommand{}
	}
	r, _ := c.Resolve(j)
	stream := &claudeStream{limitedOutput: limitedOutput{capture: write}, expected: j.ID, model: r.Model.Value, review: j.Type == "REVIEW" && !j.hasMilestonePlan()}
	if stream.review && !bytes.HasPrefix(bytes.TrimSpace(j.ClaudeReviewSchema), []byte("{")) {
		stream.diagnostic = "review_schema_missing"
	}
	if j.Resume != "" {
		stream.expected = j.Resume
	}
	cmd := claudeController(context.Background(), c.home, filepath.Join(dir, "bridge"), relay, claudeArgs(j, r)...)
	localError := &claudeStartupError{}
	cmd.Stdout = stream
	cmd.Stderr = localError
	return executorCommand{cmd: cmd, close: func() { relay.Close() }, finish: func() executorOutput {
		out := stream.finish()
		if stream.review && (cmd.ProcessState == nil || !cmd.ProcessState.Success()) {
			out.message = ""
		}
		if !stream.sawOutput && cmd.ProcessState != nil && cmd.ProcessState.ExitCode() > 0 && localError.recognized() {
			out.diagnostic = string(sandboxUnavailable)
		}
		return out
	}}
}
