package main

import (
	"context"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
)

// The wire strings remain readable by existing servers and historical clients.
type executorFailure string

const (
	unsupportedProfile executorFailure = "codex_profile_unsupported"
	conflictingProfile executorFailure = "codex_profile_conflict"
	sandboxUnavailable executorFailure = "sandbox_start_failed"
)

// Only compiled adapters can construct a command. An assignment never supplies
// a binary, environment, CLI flags, credentials or network permissions.
type executorAdapter interface {
	Discover() executorCapability
	Quota(context.Context, string) ([]quotaWindow, bool)
	Prepare(assignment, string) (executorLaunch, executorFailure)
}

// The supervisor owns process start, stop, tree reaping, output limits, Git,
// private REVIEW exports and receipts. Adapters only translate the CLI protocol.
type executorLaunch interface {
	Resolve(assignment) (startResolution, string)
	Command(assignment, string, string, func([]byte)) executorCommand
}

type executorCommand struct {
	cmd      *exec.Cmd
	stdout   io.Writer
	evidence []byte
	observe  func() func()
	finish   func() executorOutput
	close    func()
}
type executorOutput struct {
	validationTurn   bool
	diagnostic       string
	session, message string
	usage            []usageEvent
	turns            *turnEvidence
	commands         []packageCommand
	truncated        bool
}

// API adapters may only advertise a ceiling they enforce per invocation.
// Local executors use host health and never consume a cloud token window.
type executorBilling struct {
	Kind        string `json:"kind"`
	MaxMicroUSD int64  `json:"max_microusd,omitempty"`
}

type executorCapability struct {
	ValidatePrivate bool              `json:"validate_private,omitempty"`
	ValidateVersion int               `json:"validate_version,omitempty"`
	Ollama          *ollamaReading    `json:"ollama,omitempty"`
	Billing         *executorBilling  `json:"billing,omitempty"`
	Status          string            `json:"status,omitempty"`
	Reading         *quotaObservation `json:"quota_reading,omitempty"`
	Version         int               `json:"version"`
	Executor        string            `json:"executor"`
	Provider        *string           `json:"provider"`
	Roles           []string          `json:"roles"`
	Profiles        []string          `json:"profiles"`
	Features        []string          `json:"features"`
	Tokens          string            `json:"tokens"`
	Quota           string            `json:"quota"`
	Models          []modelOption     `json:"models"`
}

type executorBinding struct {
	ValidationSHA256 string  `json:"validation_sha256,omitempty"`
	MaxMicroUSD      int64   `json:"max_api_microusd,omitempty"`
	Version          int     `json:"version"`
	Executor         string  `json:"executor"`
	Provider         *string `json:"provider"`
	Agent            string  `json:"agent_id"`
	Role             string  `json:"job_type"`
	Model            *string `json:"model"`
	Reasoning        *string `json:"reasoning_effort"`
	Profile          *string `json:"profile"`
	Resume           *string `json:"resume_session_id"`
	Key              *string `json:"session_key"`
	Candidate        *string `json:"candidate"`
}

func stringValue(v *string) string {
	if v == nil {
		return ""
	}
	return *v
}

var adapters = []executorAdapter{codexAdapter{}, claudeAdapter{}}

// Adapters with a service-selected provider can additionally advertise that
// exact route. Prepare must independently verify it before any model call.
type configurableProvider interface {
	ForProvider(string) executorAdapter
}

func (a jobAgent) discoverExecutors(configured *executorCapability, development, administrative bool) []executorCapability {
	if a.spool == nil {
		return []executorCapability{}
	}
	out := make([]executorCapability, 0, len(adapters))
	for _, adapter := range adapters {
		c := adapter.Discover()
		if _, ok := adapter.(claudeAdapter); ok {
			if a.claudeStatus == nil {
				continue
			}
			status := a.claudeStatus.Load()
			if status == nil || *status == "" {
				continue
			}
			c.Status = *status
		}
		if _, native := adapter.(codexAdapter); !native {
			c.Profiles = slices.DeleteFunc(slices.Clone(c.Profiles), func(p string) bool { return p != "restricted" && p != "isolated-tests" })
			c.Features = slices.DeleteFunc(slices.Clone(c.Features), func(f string) bool { return f == "planner" })
		}
		out = append(out, c)
		if configured != nil && configured.Executor == c.Executor && c.Provider == nil {
			out = append(out, *configured)
		}
	}
	if a.ollama != nil {
		if c := a.ollama.Load(); c != nil {
			out = append(out, *c)
		}
	}
	for i := range out {
		if a.quotas != nil {
			if samples := a.quotas.Load(); samples != nil {
				out[i].Reading = (*samples)[quotaKey{out[i].Executor, stringValue(out[i].Provider)}]
			}
		}
		out[i].Profiles = slices.DeleteFunc(slices.Clone(out[i].Profiles), func(profile string) bool {
			return (!development && (strings.HasPrefix(profile, "development") || profile == "administrative-review")) ||
				(!administrative && administrativeProfile(profile))
		})
	}
	return out
}

func (job assignment) adapter() executorAdapter {
	b := job.Binding
	if job.hasMilestonePlan() {
		if !job.validMilestonePlan() {
			return nil
		}
	} else if job.Type == "VALIDATE" && job.validationOrder() == nil {
		return nil
	}
	if job.Type != "VALIDATE" && b != nil && b.ValidationSHA256 != "" {
		return nil
	}
	if b == nil {
		// Existing orders predate the versioned contract and have exactly one AI route.
		if job.Executor == "codex" {
			return codexAdapter{}
		}
		return nil
	}
	key := ""
	if job.Session != nil {
		key = job.Session.Key
	}
	if b.Version != 1 || !uuidPattern.MatchString(b.Agent) || b.Executor != job.Executor || b.Role != job.Type ||
		stringValue(b.Model) != job.Model || stringValue(b.Reasoning) != job.Reasoning ||
		stringValue(b.Profile) != stringValue(job.Profile) || stringValue(b.Resume) != job.Resume ||
		stringValue(b.Key) != key || stringValue(b.Candidate) != job.ExpectedCandidate ||
		(job.Resume != "" && job.Session == nil) || !job.ResolveStart {
		return nil
	}
	available := adapters
	if job.Executor == "ollama" {
		if !ollamaRoute.MatchString(stringValue(b.Provider)) || !validLocalModel(job.Model) {
			return nil
		}
		available = []executorAdapter{ollamaAdapter{*b.Provider}}
	}
	for _, a := range available {
		if configurable, ok := a.(configurableProvider); ok && b.Provider != nil {
			a = configurable.ForProvider(*b.Provider)
			if a == nil {
				continue
			}
		}
		c := a.Discover()
		if !c.Billing.permits(b.MaxMicroUSD) {
			continue
		}
		if c.Version != b.Version || c.Executor != b.Executor || stringValue(c.Provider) != stringValue(b.Provider) {
			continue
		}
		if job.Type == "VALIDATE" && (c.validationIssue() != "" || job.sealedCandidate() != nil && !c.ValidatePrivate) {
			continue
		}
		if _, native := a.(codexAdapter); !native {
			profile := stringValue(job.Profile)
			if profile == "" {
				profile = "restricted"
			}
			if !isolatedExecutorRole(job, profile) {
				return nil
			}
		}
		has := func(feature string) bool { return slices.Contains(c.Features, feature) }
		if !slices.Contains(c.Roles, job.Type) || !has("fresh") || !has("cancel") || !has("live") ||
			(job.Profile != nil && !slices.Contains(c.Profiles, *job.Profile)) ||
			(job.Type == "REVIEW" && (!job.ReviewEnvironment || !has("review_snapshot"))) ||
			(job.Session != nil && (!has("resume") || job.Session.Extended && !has("extended"))) ||
			(job.RoadmapPlanner && !has("planner")) || (job.ObserveTurns && !has("turns")) || (job.ObserveContext && !has("context")) ||
			((job.RequireModelConfirmation || job.MilestoneReview != nil) && !has("confirmation")) ||
			((job.codePackage() != nil || job.recoveryOrder() != nil) && !has("commands")) ||
			(job.Model != "" && (!has("model") || !validModelName(job.Model))) ||
			(job.Reasoning != "" && (!knownEffort.MatchString(job.Reasoning) || job.Executor != "ollama" && !has("reasoning"))) {
			return nil
		}
		if job.Executor != "ollama" && (!has("catalog") || c.Models != nil) && (job.Model != "" || job.Reasoning != "") &&
			!slices.ContainsFunc(c.Models, func(m modelOption) bool {
				return m.Model == job.Model && (job.Reasoning == "" || slices.Contains(m.Efforts, job.Reasoning))
			}) {
			return nil
		}
		return a
	}
	return nil
}

func (job assignment) authorizedFor(agent string) bool {
	if job.Binding == nil {
		return job.Type != "VALIDATE"
	}
	return strings.EqualFold(job.Binding.Agent, agent) && job.adapter() != nil
}

func executeAssignment(workspace *os.File, dir string, job assignment, cancelled func() bool, started func(int), capture func(string, []byte)) *jobResult {
	if job.Executor == "shell" && job.Binding == nil && job.Type == "HELPER" {
		return shell(workspace, job.Prompt, cancelled, started, capture)
	}
	adapter := job.adapter()
	if adapter == nil {
		return jobFailure("codex_profile_unsupported")
	}
	return runExecutor(adapter, workspace, dir, filepath.Join(filepath.Dir(dir), job.Executor), job, cancelled, started, capture)
}

// A changed adapter ceiling must not inherit an older launch authorization.
func (billing *executorBilling) permits(approved int64) bool {
	if billing == nil || billing.Kind == "local" {
		return approved == 0
	}
	return billing.Kind == "api" && approved > 0 && approved == billing.MaxMicroUSD
}
