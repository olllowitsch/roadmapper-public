package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	jsonv2 "encoding/json/v2"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptrace"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"time"
)

// A profile is a local service grant. The job carries only its fingerprint
// and model. A change of tunnel, model digest or budget requires reselection.
type ollamaProfile struct {
	Location       string               `json:"location"`
	Host           string               `json:"host_id"`
	Port           int                  `json:"loopback_port"`
	Model          string               `json:"model"`
	Digest         string               `json:"digest"`
	Context        int                  `json:"context"`
	MinRAM         int64                `json:"min_free_ram"`
	MinDisk        int64                `json:"min_free_disk"`
	MaxSize        int64                `json:"max_loaded_bytes"`
	MaxVRAM        int64                `json:"max_vram_bytes"`
	Terms          bool                 `json:"model_and_data_approved"`
	Private        bool                 `json:"private_no_cloud"`
	HeaderTimeout  ollamaTimeoutSeconds `json:"inference_header_timeout_seconds,omitempty"`
	SSEIdleTimeout ollamaTimeoutSeconds `json:"inference_sse_idle_timeout_seconds,omitempty"`
	DefaultEffort  ollamaDefaultEffort  `json:"default_reasoning_effort,omitempty"`
}

const (
	defaultOllamaHeaderTimeout  = 15 * time.Minute
	defaultOllamaSSEIdleTimeout = 30 * time.Minute
	maxOllamaSSEIdleSeconds     = 2400
	// Let the relay own upstream timeout classification even when both timers run.
	ollamaCLIIdleGrace = 5 * time.Second
)

type ollamaTimeoutSeconds int

func (s *ollamaTimeoutSeconds) UnmarshalJSON(data []byte) error {
	var seconds int
	if err := json.Unmarshal(data, &seconds); err != nil || seconds < 1 || seconds > maxOllamaSSEIdleSeconds {
		return fmt.Errorf("Ollama inference timeout must be an integer from 1 to 2400")
	}
	*s = ollamaTimeoutSeconds(seconds)
	return nil
}

func (p ollamaProfile) inferenceHeaderTimeout() time.Duration {
	if p.HeaderTimeout == 0 {
		return defaultOllamaHeaderTimeout
	}
	return time.Duration(p.HeaderTimeout) * time.Second
}

func (p ollamaProfile) inferenceSSEIdleTimeout() time.Duration {
	if p.SSEIdleTimeout == 0 {
		return defaultOllamaSSEIdleTimeout
	}
	return time.Duration(p.SSEIdleTimeout) * time.Second
}

func (p ollamaProfile) cliSSEIdleMillis() int64 {
	return (p.inferenceSSEIdleTimeout() + ollamaCLIIdleGrace).Milliseconds()
}

type ollamaReading struct {
	Status  string         `json:"status"`
	Profile *ollamaProfile `json:"profile,omitempty"`
	Version string         `json:"version,omitempty"`
	Tools   bool           `json:"tools"`
	Vision  bool           `json:"vision"`
	Size    int64          `json:"loaded_bytes"`
	VRAM    int64          `json:"vram_bytes"`
	efforts []string
}

func (p ollamaProfile) provider() string {
	raw, _ := json.Marshal(p)
	digest := sha256.Sum256(raw)
	return fmt.Sprintf("%s-%x", p.Location, digest[:12])
}

var ollamaTag = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]*:[a-z0-9][a-z0-9._-]*$`)
var ollamaRoute = regexp.MustCompile(`^(local|remote)-[a-f0-9]{24}$`)

func validLocalModel(model string) bool {
	return validModelName(model) && ollamaTag.MatchString(model) && !strings.Contains(model, "cloud")
}

func privateJSON(home, name string, out any) bool {
	path := filepath.Join(home, name)
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Sys().(*syscall.Stat_t).Uid != uint32(os.Geteuid()) {
		return false
	}
	raw, err := readFile(path, 4096, func(m os.FileMode) bool { return m == 0600 })
	return err == nil && jsonv2.Unmarshal(raw, out, jsonv2.RejectUnknownMembers(true)) == nil
}

func readOllamaProfile(home string) (p ollamaProfile, ok bool) {
	if !validCodexHome(home) || !privateJSON(home, "profile.json", &p) {
		return
	}
	return p, p.Terms && p.Private && safeProvider(p.Host) != "" && (p.Location == "local" || p.Location == "remote") &&
		p.HeaderTimeout <= 1800 && p.Port > 0 && p.Port <= 65535 && validLocalModel(p.Model) && testDigestPattern.MatchString(p.Digest) &&
		p.Context >= 65536 && p.Context <= 1048576 && p.MinRAM > 0 && p.MinDisk > 0 && p.MaxSize > 0 &&
		p.MaxVRAM >= 0 && p.MaxVRAM <= p.MaxSize && max(p.MinRAM, p.MinDisk, p.MaxSize) <= maxSequence
}

func (p ollamaProfile) resources(home string) string {
	_, ram := readMemory()
	var disk syscall.Statfs_t
	if ram == nil || *ram < uint64(p.MinRAM) {
		return "ram_low"
	}
	if syscall.Statfs(home, &disk) != nil || disk.Bavail*uint64(disk.Bsize) < uint64(p.MinDisk) {
		return "disk_low"
	}
	if p.Location == "remote" {
		// A trusted tunnel monitor supplies the inference host's independent sample.
		var host struct {
			Host string    `json:"host_id"`
			At   time.Time `json:"at"`
			RAM  int64     `json:"free_ram"`
			Disk int64     `json:"free_disk"`
		}
		if !privateJSON(home, "host.json", &host) || host.Host != p.Host || time.Since(host.At) < 0 || time.Since(host.At) > 15*time.Second {
			return "host_unverified"
		}
		if host.RAM < p.MinRAM {
			return "ram_low"
		}
		if host.Disk < p.MinDisk {
			return "disk_low"
		}
	}
	return ""
}

var ollamaHealthHTTP = newOllamaHTTP(5 * time.Second)

// The HTTP transport caps the header wait. The relay owns the separate
// post-header SSE idle clock.
// No DNS, inherited proxy, redirects, cookies, CLI headers or pull endpoint.
func newOllamaHTTP(headerTimeout time.Duration) *http.Client {
	return &http.Client{
		Transport: &http.Transport{
			DialContext:           (&net.Dialer{Timeout: 5 * time.Second}).DialContext,
			DisableCompression:    true,
			ResponseHeaderTimeout: headerTimeout,
			IdleConnTimeout:       10 * time.Second,
		},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}

func ollamaTimedOut(err error) bool {
	var timeout net.Error
	return errors.As(err, &timeout) && timeout.Timeout()
}

func (p ollamaProfile) request(ctx context.Context, client *http.Client, path string, body []byte) (*http.Response, string) {
	var requestWritten atomic.Bool
	if path == "/v1/responses" {
		ctx = httptrace.WithClientTrace(ctx, &httptrace.ClientTrace{
			WroteRequest: func(info httptrace.WroteRequestInfo) { requestWritten.Store(info.Err == nil) },
		})
	}
	method := "GET"
	if body != nil {
		method = "POST"
	}
	req, err := http.NewRequestWithContext(ctx, method, "http://127.0.0.1:"+strconv.Itoa(p.Port)+path, bytes.NewReader(body))
	if err != nil {
		return nil, "endpoint_unavailable"
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	res, err := client.Do(req)
	if err != nil {
		if ollamaTimedOut(err) {
			if requestWritten.Load() {
				return nil, "inference_timeout"
			}
			return nil, "transport_timeout"
		}
		return nil, "endpoint_unavailable"
	}
	if res.StatusCode == 200 {
		return res, ""
	}
	defer res.Body.Close()
	data, err := io.ReadAll(io.LimitReader(res.Body, 4096))
	if ollamaTimedOut(err) {
		return nil, "transport_timeout"
	}
	return nil, ollamaError(res.StatusCode, data)
}

func ollamaError(status int, data []byte) string {
	detail := strings.ToLower(string(data))
	switch {
	case status == 404 || strings.Contains(detail, "model not found"):
		return "model_unavailable"
	case strings.Contains(detail, "memory") || strings.Contains(detail, "oom") || strings.Contains(detail, "allocation"):
		return "out_of_memory"
	case status == http.StatusRequestTimeout || status == http.StatusGatewayTimeout || strings.Contains(detail, "context deadline exceeded"):
		return "transport_timeout"
	case strings.Contains(detail, "context") || strings.Contains(detail, "token limit"):
		return "context_insufficient"
	case status == 429 || status == 503:
		return "busy"
	}
	return "endpoint_unavailable"
}

func (p ollamaProfile) query(ctx context.Context, path string, body []byte, out any) string {
	res, issue := p.request(ctx, ollamaHealthHTTP, path, body)
	if issue != "" {
		return issue
	}
	defer res.Body.Close()
	data, err := io.ReadAll(io.LimitReader(res.Body, 2<<20))
	if ollamaTimedOut(err) {
		return "transport_timeout"
	}
	if err != nil || len(data) >= 2<<20 || jsonv2.Unmarshal(data, out) != nil {
		return "invalid_response"
	}
	return ""
}

type ollamaModel struct {
	Name        string `json:"name"`
	Digest      string `json:"digest"`
	Size        int64  `json:"size"`
	VRAM        *int64 `json:"size_vram"`
	Context     int    `json:"context_length"`
	RemoteHost  string `json:"remote_host"`
	RemoteModel string `json:"remote_model"`
}
type ollamaModels struct {
	Models []ollamaModel `json:"models"`
}

func (p ollamaProfile) loaded(ctx context.Context, home string, r *ollamaReading) string {
	if issue := p.resources(home); issue != "" {
		return issue
	}
	var ps ollamaModels
	if issue := p.query(ctx, "/api/ps", nil, &ps); issue != "" {
		return issue
	}
	if len(ps.Models) > 1 {
		return "busy"
	}
	if len(ps.Models) == 0 {
		return "model_unavailable"
	}
	m := ps.Models[0]
	if m.RemoteHost != "" || m.RemoteModel != "" {
		return "cloud_blocked"
	}
	if m.Name != p.Model || m.Digest != p.Digest {
		return "model_unavailable"
	}
	if m.Context != p.Context {
		return "context_insufficient"
	}
	if m.Size <= 0 || m.Size > p.MaxSize || m.VRAM == nil || *m.VRAM < 0 || *m.VRAM > p.MaxVRAM || *m.VRAM > m.Size {
		return "resource_limit"
	}
	r.Size, r.VRAM = m.Size, *m.VRAM
	return ""
}

func (p ollamaProfile) check(ctx context.Context, home string, r *ollamaReading) string {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if issue := p.loaded(ctx, home, r); issue != "" {
		return issue
	}
	var tags ollamaModels
	if issue := p.query(ctx, "/api/tags", nil, &tags); issue != "" {
		return issue
	}
	found := false
	for _, m := range tags.Models {
		if m.Name != p.Model {
			continue
		}
		if m.RemoteHost != "" || m.RemoteModel != "" {
			return "cloud_blocked"
		}
		if found || m.Digest != p.Digest {
			return "model_unavailable"
		}
		found = true
	}
	if !found {
		return "model_unavailable"
	}
	var show struct {
		Capabilities []string                   `json:"capabilities"`
		Info         map[string]json.RawMessage `json:"model_info"`
		Thinking     ollamaThinking             `json:"thinking"`
		RemoteHost   string                     `json:"remote_host"`
		RemoteModel  string                     `json:"remote_model"`
	}
	body, _ := json.Marshal(map[string]string{"model": p.Model})
	if issue := p.query(ctx, "/api/show", body, &show); issue != "" {
		return issue
	}
	if show.RemoteHost != "" || show.RemoteModel != "" {
		return "cloud_blocked"
	}
	r.Vision = slices.Contains(show.Capabilities, "vision")
	r.Tools = slices.Contains(show.Capabilities, "tools")
	if !r.Tools || !slices.Contains(show.Capabilities, "completion") {
		return "tools_missing"
	}
	var arch string
	var length int
	if json.Unmarshal(show.Info["general.architecture"], &arch) != nil || arch == "" || json.Unmarshal(show.Info[arch+".context_length"], &length) != nil || length < p.Context {
		return "context_insufficient"
	}
	var version struct {
		Version string `json:"version"`
	}
	if issue := p.query(ctx, "/api/version", nil, &version); issue != "" {
		return issue
	}
	var major, minor, patch int
	if !cliVersion.MatchString("codex-cli " + version.Version) {
		return "invalid_response"
	}
	fmt.Sscanf(version.Version, "%d.%d.%d", &major, &minor, &patch)
	if major == 0 && (minor < 13 || minor == 13 && patch < 3) {
		return "version_unsupported"
	}
	r.Version = version.Version
	r.efforts = ollamaEfforts(r.Version, show.Thinking)
	if !ollamaSupportsEffort(r.efforts, string(p.DefaultEffort)) {
		return "reasoning_unsupported"
	}
	return "ready"
}

type ollamaAdapter struct{ provider string }

func (a ollamaAdapter) Discover() executorCapability {
	return executorCapability{Version: 1, Executor: "ollama", Provider: &a.provider, Billing: &executorBilling{Kind: "local"},
		Roles: []string{"CODE", "HELPER"}, Profiles: []string{"restricted", "isolated-tests"},
		Features: []string{"fresh", "cancel", "live", "model"}, Tokens: "events", Quota: "unknown"}
}
func (ollamaAdapter) Quota(context.Context, string) ([]quotaWindow, bool) { return nil, false }

func ollamaCapability(ctx context.Context, home string) *executorCapability {
	if missing(home) {
		return nil
	}
	p, ok := readOllamaProfile(home)
	r := &ollamaReading{Status: "approval_required"}
	provider := "unconfigured"
	if ok {
		provider = p.provider()
		r.Profile = &p
		if binary, _ := findCodex(); binary == "" {
			r.Status = "cli_missing"
		} else if !ollamaCLI(ctx, binary, home) {
			r.Status = "cli_mismatch"
		} else {
			r.Status = p.check(ctx, home, r)
		}
	}
	c := ollamaAdapter{provider}.Discover()
	c.Ollama = r
	c.Models = []modelOption{}
	if ok {
		efforts := []string{}
		if r.Status == "ready" && len(r.efforts) > 0 {
			efforts = r.efforts
			c.Features = append(c.Features, "reasoning")
		}
		c.Models = append(c.Models, modelOption{p.Model, efforts})
	}
	return &c
}

func monitorOllama(ctx context.Context, spool string, state *atomic.Pointer[executorCapability]) {
	ticker := time.NewTicker(10 * time.Second)
	defer ticker.Stop()
	for ctx.Err() == nil {
		state.Store(ollamaCapability(ctx, filepath.Join(spool, "ollama")))
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}
