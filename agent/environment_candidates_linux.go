package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// Only the supervisor can request control steps. The model socket forwards
// data calls on the WP1 paths, never these POSTs or their response bodies.
type candidateOperation struct {
	Kind      string                     `json:"kind"`
	Candidate string                     `json:"candidate"`
	Request   string                     `json:"request,omitempty"`
	Response  map[string]json.RawMessage `json:"response,omitempty"`
}

type candidateInstruction struct {
	Action     string          `json:"action"`
	Request    string          `json:"request"`
	Fence      string          `json:"fence"`
	Sequence   int             `json:"sequence"`
	Candidate  string          `json:"candidate"`
	Base       string          `json:"base"`
	Accepted   json.RawMessage `json:"accepted,omitempty"`
	Target     json.RawMessage `json:"target,omitempty"`
	Generation string          `json:"generation,omitempty"`
	Ready      bool            `json:"ready,omitempty"`
	Error      string          `json:"error,omitempty"`
}

type candidateRequest struct {
	ID        string
	Operation candidateOperation
}
type candidateReply struct {
	ID          string
	Instruction candidateInstruction
}

func candidateExchange(dir string, cancelled func() bool, op candidateOperation) candidateInstruction {
	id := rand.Text()
	if saveRecord(dir, "candidate-request.json", candidateRequest{id, op}) != nil {
		return candidateInstruction{}
	}
	defer os.Remove(filepath.Join(dir, "candidate-request.json"))
	defer os.Remove(filepath.Join(dir, "candidate-reply.json"))
	deadline := time.Now().Add(12 * time.Second)
	for !cancelled() && time.Now().Before(deadline) {
		var reply candidateReply
		if loadRecord(dir, "candidate-reply.json", &reply) == nil && reply.ID == id {
			return reply.Instruction
		}
		time.Sleep(processPoll)
	}
	return candidateInstruction{}
}

func (a jobAgent) transferCandidate(ctx context.Context, dir string, j assignment, last *string) {
	var request candidateRequest
	var launch string
	if len(j.TestEnvironment) == 0 || loadRecord(dir, "candidate-request.json", &request) != nil || request.ID == "" || request.ID == *last ||
		loadRecord(dir, "launch.json", &launch) != nil || cancelRecorded(dir, j) || !missing(filepath.Join(dir, "result.json")) {
		return
	}
	*last = request.ID
	body, err := agentJSON(struct {
		event
		Launch      string             `json:"launch_id"`
		Environment json.RawMessage    `json:"test_environment"`
		Operation   candidateOperation `json:"operation"`
	}{event{a.id, j.ID, j.ExecutionID, "environment_candidate"}, launch, j.TestEnvironment, request.Operation})
	if err != nil {
		return
	}
	ctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	res, err := post(ctx, a.client, strings.TrimSuffix(a.endpoint, pullPath)+reportPath, a.token, body)
	if err != nil {
		return
	}
	defer res.Body.Close()
	var reply candidateReply
	reply.ID = request.ID
	if res.StatusCode == 200 && json.NewDecoder(io.LimitReader(res.Body, 8192)).Decode(&reply.Instruction) == nil && !cancelRecorded(dir, j) {
		_ = saveRecord(dir, "candidate-reply.json", reply)
	}
}

type environmentSession struct {
	mu                                 sync.Mutex
	access                             *environmentAccess
	upstream                           http.RoundTripper
	exchange                           func(candidateOperation) candidateInstruction
	observe                            func() string
	cancelled                          func() bool
	probing                            bool
	pinned, fence, generation, failure string
	finished                           bool
}

func (s *environmentSession) call(step candidateInstruction) map[string]json.RawMessage {
	path := s.access.Deployment[step.Action]
	method := http.MethodPost
	var body []byte
	switch step.Action {
	case "identity":
		method, path = http.MethodGet, s.access.Paths[0]
	case "plan", "restore", "migrate", "deploy":
		body, _ = json.Marshal(step)
	default:
		return nil
	}
	ctx, cancel := jobStepContext(2*time.Minute, s.cancelled)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, method, "http://test-environment"+path, bytes.NewReader(body))
	if err != nil || s.cancelled() {
		return nil
	}
	s.access.headers(req)
	req.Header.Set("X-Roadmapper-Fence", step.Fence)
	req.Header.Set("X-Roadmapper-Step", step.Request)
	res, err := s.upstream.RoundTrip(req)
	if err != nil {
		return nil
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return nil
	}
	var data map[string]json.RawMessage
	raw, err := io.ReadAll(io.LimitReader(res.Body, 65537))
	if err != nil || len(raw) > 65536 || json.Unmarshal(raw, &data) != nil {
		return nil
	}
	// Do not relay adapter errors, arbitrary response data or credentials.
	out := map[string]json.RawMessage{}
	for _, k := range []string{"ok", "request", "fence", "quiescent", "base", "candidate", "base_schema", "target_schema", "project", "environment", "service", "job_id", "execution_id", "role", "connections", "healthy", "generation", "revision", "schema"} {
		if v, ok := data[k]; ok {
			out[k] = v
		}
	}
	return out
}

func (s *environmentSession) advance(kind, candidate string) string {
	if s.failure != "" {
		return s.failure
	}
	if s.finished || candidate == "" || s.pinned != "" && s.pinned != candidate {
		return "environment_candidate_mismatch"
	}
	op := candidateOperation{Kind: kind, Candidate: candidate}
	for n := 0; n < 10 && !s.cancelled(); n++ {
		step := s.exchange(op)
		if gatewayName.MatchString(step.Error) && strings.HasPrefix(step.Error, "environment_") {
			s.failure = step.Error
			return s.failure
		}
		if step.Ready && step.Fence != "" && step.Generation != "" {
			s.fence, s.generation = step.Fence, step.Generation
			s.finished = kind == "finish"
			return ""
		}
		if step.Candidate != candidate || step.Request == "" || step.Fence == "" || step.Sequence < 1 {
			break
		}
		op = candidateOperation{Kind: "response", Candidate: candidate, Request: step.Request, Response: s.call(step)}
	}
	s.failure = "environment_candidate_unavailable"
	return s.failure
}

// Serializing the entire data request prevents a new CODE tree from
// replacing the deployment while a previous request is still in flight.
func (s *environmentSession) RoundTrip(req *http.Request) (*http.Response, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.probing {
		if req.Method != http.MethodGet || req.URL.Path != s.access.Paths[0] {
			return nil, errTestInput
		}
	} else {
		if s.advance("prepare", s.observe()) != "" {
			return nil, errTestInput
		}
		req.Header.Set("X-Roadmapper-Fence", s.fence)
		req.Header.Set("X-Roadmapper-Generation", s.generation)
	}
	// A CODE deploy can take longer than the ordinary data timeout.
	// Keep the lock until the bounded response has been fully consumed.
	ctx, cancel := context.WithTimeout(req.Context(), 10*time.Second)
	defer cancel()
	res, err := s.upstream.RoundTrip(req.WithContext(ctx))
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	body, err := io.ReadAll(io.LimitReader(res.Body, 1<<20+1))
	if err != nil || len(body) > 1<<20 {
		return nil, errTestInput
	}
	res.Body = io.NopCloser(bytes.NewReader(body))
	return res, nil
}

func (s *environmentSession) check(kind, candidate string) string {
	if s == nil {
		return ""
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.pinned == "" {
		s.pinned = candidate
	}
	return s.advance(kind, candidate)
}
