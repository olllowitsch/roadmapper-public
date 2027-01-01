package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sync/atomic"
	"time"
)

// Compatibility projections for the original readiness and catalog API.
// The job supervisor never launches a CLI to discover service capabilities.
type codexMonitor struct {
	sample     atomic.Pointer[codexSample]
	configured atomic.Pointer[executorCapability]
}

func (m *codexMonitor) run(ctx context.Context, a jobAgent) {
	monitorCodex(ctx, a.spool.path, a.codex, func(sample codexSample) {
		m.sample.Store(&sample)
		a.reportModels(ctx, sample)
		var named *executorCapability
		if sample.report.Status == "login_present" {
			binary, _ := findCodex()
			home := sample.report.Home
			r, _ := resolveConfiguration(binary, home, codexEnv(home), nil, assignment{Type: "HELPER", Directory: home})
			if r.Provider != "" {
				capability := (codexAdapter{&r.Provider}).Discover()
				named = &capability
			}
		}
		m.configured.Store(named)
	})
}

func (m *codexMonitor) report(health *healthMeasurement, a jobAgent) {
	if sample := m.sample.Load(); sample != nil {
		now := time.Now()
		if age := now.Sub(sample.at); age < codexProbeLifetime {
			report := sample.report
			report.AgeMillis = age.Milliseconds()
			report.Run = a.codex.latest(now)
			health.Codex = &report
		}
	}
}

type codexAdapter struct{ provider *string }
type codexLaunch struct {
	scratch                          string
	local                            *ollamaRun
	requiredRoute                    string
	binary, home, directory, profile string
	env, policy, checkEnv            []string
}

func (codexAdapter) ForProvider(id string) executorAdapter {
	if safeProvider(id) == "" {
		return nil
	}
	return codexAdapter{&id}
}

func (a codexAdapter) Discover() executorCapability {
	// Provider null means the existing local CLI configuration. Never select
	// a different endpoint, credential or login based on a server string.
	c := executorCapability{Version: 1, Executor: "codex", Provider: a.provider,
		Roles:    []string{"CODE", "REVIEW", "HELPER"},
		Profiles: []string{"restricted", "isolated-tests", "development", "development-db", "development-review", "administrative-review"},
		Features: []string{"live", "cancel", "fresh", "resume", "extended", "review_snapshot", "model", "reasoning", "confirmation", "planner", "commands", "turns", "context", "catalog"},
		Tokens:   "events", Quota: "windows"}
	if a.provider == nil {
		c.Roles = append(c.Roles, "VALIDATE")
		c.ValidateVersion = 1
		c.ValidatePrivate = true
	}
	return c
}

func (codexAdapter) Quota(ctx context.Context, home string) ([]quotaWindow, bool) {
	binary, _ := findCodex()
	return readQuota(ctx, binary, home)
}

// A named provider is a constraint on the service's existing configuration.
// It never becomes a --config override or activates a different endpoint.
func (a codexAdapter) Prepare(job assignment, home string) (executorLaunch, executorFailure) {
	if err := os.Mkdir(home, 0700); err != nil && !errors.Is(err, os.ErrExist) {
		return nil, "home_invalid"
	}
	if !validCodexHome(home) {
		return nil, "home_invalid"
	}
	binary, problem := executionBinary()
	if problem != "" {
		return nil, executorFailure(problem)
	}
	if a.provider != nil {
		resolved, route := resolveConfiguration(binary, home, codexEnv(home), nil, assignment{Type: "HELPER", Directory: home})
		if resolved.Provider != *a.provider || route == "" {
			return nil, conflictingProfile
		}
		return &codexLaunch{requiredRoute: route, binary: binary, home: home, env: codexEnv(home)}, ""
	}
	return &codexLaunch{binary: binary, home: home, env: codexEnv(home)}, ""
}

func (c *codexLaunch) Resolve(job assignment) (startResolution, string) {
	if c.local != nil {
		effort := resolvedValue{Source: "unknown"}
		if job.Reasoning != "" {
			effort = resolvedValue{c.local.effort, "override"}
		} else if c.local.effort != "" {
			effort = resolvedValue{c.local.effort, "config"}
		}
		return startResolution{Provider: c.local.profile.provider(), Model: resolvedValue{job.Model, "override"}, Reasoning: effort, Version: ollamaCodexVersion}, ""
	}
	r, route := resolveConfiguration(c.binary, c.directory, c.env, c.policy, job)
	if c.requiredRoute != "" && route != c.requiredRoute {
		r.Provider = ""
		route = ""
	}
	return r, route
}

func (c *codexLaunch) ephemeral(job assignment) bool {
	return c.local != nil || job.RoadmapPlanner || job.hasMilestonePlan() || (c.profile == "development" || c.profile == "development-db" || job.privateExport()) && job.Session == nil
}

// The supervisor constructs the native invocation from the same policy it
// verified, including the sandbox probe for scratch and export profiles.
func codexProcess(c *codexLaunch, job assignment, dir string, stdout io.Writer) *exec.Cmd {
	lastMessage := filepath.Join(dir, "codex-last-message")
	args := append([]string{"exec", "--json", "--color", "never"}, c.policy...)
	if c.local != nil {
		args = append(args, "--ignore-user-config", "--ignore-rules")
	}
	if job.Type == "HELPER" || job.privateExport() {
		args = append(args, "--skip-git-repo-check")
	}
	if c.ephemeral(job) {
		args = append(args, "--ephemeral")
	}
	args = append(args, "--output-last-message", lastMessage)
	if job.Model != "" {
		args = append(args, "--model", job.Model)
	}
	if job.Reasoning != "" && c.local == nil {
		args = append(args, "-c", fmt.Sprintf("model_reasoning_effort=%q", job.Reasoning))
	}
	if job.Session != nil {
		args = append(args, "--cd", ".")
	}
	if job.Resume != "" {
		args = append(args, "resume", job.Resume)
	}
	cmd := exec.Command(c.binary, append(args, "-")...)
	cmd.Dir, cmd.Env, cmd.Stdout = c.directory, c.env, stdout
	return cmd
}

func (c *codexLaunch) Command(job assignment, dir, observed string, write func([]byte)) executorCommand {
	lastMessage := filepath.Join(dir, "codex-last-message")
	stdout := &codexOutput{limitedOutput: limitedOutput{capture: write}, codexLifecycle: codexLifecycle{bindingID: job.Resume}}
	pkg := job.codePackage()
	if pkg == nil {
		stdout.packageTrace = job.measurementTrace(observed)
	}
	if job.ObserveTurns {
		stdout.evidence = &turnEvidence{}
	}
	plan := executorCommand{stdout: stdout, close: func() {
		if stdout.large != nil {
			stdout.large.finish()
		}
	}}
	if r := c.local; r != nil {
		p := r.profile
		plan.evidence = fmt.Appendf(nil, "Ollama · %s · host=%s loopback_port=%d version=%s model=%s digest=%s context=%d profile=%s\n", p.provider(), p.Host, p.Port, r.reading.Version, p.Model, p.Digest, p.Context, c.profile)
	} else if job.Type != "HELPER" || job.RoadmapPlanner {
		plan.evidence = codexExecutionEvidence(c.profile, c.policy, job)
	}
	if job.ObserveContext && !c.ephemeral(job) {
		plan.observe = func() func() { return monitorRollout(c.home, dir, job.Resume, stdout) }
	}
	plan.finish = func() executorOutput {
		if len(stdout.line) > 0 || stdout.large != nil {
			stdout.finishLine()
		}
		out := executorOutput{truncated: stdout.truncated, commands: stdout.packageTrace.receipt(), session: stdout.confirmedSession()}
		for _, event := range stdout.usage {
			if stdout.usageLost || len(event.Usage) > 0 {
				out.usage = stdout.usage
				break
			}
		}
		if out.session != "" && stdout.evidence != nil {
			out.turns = stdout.evidence.report()
		}
		if stdout.completed && !stdout.failed && out.session != "" {
			if job.Type == "VALIDATE" && !job.hasMilestonePlan() {
				out.validationTurn = true
			} else if message, err := readFile(lastMessage, codexResultLimit, nil); err == nil {
				out.message = string(message)
			} else if info, statErr := os.Stat(lastMessage); statErr == nil && info.Size() > codexResultLimit {
				out.diagnostic = fmt.Sprintf("result has %d bytes, maximum %d bytes", info.Size(), codexResultLimit)
			} else {
				out.diagnostic = "missing or unreadable result"
			}
		}
		return out
	}
	return plan
}

// Compatibility entry point for the existing CLI integration probes.
func runCodex(workspace *os.File, dir, home string, job assignment, cancelled func() bool, started func(int), capture func(string, []byte)) *jobResult {
	return runExecutor(codexAdapter{}, workspace, dir, home, job, cancelled, started, capture)
}
