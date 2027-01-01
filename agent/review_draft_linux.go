package main

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf8"
)

const draftInstructions = `
Before reviewing, fetch the binding form with bash "$TMPDIR/review-test" form </dev/null. Save its form.template in "$TMPDIR" and fill it incrementally. Replace every placeholder, follow form.schema and the assigned rules. Never suppress findings or invent IDs or receipts.
Before submitting, run bash "$TMPDIR/review-test" validate < "$TMPDIR/report.json" (raw report only, maximum 128 KiB). Correct each diagnostic in this session and validate again. Rerun missing tests, or document concrete blockers with blocked or unverified as applicable. Stop retrying if no progress is possible. Exit 125 means validation unavailable. A valid FAIL or BLOCKED is a completed report. Inspect projected comparisons and any missing evidence. Return the exact validated JSON as your final answer. Final checks including separate service evidence are independent. There is no correction turn after exit.
`

func (job assignment) supportsReviewDrafts() bool {
	if !job.ObserveContext || job.Type != "REVIEW" {
		return false
	}
	if job.MilestoneReview != nil {
		return true
	}
	// Only fresh private reviews use the ephemeral thread observer. Persistent
	// sessions have their own rollout monitor and must retain it.
	return job.ReviewEnvironment && job.ExpectedCandidate != "" && job.Resume == "" && job.Session == nil && job.testContract() != nil
}

// The model supplies only the raw report. The supervisor owns session, export
// and evidence, and only the parent agent can authenticate to the controller.
type draftPayload struct {
	Operation json.RawMessage  `json:"operation,omitempty"`
	Session   string           `json:"session_id"`
	Candidate string           `json:"candidate"`
	Result    *string          `json:"result,omitempty"`
	Commands  []packageCommand `json:"package_commands,omitempty"`
}
type draftRequest struct {
	ID      string
	Payload draftPayload
}
type draftReply struct {
	ID   string
	Body json.RawMessage
}
type draftBridge struct {
	postgres bool
	dir      string
	trace    *packageTrace
}

func (b *draftBridge) accepts(role string) bool {
	if b.postgres {
		return role == "postgres-count" || role == "validate-live"
	}
	return role == "form" || role == "validate"
}

// Ephemeral Codex has no rollout tail. Publish its confirmed thread through
// the normal context channel at start, independently of any form request.
func (b *draftBridge) observeSession(id string) {
	if missing(filepath.Join(b.dir, "context.json")) {
		_ = saveRecord(b.dir, "context.json", contextReading{Session: id, Sequence: 1, At: stamp(), Times: []string{}})
	}
}

func (r *reviewCopy) reportCommands(message string, commands []packageCommand, log io.Writer) []packageCommand {
	if r.regressions != nil {
		commands = r.regressions.commands(message, commands)
	}
	if r.testJob != nil {
		commands = r.selectedAttempts(message, commands, log)
	}
	return commands
}

func (r *reviewCopy) draftRequest(ctx context.Context, role, message string, out io.Writer) int {
	if role == "validate-live" && r.drafts.postgres {
		if !utf8.ValidString(message) || !json.Valid([]byte(message)) {
			fmt.Fprintln(out, "Expected a VALIDATE operation as JSON.")
			return 1
		}
		_, code := r.validationCall(ctx, map[string]any{"kind": "draft", "body": json.RawMessage(message)}, out)
		return code
	}
	b := r.drafts
	var reading contextReading
	if ctx.Err() != nil || !r.limitWatch.inModelTurn() || r.testChanged ||
		loadRecord(b.dir, "context.json", &reading) != nil || !uuidPattern.MatchString(reading.Session) ||
		!b.accepts(role) || !utf8.ValidString(message) || role != "validate" && message != "" {
		fmt.Fprintln(out, "Private request requires an active session, intact export and valid input.")
		return 125
	}
	request := draftRequest{ID: rand.Text(), Payload: draftPayload{Session: reading.Session, Candidate: r.observed}}
	if role == "validate" {
		request.Payload.Result = &message
		request.Payload.Commands = r.reportCommands(message, b.trace.receipt(), io.Discard)
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	// One outstanding request per supervisor. A late reply cannot satisfy a retry.
	if saveRecord(b.dir, "draft.json", request) != nil {
		return 125
	}
	defer os.Remove(filepath.Join(b.dir, "draft.json"))
	defer os.Remove(filepath.Join(b.dir, "draft-reply.json"))
	ticker := time.NewTicker(processPoll)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			fmt.Fprintln(out, "REVIEW draft cancelled or controller timeout.")
			return 125
		case <-ticker.C:
			var reply draftReply
			if loadRecord(b.dir, "draft-reply.json", &reply) != nil || reply.ID != request.ID {
				continue
			}
			if b.postgres {
				var result struct{ Count *int }
				if ctx.Err() != nil || !r.limitWatch.inModelTurn() || json.Unmarshal(reply.Body, &result) != nil ||
					result.Count == nil || *result.Count < 0 || *result.Count > 1000 {
					fmt.Fprintln(out, "PostgreSQL count blocked.")
					return 125
				}
				fmt.Fprintf(out, "{\"count\":%d}\n", *result.Count)
				return 0
			}
			var result struct {
				Valid *bool
				Form  json.RawMessage
			}
			if ctx.Err() != nil || !r.limitWatch.inModelTurn() || json.Unmarshal(reply.Body, &result) != nil || role == "form" && len(result.Form) == 0 || role == "validate" && result.Valid == nil {
				fmt.Fprintln(out, "REVIEW draft unavailable or execution binding rejected.")
				return 125
			}
			fmt.Fprintln(out, string(reply.Body))
			if result.Valid != nil && !*result.Valid {
				return 1
			}
			return 0
		}
	}
}

// Called only after the parent has reported start. No forwarding of arbitrary
// HTTP requests, model-supplied envelopes, response headers or error bodies.
func (a jobAgent) transferDraft(ctx context.Context, dir string, job assignment, last *string) {
	var request draftRequest
	if loadRecord(dir, "draft.json", &request) != nil || request.ID == "" || *last == request.ID {
		return
	}
	*last = request.ID
	var launch string
	reply := draftReply{ID: request.ID}
	defer func() {
		var current draftRequest
		if loadRecord(dir, "draft.json", &current) == nil && current.ID == request.ID && ctx.Err() == nil {
			_ = saveRecord(dir, "draft-reply.json", reply)
		}
	}()
	if loadRecord(dir, "launch.json", &launch) != nil || request.Payload.Candidate != job.ExpectedCandidate ||
		!uuidPattern.MatchString(request.Payload.Session) || cancelRecorded(dir, job) || !missing(filepath.Join(dir, "result.json")) {
		return
	}
	name := "review_draft"
	if len(request.Payload.Operation) != 0 {
		if job.Type != "VALIDATE" || request.Payload.Result != nil || len(request.Payload.Commands) != 0 {
			return
		}
		name = "validation_draft"
	} else if job.Type == "VALIDATE" {
		if request.Payload.Result == nil && len(request.Payload.Commands) == 0 {
			reply.Body = a.postgresCount(ctx, dir, job, launch, request.Payload.Session)
		}
		return
	}
	body, err := agentJSON(struct {
		event
		Launch string `json:"launch_id"`
		draftPayload
		Environment json.RawMessage `json:"test_environment,omitempty"`
	}{event{a.id, job.ID, job.ExecutionID, name}, launch, request.Payload, job.TestEnvironment})
	if err != nil {
		return
	}
	postCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	response, err := post(postCtx, a.client, strings.TrimSuffix(a.endpoint, pullPath)+reportPath, a.token, body)
	if err != nil {
		return
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return
	}
	data, err := io.ReadAll(io.LimitReader(response.Body, reviewOutputBytes+1))
	if err == nil && len(data) <= reviewOutputBytes && json.Valid(data) {
		reply.Body = data
	}
}

// Resolve the current operator grant in the authenticated parent. The private
// client gets only the bounded count, never the binding or a database handle.
func (a jobAgent) postgresCount(ctx context.Context, dir string, job assignment, launch, session string) json.RawMessage {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	var reply struct {
		Binding json.RawMessage `json:"binding"`
	}
	call := func(name string, binding json.RawMessage, result any) bool {
		body, err := agentJSON(struct {
			event
			Launch    string          `json:"launch_id"`
			Session   string          `json:"session_id"`
			Candidate string          `json:"candidate"`
			Binding   json.RawMessage `json:"binding,omitempty"`
		}{event{a.id, job.ID, job.ExecutionID, name}, launch, session, job.ExpectedCandidate, binding})
		if err != nil || cancelRecorded(dir, job) || !missing(filepath.Join(dir, "result.json")) {
			return false
		}
		response, err := post(ctx, a.client, strings.TrimSuffix(a.endpoint, pullPath)+reportPath, a.token, body)
		if err != nil {
			return false
		}
		defer response.Body.Close()
		data, err := io.ReadAll(io.LimitReader(response.Body, 8193))
		return response.StatusCode == http.StatusOK && err == nil && len(data) <= 8192 && json.Unmarshal(data, result) == nil
	}
	var result struct {
		Count *int `json:"count"`
	}
	if !call("postgres_binding", nil, &reply) || len(reply.Binding) == 0 ||
		!call("postgres_count", reply.Binding, &result) || result.Count == nil || *result.Count < 0 || *result.Count > 1000 {
		return nil
	}
	data, _ := json.Marshal(result)
	return data
}
