package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	jsonv2 "encoding/json/v2"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"strings"
	"sync/atomic"
	"syscall"
	"time"
)

// Codex speaks the official stateless Responses protocol to a per-job
// loopback listener. Only a pinned model invocation can leave the listener.
type ollamaRun struct {
	startup     [4096]byte
	startupSize int
	profile     ollamaProfile
	home, token string
	reading     ollamaReading
	effort      string
	events      atomic.Int64
	lock        *os.File
	server      *http.Server
	inference   *http.Client
	failure     atomic.Pointer[string]
	active      atomic.Bool
	requests    atomic.Int64
	minRAM      atomic.Uint64
	peakVRAM    atomic.Int64
	peakSize    atomic.Int64
}

const ollamaCodexVersion = "0.173.0"

func ollamaCLI(ctx context.Context, binary, home string) bool {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	return missing("/etc/codex/config.toml") && missing("/etc/codex/managed_config.toml") &&
		readCLIVersion(ctx, binary, home, codexEnv(home)) == ollamaCodexVersion
}

func ollamaProviderFlag(provider, url string, idleMillis int64) string {
	return fmt.Sprintf(`model_providers.%s={name="Ollama",wire_api="responses",base_url=%q,env_key="ROADMAP_LOOPBACK_TOKEN",requires_openai_auth=false,request_max_retries=0,stream_max_retries=0,stream_idle_timeout_ms=%d}`, provider, url, idleMillis)
}

func (a ollamaAdapter) Prepare(job assignment, home string) (executorLaunch, executorFailure) {
	p, ok := readOllamaProfile(home)
	if !ok || p.provider() != a.provider || p.Model != job.Model {
		return nil, "approval_required"
	}
	binary, _ := findCodex()
	if binary == "" {
		return nil, "cli_missing"
	}
	lock, err := os.Open(home)
	if err != nil {
		return nil, "approval_required"
	}
	if syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB) != nil {
		lock.Close()
		return nil, "busy"
	}
	r := &ollamaRun{profile: p, home: home, lock: lock, token: rand.Text()}
	if issue := p.check(context.Background(), home, &r.reading); issue != "ready" {
		lock.Close()
		return nil, executorFailure(issue)
	}
	r.effort = job.Reasoning
	if r.effort == "" {
		r.effort = string(p.DefaultEffort)
	}
	if !ollamaSupportsEffort(r.reading.efforts, r.effort) {
		lock.Close()
		return nil, "reasoning_unsupported"
	}
	r.sample(&r.reading)
	private, err := os.MkdirTemp(home, "cli-")
	if err != nil {
		lock.Close()
		return nil, "private_home_required"
	}
	c := &codexLaunch{binary: binary, home: private, local: r}
	c.env = append(codexEnv(private), "ROADMAP_LOOPBACK_TOKEN="+r.token, "DO_NOT_TRACK=1")
	if !ollamaCLI(context.Background(), binary, private) {
		r.close(private)
		return nil, "cli_mismatch"
	}
	r.inference = newOllamaHTTP(p.inferenceHeaderTimeout())
	return c, ""
}

func (r *ollamaRun) close(private string) {
	if r.server != nil {
		r.server.Close()
	}
	if r.inference != nil {
		r.inference.CloseIdleConnections()
	}
	os.RemoveAll(private)
	r.lock.Close()
}

func (r *ollamaRun) policy(c *codexLaunch, base []string) ([]string, bool) {
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return nil, false
	}
	r.server = &http.Server{Handler: r, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 15 * time.Second, MaxHeaderBytes: 16384}
	go r.server.Serve(listener)
	provider := r.profile.provider()
	proxy := "http://" + listener.Addr().String()
	// The listener rejects CONNECT and absolute-form proxy requests. Only
	// the loopback Responses request bypasses this closed proxy.
	c.env = append(c.env, "HTTP_PROXY="+proxy, "HTTPS_PROXY="+proxy, "ALL_PROXY="+proxy, "NO_PROXY=127.0.0.1")
	return append(base, "-c", fmt.Sprintf("model_provider=%q", provider),
		"-c", ollamaProviderFlag(provider, proxy+"/v1", r.profile.cliSSEIdleMillis()),
		"-c", fmt.Sprintf("model_context_window=%d", r.profile.Context),
		"-c", "analytics.enabled=false", "-c", "feedback.enabled=false", "-c", "check_for_update_on_startup=false",
		"-c", `shell_environment_policy.exclude=["ROADMAP_LOOPBACK_TOKEN"]`,
		"--disable", "hooks", "--disable", "multi_agent", "--disable", "multi_agent_v2", "--disable", "shell_snapshot"), true
}

// Keep a bounded prefix for sandbox classification only. Never persist CLI stderr.
func (r *ollamaRun) Write(data []byte) (int, error) {
	r.startupSize += copy(r.startup[r.startupSize:], data)
	return len(data), nil
}

func (r *ollamaRun) finish(process *processResult, cancelled bool, stderr io.Writer) {
	if !cancelled {
		if r.failure.Load() == nil && *process.code == 0 {
			if r.requests.Load() == 0 {
				r.fail("invalid_response")
			} else if issue := r.verify(context.Background(), true); issue != "" {
				r.fail(issue)
			}
		} else if r.requests.Load() == 0 && bytes.Contains(r.startup[:r.startupSize], []byte("bwrap:")) {
			r.fail("sandbox_unavailable")
		}
		if issue := r.failure.Load(); issue != nil {
			process.cancelled = false
			failed := 125
			process.code = &failed
			fmt.Fprintln(stderr, "Ollama ·", *issue)
		}
	}
	fmt.Fprintf(stderr, "Ollama · responses=%d min_available_ram=%d peak_loaded_bytes=%d peak_vram_bytes=%d\n", r.requests.Load(), r.minRAM.Load(), r.peakSize.Load(), r.peakVRAM.Load())
}

func (r *ollamaRun) fail(issue string) { r.failure.CompareAndSwap(nil, &issue) }

func (r *ollamaRun) sample(reading *ollamaReading) {
	if _, ram := readMemory(); ram != nil {
		for v := r.minRAM.Load(); (v == 0 || *ram < v) && !r.minRAM.CompareAndSwap(v, *ram); v = r.minRAM.Load() {
		}
	}
	for v := r.peakVRAM.Load(); reading.VRAM > v && !r.peakVRAM.CompareAndSwap(v, reading.VRAM); v = r.peakVRAM.Load() {
	}
	for v := r.peakSize.Load(); reading.Size > v && !r.peakSize.CompareAndSwap(v, reading.Size); v = r.peakSize.Load() {
	}
}

func (r *ollamaRun) verify(ctx context.Context, full bool) string {
	p, ok := readOllamaProfile(r.home)
	if !ok || p != r.profile {
		return "approval_required"
	}
	var reading ollamaReading
	if full {
		if issue := p.check(ctx, r.home, &reading); issue != "ready" {
			return issue
		}
		if reading.Version != r.reading.Version {
			return "version_unsupported"
		}
		if !ollamaSupportsEffort(reading.efforts, r.effort) {
			return "reasoning_unsupported"
		}
	} else {
		if issue := p.loaded(ctx, r.home, &reading); issue != "" {
			return issue
		}
	}
	r.sample(&reading)
	return ""
}

func (r *ollamaRun) watch(ctx context.Context, capture func(string, []byte)) {
	var reported int64
	var nextProgress time.Time
	ticker := time.NewTicker(2 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case now := <-ticker.C:
			if events := r.events.Load(); events > reported && !now.Before(nextProgress) {
				capture("stderr", fmt.Appendf(nil, "Ollama · received %d upstream Responses SSE events\n", events))
				reported, nextProgress = events, now.Add(30*time.Second)
			}
			sample, cancel := context.WithTimeout(ctx, 4*time.Second)
			issue := r.verify(sample, false)
			cancel()
			if issue != "" && ctx.Err() == nil {
				r.fail(issue)
				return
			}
		}
	}
}

func (r *ollamaRun) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	if req.Method != "POST" || req.RequestURI != "/v1/responses" || req.Header.Get("Authorization") != "Bearer "+r.token {
		http.NotFound(w, req)
		return
	}
	reject := func(issue string) {
		if req.Context().Err() == nil {
			r.fail(issue)
			http.Error(w, issue, 400)
		}
	}
	if !r.active.CompareAndSwap(false, true) {
		reject("busy")
		return
	}
	defer r.active.Store(false)
	data, err := io.ReadAll(http.MaxBytesReader(w, req.Body, 4<<20))
	if err != nil {
		reject("context_insufficient")
		return
	}
	var input struct {
		Model  string `json:"model"`
		Stream bool   `json:"stream"`
		Tools  []struct {
			Type string `json:"type"`
		} `json:"tools"`
	}
	var fields map[string]json.RawMessage
	if jsonv2.Unmarshal(data, &input) != nil || input.Model != r.profile.Model || !input.Stream ||
		json.Unmarshal(data, &fields) != nil || fields["input"] == nil || fields["previous_response_id"] != nil || fields["conversation"] != nil {
		reject("invalid_response")
		return
	}
	for _, tool := range input.Tools {
		if tool.Type != "function" && tool.Type != "custom" {
			reject("cloud_blocked")
			return
		}
	}
	// Conservative byte budget with room for output and chat templating.
	if len(data)+4096 > r.profile.Context {
		reject("context_insufficient")
		return
	}
	if issue := r.verify(req.Context(), true); issue != "" {
		reject(issue)
		return
	}
	if r.failure.Load() != nil {
		http.Error(w, "stopped", 400)
		return
	}
	// Forward only documented stateless fields, never session metadata or
	// unrelated CLI extensions.
	payload := map[string]json.RawMessage{"truncation": json.RawMessage(`"disabled"`)}
	for _, key := range []string{"model", "instructions", "input", "tools", "stream", "temperature", "top_p", "max_output_tokens"} {
		if value, ok := fields[key]; ok {
			payload[key] = value
		}
	}
	// The CLI's own reasoning defaults are independent of Ollama. Only
	// the preflighted job override or local profile default controls inference.
	if r.effort != "" {
		payload["think"] = ollamaThinkValue(r.effort)
	}
	data, _ = json.Marshal(payload)
	ctx, cancel := context.WithCancelCause(req.Context())
	defer cancel(nil)
	res, issue := r.profile.request(ctx, r.inference, "/v1/responses", data)
	if issue != "" {
		reject(issue)
		return
	}
	defer res.Body.Close()
	if !strings.HasPrefix(res.Header.Get("Content-Type"), "text/event-stream") {
		reject("invalid_response")
		return
	}
	r.requests.Add(1)
	r.relaySSE(ctx, cancel, w, res.Body)
}

func ollamaBlocked(reason string) *jobResult {
	result := jobFailure(string(sandboxUnavailable))
	result.OllamaPreflight = reason
	return result
}
