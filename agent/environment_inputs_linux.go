package main

import (
	"context"
	"crypto/rand"
	_ "embed"
	"encoding/json"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sync"
	"sync/atomic"
	"time"
)

//go:embed environment_probe.cjs
var environmentProbe string

const gatewayDirectory = "/run/roadmapper-test-environments"

var gatewayName = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,48}$`)
var gatewayPath = regexp.MustCompile(`^/[a-zA-Z0-9_-]+(/[a-zA-Z0-9_-]+)*$`)

type environmentAccess struct {
	Job        string            `json:"job_id"`
	Execution  string            `json:"execution_id"`
	Agent      string            `json:"agent"`
	Role       string            `json:"role"`
	Context    string            `json:"context"`
	Access     string            `json:"protected_access"`
	Deployment map[string]string `json:"deployment"`
	Paths      []string          `json:"paths"`
}

func (j assignment) environmentAccess() (*environmentAccess, string) {
	var access environmentAccess
	if json.Unmarshal(j.TestEnvironment, &access) != nil || access.Job != j.ID || access.Execution != j.ExecutionID ||
		j.Binding == nil || access.Agent != j.Binding.Agent || access.Role != j.Type || access.Context != "development" ||
		!gatewayName.MatchString(access.Access) || len(access.Paths) == 0 {
		return nil, ""
	}
	for _, path := range access.Paths {
		if !gatewayPath.MatchString(path) {
			return nil, ""
		}
	}
	var data map[string]json.RawMessage
	if json.Unmarshal(j.TestEnvironment, &data) != nil {
		return nil, ""
	}
	delete(data, "protected_access")
	view, err := json.Marshal(data)
	if err != nil || len(view) > 60000 {
		return nil, ""
	}
	return &access, string(view)
}

// The operator-provisioned gateway retains its own credentials. Expose a
// job-local socket only. Never forward a client URL, headers or redirects.
func (a *environmentAccess) gatewayTransport() (*http.Transport, error) {
	upstream := filepath.Join(gatewayDirectory, a.Access+".sock")
	info, err := os.Lstat(upstream)
	if err != nil || !trustedTestPath(gatewayDirectory, true) || info.Mode()&os.ModeSocket == 0 || info.Mode().Perm()&0007 != 0 {
		return nil, errTestInput
	}
	transport := &http.Transport{DisableKeepAlives: true, DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", upstream)
	}}
	return transport, nil
}

func (a *environmentAccess) serve(socket string, active func() bool, session *environmentSession) (func(), error) {
	transport, err := a.gatewayTransport()
	if err != nil {
		return nil, err
	}
	listener, err := net.Listen("unix", socket)
	if err != nil {
		return nil, err
	}
	server := &http.Server{ReadTimeout: 10 * time.Second, WriteTimeout: packageCheckTimeout, MaxHeaderBytes: 8192, ErrorLog: log.New(io.Discard, "", 0)}
	session.upstream = transport
	server.Handler = a.gatewayHandler(session, active)
	var closed atomic.Bool
	cancelled := session.cancelled
	session.cancelled = func() bool { return closed.Load() || cancelled() }
	go server.Serve(listener)
	return func() {
		closed.Store(true)
		server.Close()
		listener.Close()
		// Do not publish a terminal job while the supervisor is still issuing steps.
		session.mu.Lock()
		session.finished = true
		session.mu.Unlock()
	}, nil
}

func (a *environmentAccess) headers(req *http.Request) {
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Roadmapper-Job", a.Job)
	req.Header.Set("X-Roadmapper-Execution", a.Execution)
	req.Header.Set("X-Roadmapper-Role", a.Role)
}

func (a *environmentAccess) gatewayHandler(transport http.RoundTripper, active func() bool) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !slices.Contains(a.Paths, r.RequestURI) || r.URL.Path != r.RequestURI ||
			(r.Method != http.MethodGet && r.Method != http.MethodPost && r.Method != http.MethodDelete) ||
			r.RequestURI == a.Paths[0] && r.Method != http.MethodGet || !active() {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), packageCheckTimeout)
		defer cancel()
		req, err := http.NewRequestWithContext(ctx, r.Method, "http://test-environment"+r.RequestURI, http.MaxBytesReader(w, r.Body, 1<<20))
		if err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		a.headers(req)
		res, err := transport.RoundTrip(req)
		if err != nil {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		defer res.Body.Close()
		if res.StatusCode < 200 || res.StatusCode >= 300 {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(res.StatusCode)
		_, _ = io.Copy(w, io.LimitReader(res.Body, 1<<20))
	})
}

const environmentScriptPrefix = "node --input-type=commonjs - <<'ROADMAP_PROBE'\n"

func (j assignment) environmentPreflight(c *codexLaunch, r *reviewCopy, scratch, dir string, cancelled func() bool, session *environmentSession) (func(), string) {
	access, view := j.environmentAccess()
	if access == nil || !developmentAvailable() || c == nil || cancelled() {
		return nil, "environment_context_denied"
	}
	seen := make(map[string]bool)
	for _, key := range []string{"plan", "restore", "migrate", "deploy"} {
		path := access.Deployment[key]
		if !gatewayPath.MatchString(path) || slices.Contains(access.Paths, path) || seen[path] {
			return nil, "environment_deployment_missing"
		}
		seen[path] = true
	}
	session.access, session.probing, session.cancelled = access, true, cancelled
	session.exchange = func(op candidateOperation) candidateInstruction { return candidateExchange(dir, cancelled, op) }
	// VALIDATE already has a sealed candidate. For CODE retain the observed
	// tree for an explicitly requested recheck, even before the first plan.
	bindFailure := func() {
		if j.Type == "CODE" && !cancelled() {
			if candidate := session.observe(); candidate != "" {
				session.exchange(candidateOperation{Kind: "preflight", Candidate: candidate})
			}
		}
	}
	root := scratch
	if j.Type == "VALIDATE" {
		if r == nil || r.testJob == nil || r.testJob.validationOrder() == nil {
			return nil, "environment_context_denied"
		}
		root = r.root
	} else if pkg := j.codePackage(); pkg == nil || !pkg.direct(j) || pkg.Profile != "development" {
		return nil, "environment_context_denied"
	}
	socket := filepath.Join(root, "environment.sock")
	var requests sync.Mutex
	closeAccess, err := access.serve(socket, func() bool {
		requests.Lock()
		defer requests.Unlock()
		return !cancelled() && authorizeEnvironmentUse(dir, cancelled)
	}, session)
	if err != nil {
		bindFailure()
		return nil, "environment_access_unavailable"
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	script := environmentScriptPrefix + environmentProbe + "\nROADMAP_PROBE\n"
	var code int
	if r != nil {
		r.environmentView = view
		out := reviewOutput{development: true, environmentView: view}
		code = r.runTest(ctx, "candidate", "node", script, &out, false)
	} else {
		code, err = c.checkCommand(ctx, script, scratch, io.Discard)
	}
	if err != nil || code != 0 || cancelled() {
		closeAccess()
		reason := map[int]string{41: "environment_inputs_missing", 42: "environment_context_denied", 43: "environment_permission_denied",
			44: "environment_service_unavailable", 45: "environment_identity_mismatch", 46: "environment_health_failed"}[code]
		if reason == "" {
			reason = "environment_probe_failed"
		}
		if code == 44 || code == 45 || code == 46 {
			bindFailure()
		}
		return nil, reason
	}
	session.mu.Lock()
	session.probing = false
	session.mu.Unlock()
	if r != nil {
		if r.observed != j.ExpectedCandidate || r.observed == "" {
			closeAccess()
			return nil, "environment_candidate_mismatch"
		}
		if reason := session.check("prepare", r.observed); reason != "" {
			closeAccess()
			return nil, reason
		}
		r.environment = session
	}
	return closeAccess, ""
}

// Only the authenticated parent can talk to the controller. Serialize the
// short consent exchange, not service traffic. A stale reply never grants use.
type environmentDecision struct {
	ID       string
	Approved bool
}

func authorizeEnvironmentUse(dir string, cancelled func() bool) bool {
	id := rand.Text()
	if saveRecord(dir, "access.json", id) != nil {
		return false
	}
	defer os.Remove(filepath.Join(dir, "access.json"))
	defer os.Remove(filepath.Join(dir, "access-reply.json"))
	deadline := time.Now().Add(4 * time.Second)
	for !cancelled() && time.Now().Before(deadline) {
		var decision environmentDecision
		if loadRecord(dir, "access-reply.json", &decision) == nil && decision.ID == id {
			return decision.Approved
		}
		time.Sleep(processPoll)
	}
	return false
}

func (a jobAgent) transferEnvironmentAccess(ctx context.Context, dir string, j assignment, last *string) {
	if len(j.TestEnvironment) == 0 {
		return
	}
	var id, launch string
	if loadRecord(dir, "access.json", &id) != nil || id == "" || id == *last ||
		loadRecord(dir, "launch.json", &launch) != nil || cancelRecorded(dir, j) || !missing(filepath.Join(dir, "result.json")) {
		return
	}
	*last = id
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	ok := a.report(ctx, struct {
		event
		Launch      string          `json:"launch_id"`
		Environment json.RawMessage `json:"test_environment"`
	}{event{a.id, j.ID, j.ExecutionID, "environment_access"}, launch, j.TestEnvironment})
	var current string
	if loadRecord(dir, "access.json", &current) == nil && current == id {
		_ = saveRecord(dir, "access-reply.json", environmentDecision{id, ok})
	}
}
