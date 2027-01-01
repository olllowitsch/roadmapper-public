package main

import (
	"bytes"
	"encoding/json"
	"encoding/json/jsontext"
	jsonv2 "encoding/json/v2"
	"errors"
	"regexp"
	"slices"
	"strings"
	"sync/atomic"
	"unicode/utf8"
)

// Only known launcher prefixes at the beginning of stderr can classify a
// nonzero exit with no CLI output. Never forward the captured prefix.
type claudeStartupError struct {
	prefix [64]byte
	size   int
}

func (s *claudeStartupError) Write(p []byte) (int, error) {
	s.size += copy(s.prefix[s.size:], p)
	return len(p), nil
}

func (s *claudeStartupError) recognized() bool {
	for _, prefix := range []string{
		"bwrap: Can't find source path ",
		"bwrap: No permissions to create new namespace",
		"bwrap: Creating new namespace failed",
		"bwrap: Can't create file ",
		"bwrap: Can't write data to file ",
		"bwrap: Can't remount readonly on ",
		"bwrap: execvp /claude:",
		"setpriv: failed to execute /usr/bin/bwrap:",
	} {
		if bytes.HasPrefix(s.prefix[:s.size], []byte(prefix)) {
			return true
		}
	}
	return false
}

// Never journal raw events, tool arguments, tool results, thinking, or error
// bodies. These can contain account data or request headers.
type claudeStream struct {
	limitedOutput
	toolReady                      atomic.Bool
	expected, model                string
	review                         bool
	line                           []byte
	initialized, terminal, invalid bool
	sawOutput                      bool
	diagnostic                     string
	out                            executorOutput
	watch                          *executionWatch
	activity                       func() // M10.70: model work, not system/keep-alive events
}

type claudeEvent struct {
	Type           string   `json:"type"`
	Subtype        string   `json:"subtype"`
	Model          string   `json:"model"`
	Error          string   `json:"error"`
	Result         string   `json:"result"`
	PermissionMode string   `json:"permissionMode"`
	APIKeySource   string   `json:"apiKeySource"`
	Version        string   `json:"claude_code_version"`
	Session        string   `json:"session_id"`
	IsError        *bool    `json:"is_error"`
	APIError       string   `json:"api_error"`
	Status         int      `json:"api_error_status"`
	Tools          []string `json:"tools"`
	Servers        []struct {
		Name   string `json:"name"`
		Status string `json:"status"`
	} `json:"mcp_servers"`
	Message          json.RawMessage `json:"message"`
	Usage            json.RawMessage `json:"usage"`
	StructuredOutput jsontext.Value  `json:"structured_output"`
}

func (s *claudeStream) Write(p []byte) (int, error) {
	n := len(p)
	s.sawOutput = s.sawOutput || n > 0
	for len(p) > 0 {
		part, rest, newline := bytes.Cut(p, []byte{'\n'})
		if len(s.line)+len(part) > codexLineLimit {
			s.toolReady.Store(false)
			s.invalid = true
			s.truncated = true
			return n, nil
		}
		s.line = append(s.line, part...)
		if newline {
			s.event()
			s.line = s.line[:0]
		}
		p = rest
	}
	return n, nil
}

func claudeError(e claudeEvent) string {
	switch e.Error {
	case "authentication_failed", "oauth_org_not_allowed", "account_on_hold":
		return "login_required"
	case "rate_limit", "billing_error":
		return "usage_limit"
	case "model_not_found":
		return "model_unavailable"
	case "overloaded", "server_error":
		return "provider_unavailable"
	}
	switch e.Status {
	case 401, 403:
		return "login_required"
	case 429:
		return "usage_limit"
	case 404:
		return "model_unavailable"
	}
	if e.APIError == "no_credential" {
		return "login_required"
	}
	return ""
}

var sensitiveClaudeText = regexp.MustCompile(`(?i)(sk-(?:ant-|proj-)[a-z0-9_-]+|bearer[ \t]+[^\s"]+|(?:x-api-key|access_token|refresh_token|anthropic_api_key|claude_code_oauth_token)["']?\s*[:=])`)

func (s *claudeStream) live(text string) {
	s.limitedOutput.Write([]byte(text + "\n"))
}

func (s *claudeStream) event() {
	defer func() { s.toolReady.Store(s.initialized && !s.invalid && !s.terminal && s.diagnostic == "") }()
	var e claudeEvent
	var err error
	if s.review {
		err = jsonv2.Unmarshal(s.line, &e)
		if errors.Is(err, jsontext.ErrDuplicateName) {
			s.diagnostic = "review_output_ambiguous"
		} else if err != nil {
			s.diagnostic = "review_output_invalid"
		}
	} else {
		err = json.Unmarshal(s.line, &e)
	}
	if !utf8.Valid(s.line) || err != nil || e.Type == "" || (e.Session != "" && e.Session != s.expected) {
		s.invalid = true
		return
	}
	switch e.Type {
	case "system":
		if e.Subtype != "init" {
			return
		}
		toolCount := 1
		if s.review {
			toolCount++
		}
		if s.initialized || e.Session != s.expected || e.Version != claudeVersion || e.PermissionMode != "dontAsk" || e.APIKeySource != "none" ||
			len(e.Tools) != toolCount || !slices.Contains(e.Tools, claudeTool) || (s.review && !slices.Contains(e.Tools, claudeOutputTool)) ||
			len(e.Servers) != 1 || e.Servers[0].Name != "roadmapper" || e.Servers[0].Status != "connected" {
			s.invalid = true
		}
		if e.Model != s.model {
			s.diagnostic = "model_unavailable"
		}
		s.initialized = true
		if !s.invalid && s.diagnostic == "" {
			s.live("Claude Code started · " + s.model)
		}
	case "assistant":
		if !s.initialized || s.terminal || e.Session != s.expected {
			s.invalid = true
			return
		}
		if e.Error != "" || e.APIError != "" {
			s.diagnostic = claudeError(e)
			s.invalid = true
			return
		}
		var message struct {
			Model   string
			Content []struct{ Type, Text, Name string }
		}
		if json.Unmarshal(e.Message, &message) != nil || message.Model != s.model {
			s.diagnostic = "model_unavailable"
			return
		}
		if s.invalid || s.diagnostic != "" {
			return
		}
		for _, part := range message.Content {
			switch part.Type {
			case "text":
				if !sensitiveClaudeText.MatchString(part.Text) {
					s.live(part.Text)
				}
			case "tool_use":
				if s.review && part.Name == claudeOutputTool {
					continue
				}
				if part.Name != claudeTool {
					s.invalid = true
					return
				}
				s.live("Claude Code · workspace")
			}
		}
	case "result":
		if s.review && s.terminal {
			s.diagnostic = "review_output_ambiguous"
		}
		if !s.initialized || s.terminal || e.Session != s.expected {
			s.invalid = true
			return
		}
		s.terminal = true
		s.watch.modelEvent("turn.completed")
		failed := e.Subtype != "success" || e.IsError == nil || *e.IsError || e.APIError != "" || e.Status >= 400 || (s.review && e.Error != "")
		if failed {
			if detail := claudeError(e); detail != "" {
				s.diagnostic = detail
			} else if s.review && e.Subtype == "error_max_structured_output_retries" {
				s.diagnostic = "review_output_invalid"
			}
			s.invalid = true
		}
		if !s.invalid && s.diagnostic == "" {
			if s.review {
				switch {
				case len(e.StructuredOutput) == 0:
					s.out.diagnostic = "review_output_missing"
				case e.StructuredOutput.Kind() != '{' || len(e.StructuredOutput) > codexResultLimit ||
					sensitiveClaudeText.Match(e.StructuredOutput):
					s.out.diagnostic = "review_output_invalid"
				default:
					// Keep the CLI-validated object intact for the server verifier.
					s.out.message = string(e.StructuredOutput)
				}
			} else if !sensitiveClaudeText.MatchString(e.Result) {
				s.out.message = e.Result
			}
		}
		if !failed || s.diagnostic != "login_required" {
			s.out.usage = claudeUsage(e.Usage, failed)
		}
	}
	// Only admitted events from the active session extend the idle deadline.
	if s.activity != nil && s.initialized && !s.invalid && s.diagnostic == "" && e.Session == s.expected &&
		(e.Type == "assistant" || e.Type == "user" || e.Type == "result" || (e.Type == "system" && e.Subtype == "init")) {
		s.activity()
	}
}

func (s *claudeStream) finish() executorOutput {
	if len(s.line) > 0 {
		s.event()
	}
	if s.initialized && !s.invalid && s.diagnostic == "" {
		s.out.session = s.expected
	}
	if s.out.session == "" || !s.terminal || strings.TrimSpace(s.out.message) == "" {
		s.out.message = ""
		if s.diagnostic != "" {
			s.out.diagnostic = s.diagnostic
		} else if s.out.diagnostic == "" {
			s.out.diagnostic = "incomplete_result"
		}
	}
	s.out.truncated = s.truncated
	return s.out
}

// Claude reports per-invocation usage. Its input excludes both cache writes
// and cache hits. Roadmapper includes both in input and counts hits as cached.
func claudeUsage(raw json.RawMessage, failed bool) []usageEvent {
	var u struct {
		Input   *int64 `json:"input_tokens"`
		Output  *int64 `json:"output_tokens"`
		Read    *int64 `json:"cache_read_input_tokens"`
		Created *int64 `json:"cache_creation_input_tokens"`
	}
	if json.Unmarshal(raw, &u) != nil {
		return nil
	}
	for _, v := range []*int64{u.Input, u.Output, u.Read, u.Created} {
		if v == nil || *v < 0 || *v > maxSequence {
			return nil
		}
	}
	input := *u.Input + *u.Read + *u.Created
	if input > maxSequence {
		return nil
	}
	kind := "turn.completed"
	if failed {
		kind = "turn.failed"
	}
	return []usageEvent{{Sequence: 1, Type: kind, Usage: map[string]int64{"input_tokens": input, "cached_input_tokens": *u.Read, "output_tokens": *u.Output, "cache_creation_input_tokens": *u.Created}}}
}
