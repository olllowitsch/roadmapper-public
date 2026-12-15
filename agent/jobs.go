package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

const reportPath = "/api/agent/v1/report"
const jobInterval = 2 * time.Second
const parallelJobs = 4
const maxCodeOrder = 2 * 1024 * 1024

type assignment struct {
	Test        *isolatedOrder  `json:"isolated_test,omitempty"`
	ID          string          `json:"id"`
	ExecutionID string          `json:"execution_id"`
	Profile     *string         `json:"codex_profile,omitempty"`
	Type        string          `json:"job_type"`
	Executor    string          `json:"executor"`
	Directory   string          `json:"working_directory"`
	Prompt      string          `json:"prompt"`
	Model       string          `json:"model,omitempty"`
	Reasoning   string          `json:"reasoning_effort,omitempty"`
	Context     json.RawMessage `json:"context_snapshot,omitempty"`
	Definition  json.RawMessage `json:"definition_snapshot,omitempty"`
	Resume      string          `json:"resume_session_id,omitempty"`
	Worktree    *codeWorktree   `json:"code_worktree,omitempty"`
}

func (job assignment) valid() bool {
	if !uuidPattern.MatchString(job.ID) || job.ID != strings.ToLower(job.ID) ||
		!uuidPattern.MatchString(job.ExecutionID) ||
		!filepath.IsAbs(job.Directory) || strings.TrimSpace(job.Prompt) == "" || len(job.Prompt) > 8192 ||
		(job.Resume != "" && (job.Type != "CODE" || !uuidPattern.MatchString(job.Resume))) {
		return false
	}
	codex := job.Executor == "codex" && len(job.Context) > 0 && job.Context[0] == '['
	switch job.Type {
	case "HELPER":
		return job.Test == nil && job.Profile == nil && job.Worktree == nil && len(job.Definition) == 0 && (job.Executor == "shell" || codex)
	case "CODE", "REVIEW":
		return codex && len(job.Definition) > 0 && job.Definition[0] == '{' &&
			job.Worktree != nil && job.Worktree.valid(job.Directory) &&
			(job.Test == nil || (job.Profile != nil && *job.Profile == "isolated-tests" &&
				uuidPattern.MatchString(job.Test.Workspace) && job.Test.Version > 0 && job.Test.Revision == job.Worktree.Revision))
	default:
		return false
	}
}

type event struct {
	AgentID     string `json:"agent_id"`
	JobID       string `json:"job_id"`
	ExecutionID string `json:"execution_id"`
	Event       string `json:"event"`
}

type jobAgent struct {
	client   *http.Client
	endpoint string
	token    string
	id       string
	spool    *spool
	codex    *codexEvidence
}

func (a jobAgent) reportStatus(ctx context.Context, payload any) int {
	body, err := json.Marshal(payload)
	if err != nil {
		return 0
	}
	for {
		switch status := a.sendReport(ctx, body); status {
		case http.StatusNoContent, http.StatusGone:
			return status
		case http.StatusBadRequest, http.StatusForbidden, http.StatusNotFound, http.StatusConflict,
			http.StatusRequestEntityTooLarge, http.StatusUnsupportedMediaType:
			log.Print("Agent report rejected; retained in spool")
			return status
		}
		timer := time.NewTimer(jobInterval)
		select {
		case <-ctx.Done():
			timer.Stop()
			return 0
		case <-timer.C:
		}
	}
}

func (a jobAgent) sendReport(ctx context.Context, body []byte) int {
	endpoint := strings.TrimSuffix(a.endpoint, pullPath) + reportPath
	response, err := post(ctx, a.client, endpoint, a.token, body)
	if err != nil {
		return 0
	}
	response.Body.Close()
	return response.StatusCode
}

func (a jobAgent) report(ctx context.Context, payload any) bool {
	return a.reportStatus(ctx, payload) == http.StatusNoContent
}

func (a jobAgent) reportStart(ctx context.Context, job assignment, started string, live bool) bool {
	return a.report(ctx, struct {
		event
		StartedAt string `json:"started_at"`
		Live      bool   `json:"live_output,omitempty"`
	}{event{a.id, job.ID, job.ExecutionID, "started"}, started, live})
}

func (a jobAgent) reportResult(ctx context.Context, dir string, job assignment, result jobResult) {
	if job.Test != nil {
		var reason string
		if loadRecord(dir, "test-result.json", &reason) == nil && !a.report(ctx, struct {
			event
			Version int    `json:"plan_version"`
			Reason  string `json:"reason"`
		}{event{a.id, job.ID, job.ExecutionID, "test_finished"}, job.Test.Version, reason}) {
			return
		}
	}
	meta := event{a.id, job.ID, job.ExecutionID, "finished"}
	var payload any = struct {
		event
		jobResult
	}{meta, result}
	if result.OutputCount != nil {
		payload = struct {
			event
			FinishedAt      string  `json:"finished_at"`
			CodexFinishedAt string  `json:"codex_finished_at,omitempty"`
			ExitCode        *int    `json:"exit_code"`
			Failure         *string `json:"failure"`
			StdoutTruncated bool    `json:"stdout_truncated"`
			StderrTruncated bool    `json:"stderr_truncated"`
			FinalSequence   int     `json:"final_sequence"`
			SessionID       string  `json:"session_id,omitempty"`
			Result          string  `json:"result,omitempty"`
			Cancelled       bool    `json:"cancelled,omitempty"`
			LaunchID        string  `json:"launch_id,omitempty"`
		}{meta, result.FinishedAt, result.CodexFinishedAt, result.ExitCode, result.Failure,
			result.StdoutTruncated, result.StderrTruncated, *result.OutputCount, result.SessionID, result.Result, result.Cancelled, result.LaunchID}
	}
	if !a.report(ctx, payload) {
		return
	}
	if job.Executor == "codex" {
		a.codex.record(result)
	}
	if saveRecord(dir, "ack.json", true) != nil {
		log.Print("Job result confirmation could not be recorded")
		return
	}
	if job.Executor == "shell" && result.OutputCount != nil && *result.OutputCount > 0 {
		receipt := transferReceipt{AgentID: a.id, JobID: job.ID, ExecutionID: job.ExecutionID,
			FinishedAt: result.FinishedAt, FinalSequence: *result.OutputCount}
		if saveRecord(dir, "transfer-ack.json", receipt) == nil {
			a.clearTransferredShellBlocks(dir)
		}
	}
}

type outputBlock struct {
	Sequence int    `json:"sequence_number"`
	Stream   string `json:"stream"`
	Content  []byte `json:"content"`
}

func blockName(sequence int) string {
	return fmt.Sprintf("output-%06d.json", sequence)
}

type captureOutput struct {
	dir   string
	mu    sync.Mutex
	count int
	err   error
}

func (capture *captureOutput) write(stream string, data []byte) {
	capture.mu.Lock()
	defer capture.mu.Unlock()
	for len(data) > 0 && capture.err == nil {
		length := min(len(data), 32*1024)
		sequence := capture.count + 1
		block := outputBlock{sequence, stream, data[:length]}
		capture.err = saveRecord(capture.dir, blockName(sequence), block)
		if capture.err == nil {
			capture.count = sequence
		}
		data = data[length:]
	}
}

func (a jobAgent) transfer(ctx context.Context, dir string, job assignment, done <-chan struct{}) {
	ticker := time.NewTicker(processPoll)
	defer ticker.Stop()
	finished := false
	wait := func() bool {
		select {
		case <-ctx.Done():
			return false
		case <-ticker.C:
		case <-done:
			finished = true
			done = nil
		}
		return true
	}
	var started string
	for {
		err := loadRecord(dir, "start.json", &started)
		if err == nil {
			break
		}
		if !errors.Is(err, os.ErrNotExist) {
			return
		}
		var result jobResult
		if loadRecord(dir, "result.json", &result) == nil {
			// A start record can become visible just before the result.
			if loadRecord(dir, "start.json", &started) == nil {
				break
			}
			if (result.Failure != nil || result.Cancelled) && result.ExitCode == nil &&
				result.OutputCount != nil && *result.OutputCount == 0 && syncDirectory(dir) == nil {
				a.reportResult(ctx, dir, job, result)
			}
			return
		}
		if finished || !wait() {
			return
		}
	}
	if syncDirectory(dir) != nil || !a.reportStart(ctx, job, started, true) {
		return
	}
	for sequence := 1; ctx.Err() == nil; {
		if job.Test != nil {
			var binding isolatedBinding
			var decision int
			var result string
			if loadRecord(dir, "test-ready.json", &binding) == nil &&
				os.IsNotExist(loadRecord(dir, "test-decision.json", &decision)) &&
				os.IsNotExist(loadRecord(dir, "test-result.json", &result)) {
				var codex jobResult
				_ = loadRecord(dir, "codex-result.json", &codex)
				authorizeCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
				status := a.reportStatus(authorizeCtx, struct {
					event
					Version         int    `json:"plan_version"`
					CodexFinishedAt string `json:"codex_finished_at,omitempty"`
					isolatedBinding
				}{event{a.id, job.ID, job.ExecutionID, "test_ready"}, job.Test.Version, codex.CodexFinishedAt, binding})
				cancel()
				if err := saveRecord(dir, "test-decision.json", status); err != nil {
					log.Print("Isolated test authorization could not be recorded")
				}
			}
		}
		var block outputBlock
		err := loadRecord(dir, blockName(sequence), &block)
		if err == nil {
			if block.Sequence != sequence || syncDirectory(dir) != nil || !a.report(ctx, struct {
				event
				outputBlock
			}{event{a.id, job.ID, job.ExecutionID, "output"}, block}) {
				log.Print("HELPER output transfer stopped; retained in spool")
				return
			}
			sequence++
			continue
		}
		if !errors.Is(err, os.ErrNotExist) {
			log.Print("HELPER output could not be read; retained in spool")
			return
		}
		var result jobResult
		if loadRecord(dir, "result.json", &result) == nil {
			switch {
			case result.OutputCount == nil || *result.OutputCount < sequence-1:
				return
			case *result.OutputCount == sequence-1:
				if syncDirectory(dir) == nil {
					a.reportResult(ctx, dir, job, result)
				}
				return
			default:
				// The missing block may have appeared just before the result.
				if loadRecord(dir, blockName(sequence), &block) != nil {
					return
				}
				continue
			}
		}
		if finished || !wait() {
			return
		}
	}
}

type cancellation struct {
	ID          string `json:"id"`
	ExecutionID string `json:"execution_id"`
}

func (c cancellation) valid() bool {
	return uuidPattern.MatchString(c.ID) && c.ID == strings.ToLower(c.ID) && uuidPattern.MatchString(c.ExecutionID)
}

func (c cancellation) assignment() assignment {
	return assignment{ID: c.ID, ExecutionID: c.ExecutionID}
}

func cancelRecorded(dir string, job assignment) bool {
	var request cancellation
	return loadRecord(dir, "cancel.json", &request) == nil &&
		request == (cancellation{job.ID, job.ExecutionID})
}

func saveUnstarted(dir, launch string) error {
	zero := 0
	return saveRecord(dir, "result.json", jobResult{
		OutputCount: &zero, FinishedAt: stamp(), Cancelled: true, LaunchID: launch,
	})
}

func (a jobAgent) execute(ctx context.Context, dir string, job assignment) {
	launch := rand.Text()
	if saveRecord(dir, "launch.json", launch) != nil {
		log.Print("Job launch identity could not be recorded")
		return
	}
	status := a.reportStatus(ctx, struct {
		event
		LaunchID string `json:"launch_id"`
	}{event{a.id, job.ID, job.ExecutionID, "launch"}, launch})
	done := make(chan struct{})
	switch {
	case status == http.StatusGone || (status == http.StatusNoContent && cancelRecorded(dir, job)):
		if saveUnstarted(dir, launch) != nil {
			return
		}
		close(done)
	case status == http.StatusNoContent && ctx.Err() == nil:
		if !a.startSupervisor(dir, job, done) {
			return
		}
	default:
		return
	}
	a.transfer(ctx, dir, job, done)
}

// An existing directory never starts a second execution, even when it lacks
// all records. A new directory made for a cancellation rules out a local start.
func (a jobAgent) cancelJob(ctx context.Context, request cancellation, workers *sync.WaitGroup) {
	dir := filepath.Join(a.spool.path, request.ID)
	err := os.Mkdir(dir, 0o700)
	if err == nil {
		if syncDirectory(a.spool.path) != nil ||
			saveRecord(dir, "unstarted.json", request) != nil || saveUnstarted(dir, "") != nil {
			return
		}
		workers.Go(func() { a.transfer(ctx, dir, request.assignment(), nil) })
		return
	}
	if !errors.Is(err, os.ErrExist) {
		return
	}
	var job assignment
	if loadRecord(dir, "order.json", &job) != nil || job.ID != request.ID || job.ExecutionID != request.ExecutionID {
		return
	}
	var previous cancellation
	if loadRecord(dir, "cancel.json", &previous) != nil {
		if saveRecord(dir, "cancel.json", request) != nil {
			return
		}
	}
	var launch string
	if loadRecord(dir, "no-spawn.json", &launch) == nil {
		var result jobResult
		if errors.Is(loadRecord(dir, "result.json", &result), os.ErrNotExist) {
			_ = saveUnstarted(dir, launch)
		}
	}
}

// Recovery forwards stored reports and accepts new cancellation instructions.
// A supervisor that survived can continue writing to the same spool.
func (a jobAgent) recoverReports(ctx context.Context, workers *sync.WaitGroup) error {
	entries, err := os.ReadDir(a.spool.path)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		if !entry.IsDir() || !uuidPattern.MatchString(entry.Name()) {
			continue
		}
		dir := filepath.Join(a.spool.path, entry.Name())
		var acknowledged bool
		if loadRecord(dir, "ack.json", &acknowledged) == nil && acknowledged {
			a.clearTransferredShellBlocks(dir)
			continue
		}
		var request cancellation
		if loadRecord(dir, "unstarted.json", &request) == nil && request.valid() && request.ID == entry.Name() {
			var result jobResult
			if errors.Is(loadRecord(dir, "result.json", &result), os.ErrNotExist) && saveUnstarted(dir, "") != nil {
				continue
			}
			workers.Go(func() { a.transfer(ctx, dir, request.assignment(), nil) })
			continue
		}
		var job assignment
		if loadRecord(dir, "order.json", &job) != nil || !job.valid() || job.ID != entry.Name() {
			log.Print("Incomplete HELPER spool record retained")
			continue
		}
		var launch string
		if loadRecord(dir, "launch.json", &launch) == nil {
			var spawn bool
			if errors.Is(loadRecord(dir, "spawn.json", &spawn), os.ErrNotExist) {
				if saveRecord(dir, "no-spawn.json", launch) == nil && cancelRecorded(dir, job) {
					var result jobResult
					if errors.Is(loadRecord(dir, "result.json", &result), os.ErrNotExist) {
						_ = saveUnstarted(dir, launch)
					}
				}
			}
			recoverInterruption(dir, launch)
			workers.Go(func() { a.transfer(ctx, dir, job, nil) })
			continue
		}
		var live bool
		if loadRecord(dir, "live.json", &live) == nil && live {
			done := make(chan struct{})
			close(done)
			workers.Go(func() { a.transfer(ctx, dir, job, done) })
			continue
		}
		var started string
		var result jobResult
		hasStart := loadRecord(dir, "start.json", &started) == nil
		hasResult := loadRecord(dir, "result.json", &result) == nil
		if hasStart || hasResult {
			workers.Go(func() {
				if hasStart && !a.reportStart(ctx, job, started, false) {
					return
				}
				if hasResult {
					a.reportResult(ctx, dir, job, result)
				}
			})
		}
	}
	return nil
}

func post(ctx context.Context, client *http.Client, endpoint, token string, payload []byte) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(payload))
	if err != nil {
		return nil, errors.New("cannot prepare agent request")
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	return client.Do(req)
}

type pullReply struct {
	StoragePaths       []string            `json:"storage_paths"`
	GitOperation       *gitAssignment      `json:"git_operation"`
	Job                assignment          `json:"job"`
	Cancellations      []cancellation      `json:"cancellations"`
	StdoutCleanups     []cancellation      `json:"stdout_cleanups"`
	WorkspacePathCheck *workspacePathCheck `json:"workspace_path_check"`
}

func decodeReply(response *http.Response, acceptJobs bool) (pullReply, error) {
	var reply pullReply
	data, err := io.ReadAll(io.LimitReader(response.Body, maxCodeOrder+1))
	if err != nil || len(data) > maxCodeOrder || json.Unmarshal(data, &reply) != nil ||
		(len(data) > 256*1024 && reply.Job.Worktree == nil && (reply.GitOperation == nil || reply.GitOperation.Acceptance == nil)) ||
		(reply.Job.ID != "" && (!acceptJobs || !reply.Job.valid())) ||
		(reply.GitOperation != nil && !reply.GitOperation.valid()) ||
		(reply.WorkspacePathCheck != nil && !reply.WorkspacePathCheck.valid()) ||
		(reply.Job.ID == "" && len(reply.Cancellations) == 0 && len(reply.StdoutCleanups) == 0 && reply.GitOperation == nil && reply.StoragePaths == nil && reply.WorkspacePathCheck == nil) || len(reply.StoragePaths) > 20 {
		return pullReply{}, errors.New("invalid HELPER pull response")
	}
	for _, request := range reply.Cancellations {
		if !request.valid() {
			return pullReply{}, errors.New("invalid HELPER cancellation")
		}
	}
	for _, request := range reply.StdoutCleanups {
		if !request.valid() {
			return pullReply{}, errors.New("invalid stdout cleanup assignment")
		}
	}
	return reply, nil
}
