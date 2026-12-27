package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"time"
)

// Empty values are omitted on the wire. Each dimension has its own evidence.
type resolvedValue struct {
	Value  string `json:"value,omitempty"`
	Source string `json:"source"`
}
type startResolution struct {
	Provider  string        `json:"provider,omitempty"`
	Model     resolvedValue `json:"model"`
	Reasoning resolvedValue `json:"reasoning_effort"`
	Version   string        `json:"cli_version,omitempty"`
}

var providerID = regexp.MustCompile("^[a-z][a-z0-9_-]{0,31}$")

func safeProvider(s string) string {
	if !providerID.MatchString(s) || strings.HasPrefix(s, "sk-") {
		return ""
	}
	return s
}

var cliVersion = regexp.MustCompile(`^codex-cli ([0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}(?:[-+][0-9A-Za-z.-]{1,32})?)$`)
var knownEffort = regexp.MustCompile(`^(none|minimal|low|medium|high|xhigh|max|ultra)$`)

func configValue(value *string, requested string, allowed func(string) bool, resume bool) resolvedValue {
	if value != nil && allowed(*value) {
		if requested == *value {
			return resolvedValue{*value, "override"}
		}
		if requested == "" && !resume {
			return resolvedValue{*value, "config"}
		}
	}
	return resolvedValue{Source: "unknown"}
}

func readCLIVersion(ctx context.Context, binary, directory string, env []string) string {
	cmd := exec.CommandContext(ctx, binary, "--version")
	cmd.Dir, cmd.Env = directory, env
	cmd.WaitDelay = time.Second
	var text bytes.Buffer
	out := limitedOutput{capture: func(p []byte) { text.Write(p) }}
	cmd.Stdout = &out
	if cmd.Run() != nil || text.Len() > 128 {
		return ""
	}
	match := cliVersion.FindStringSubmatch(strings.TrimSpace(text.String()))
	if match == nil {
		return ""
	}
	return match[1]
}

func resolveStart(binary, directory string, env, policy []string, job assignment) startResolution {
	result, _ := resolveConfiguration(binary, directory, env, policy, job)
	return result
}

func resolveConfiguration(binary, directory string, env, policy []string, job assignment) (startResolution, string) {
	var provider string
	confirmed := false
	ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
	defer cancel()
	unknown := resolvedValue{Source: "unknown"}
	result := startResolution{Model: unknown, Reasoning: unknown}
	result.Version = readCLIVersion(ctx, binary, directory, env)
	// The process cwd can be pinned by fd, whereas config/read needs the
	// project path for layer discovery. Do not attribute a replacement's config.
	pinned, err := os.Stat(directory)
	sameDirectory := func() bool {
		current, err := os.Stat(job.Directory)
		return err == nil && os.SameFile(pinned, current)
	}
	if err != nil || !sameDirectory() {
		return result, ""
	}
	// app-server has no exec --sandbox/--model switches. Supply their config equivalents.
	if job.Type == "HELPER" && !job.RoadmapPlanner {
		policy = []string{"-c", `sandbox_mode="read-only"`}
	} else {
		policy = append([]string(nil), policy...)
	}
	if job.Model != "" {
		policy = append(policy, "-c", fmt.Sprintf("model=%q", job.Model))
	}
	if job.Reasoning != "" {
		policy = append(policy, "-c", fmt.Sprintf("model_reasoning_effort=%q", job.Reasoning))
	}
	withJobAppServer(ctx, binary, directory, env, policy, func(enc *json.Encoder, dec *json.Decoder) bool {
		var read struct {
			Config *struct {
				Model         *string `json:"model"`
				Effort        *string `json:"model_reasoning_effort"`
				Provider      string  `json:"model_provider"`
				OpenAIBaseURL string  `json:"openai_base_url"`
				Providers     map[string]struct {
					URL  string `json:"base_url"`
					Wire string `json:"wire_api"`
				} `json:"model_providers"`
			}
		}
		params := map[string]any{"cwd": job.Directory, "includeLayers": false}
		if enc.Encode(map[string]any{"id": 2, "method": "config/read", "params": params}) != nil || !readAppReply(dec, 2, &read) || read.Config == nil {
			return false
		}
		cfg := read.Config
		result.Provider = safeProvider(cfg.Provider)
		// An unset provider is a valid CLI default. Keep only a digest of
		// routing metadata in the private job receipt.
		route, _ := json.Marshal([]any{cfg.Provider, cfg.OpenAIBaseURL, cfg.Providers[cfg.Provider]})
		provider = fmt.Sprintf("%x", sha256.Sum256(route))
		resume := job.Resume != ""
		result.Model = configValue(cfg.Model, job.Model, validModelName, resume)
		result.Reasoning = configValue(cfg.Effort, job.Reasoning, knownEffort.MatchString, resume)
		needModel := cfg.Model == nil && job.Model == ""
		needEffort := cfg.Effort == nil && job.Reasoning == ""
		if !job.RequireModelConfirmation && (resume || (!needModel && (result.Model.Value == "" || !needEffort))) {
			return true
		}

		// Only a complete catalog establishes uniqueness, including later pages.
		type entry struct {
			Model                     string
			IsDefault                 bool
			DefaultReasoningEffort    string
			SupportedReasoningEfforts []struct{ ReasoningEffort string }
		}
		var selected entry
		matches := 0
		complete := readModelCatalog(enc, dec, 3, !job.RequireModelConfirmation, cfg.Provider, func(m entry) bool {
			if (needModel && m.IsDefault) || (!needModel && m.Model == result.Model.Value) {
				matches++
				selected = m
			}
			return true
		})
		if complete && matches == 1 && validModelName(selected.Model) {
			if needModel {
				result.Model = resolvedValue{selected.Model, "catalog"}
			}
			if needEffort && knownEffort.MatchString(selected.DefaultReasoningEffort) {
				result.Reasoning = resolvedValue{selected.DefaultReasoningEffort, "catalog"}
			}
		}
		if job.RequireModelConfirmation && complete && matches == 1 {
			for _, effort := range selected.SupportedReasoningEfforts {
				confirmed = confirmed || effort.ReasoningEffort == job.Reasoning
			}
		}
		return complete
	})
	unchanged := sameDirectory()
	if !unchanged {
		result.Provider = ""
		provider = ""
	}
	if !unchanged || (job.RequireModelConfirmation && !confirmed) {
		result.Model, result.Reasoning = unknown, unknown
	}
	return result, provider
}
