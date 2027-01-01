package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	jsonv2 "encoding/json/v2"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const reportPath = "/api/agent/v1/report"
const jobInterval = 2 * time.Second
const parallelJobs = 4
const maxCodeOrder = 2 * 1024 * 1024

// Technical prompt maximum in UTF-8 bytes (M160.50, server src/prompt-limits.ts).
// Advertised with accept_large_prompt. It is not a model context window.
const maxPromptBytes = 256 * 1024

// Pull replies without a job order keep the former 256 KiB bound.
const maxControlReply = 256 * 1024

type assignment struct {
	TestEnvironment json.RawMessage       `json:"test_environment,omitempty"`
	ResultContract  int                   `json:"result_contract,omitempty"`
	TestCandidate   string                `json:"test_candidate,omitempty"`
	Binding         *executorBinding      `json:"executor_binding,omitempty"`
	MilestoneReview *milestoneReviewOrder `json:"milestone_review,omitempty"`
	RoadmapPlanner  bool                  `json:"roadmap_planner,omitempty"`
	WorkspaceID     string                `json:"administrative_workspace,omitempty"`
	ObserveTurns    bool                  `json:"observe_turns,omitempty"`
	ObserveContext  bool                  `json:"observe_context,omitempty"`
	Session         *checkpointSession    `json:"checkpoint_session,omitempty"`

	RequireModelConfirmation bool            `json:"require_model_confirmation,omitempty"`
	ClaudeReviewSchema       json.RawMessage `json:"claude_review_schema,omitempty"`
	ResolveStart             bool            `json:"resolve_start,omitempty"`
	CaptureCandidate         bool            `json:"capture_candidate,omitempty"`
	StrictReview             string          `json:"strict_review,omitempty"`
	ReviewEnvironment        bool            `json:"review_environment,omitempty"`
	ExpectedCandidate        string          `json:"expected_candidate,omitempty"`
	Test                     *isolatedOrder  `json:"isolated_test,omitempty"`
	ID                       string          `json:"id"`
	ExecutionID              string          `json:"execution_id"`
	Profile                  *string         `json:"codex_profile,omitempty"`
	Type                     string          `json:"job_type"`
	Executor                 string          `json:"executor"`
	Directory                string          `json:"working_directory"`
	AssignmentText           string          `json:"assignment_text,omitempty"`
	AssignmentSHA256         string          `json:"assignment_sha256,omitempty"`
	Prompt                   string          `json:"prompt"`
	Model                    string          `json:"model,omitempty"`
	Reasoning                string          `json:"reasoning_effort,omitempty"`
	Context                  json.RawMessage `json:"context_snapshot,omitempty"`
	Definition               json.RawMessage `json:"definition_snapshot,omitempty"`
	Resume                   string          `json:"resume_session_id,omitempty"`
	Worktree                 *codeWorktree   `json:"code_worktree,omitempty"`
}

func (job assignment) validCodeBinding() bool {
	if job.hasMilestonePlan() {
		return job.Type == "CODE" && job.validMilestonePlan()
	}
	var binding struct {
		Base     string       `json:"code_base"`
		Revision string       `json:"code_revision"`
		Expected string       `json:"expected_candidate"`
		Source   string       `json:"source_review"`
		Package  *codePackage `json:"package_execution"`
	}
	if job.Type != "CODE" || job.Worktree == nil || !job.Worktree.valid(job.Directory) ||
		json.Unmarshal(job.Definition, &binding) != nil ||
		binding.Base != job.Worktree.Base || binding.Revision != job.Worktree.Revision ||
		binding.Expected != job.ExpectedCandidate || (binding.Expected == "") != (binding.Source == "") {
		return false
	}
	if binding.Package != nil {
		return binding.Source == "" && binding.Expected == "" && binding.Package.valid(job)
	}
	if binding.Expected != "" {
		head, tree, ok := strings.Cut(binding.Expected, ":")
		if !ok || !commitPattern.MatchString(head) || !commitPattern.MatchString(tree) ||
			len(head) != len(binding.Base) || len(tree) != len(binding.Base) ||
			!uuidPattern.MatchString(binding.Source) || binding.Source != strings.ToLower(binding.Source) || binding.Source == job.ID {
			return false
		}
	}
	return true
}

func (job assignment) valid() bool {
	if job.MilestoneReview != nil && !job.MilestoneReview.valid(job) {
		return false
	}
	if job.Executor == "shell" && (job.Binding != nil || job.Model != "" || job.Reasoning != "" || job.Session != nil || job.Resume != "" || len(job.Context) > 0 && string(job.Context) != "null") {
		return false
	}
	if job.RoadmapPlanner && (job.Type != "HELPER" || job.Executor == "shell") {
		return false
	}
	if (job.Profile != nil && administrativeProfile(*job.Profile)) != uuidPattern.MatchString(job.WorkspaceID) {
		return false
	}
	if job.StrictReview != "" && (!job.ReviewEnvironment || !testDigestPattern.MatchString(job.StrictReview)) {
		return false
	}
	if job.RequireModelConfirmation && (!job.ResolveStart || job.Type != "CODE" || job.Executor == "shell" ||
		job.ExpectedCandidate == "" || job.Resume != "" || !validModelName(job.Model) || !knownEffort.MatchString(job.Reasoning)) {
		return false
	}
	if job.Session != nil && (!job.ResolveStart || job.Executor == "shell" ||
		(job.Type != "CODE" && !job.ReviewEnvironment) || !testDigestPattern.MatchString(job.Session.Key) ||
		(job.Session.SourceRevision == "") != (job.Session.AcceptedCandidate == "") ||
		(job.Session.SourceRevision != "" && (!job.Session.Extended || job.Resume == "" || !uuidPattern.MatchString(job.Session.SourceRevision))) ||
		(job.Resume == "") != (job.Session.SourceJob == "") ||
		(job.Resume != "" && (!uuidPattern.MatchString(job.Session.SourceJob) || job.Session.SourceJob == job.ID))) {
		return false
	}
	if job.AssignmentText != "" && (job.Type == "HELPER" || len(job.AssignmentText) > 1024*1024) {
		return false
	}
	plan := job.hasMilestonePlan()
	if job.Worktree != nil && job.Worktree.Run != "" && !plan {
		return false
	}
	if job.Type == "REVIEW" && !plan {
		var definition struct {
			Candidate *milestoneReviewOrder `json:"milestone_review_candidate"`
			Order     *struct {
				Run string `json:"run"`
			} `json:"milestone_review_order"`
			Environment int    `json:"review_environment"`
			Base        string `json:"review_base"`
			Expected    string `json:"expected_candidate"`
			Snapshot    *struct {
				Revision string `json:"revision"`
			} `json:"review_snapshot"`
		}
		if json.Unmarshal(job.Definition, &definition) != nil || definition.Expected != job.ExpectedCandidate ||
			!reflect.DeepEqual(definition.Candidate, job.MilestoneReview) ||
			(definition.Order != nil) != (job.MilestoneReview != nil) ||
			definition.Order != nil && definition.Order.Run != job.MilestoneReview.Run ||
			(job.ReviewEnvironment && (definition.Environment != 1 || definition.Snapshot == nil || job.Worktree == nil || definition.Base != job.Worktree.Base || definition.Snapshot.Revision != job.Worktree.Revision)) ||
			(!job.ReviewEnvironment && definition.Environment != 0) {
			return false
		}
	} else if job.ReviewEnvironment && job.Type != "REVIEW" {
		return false
	}
	if job.Type == "CODE" {
		if !job.validCodeBinding() {
			return false
		}
	} else if !job.privateExport() && job.ExpectedCandidate != "" {
		return false
	}
	if !uuidPattern.MatchString(job.ID) || job.ID != strings.ToLower(job.ID) ||
		!uuidPattern.MatchString(job.ExecutionID) ||
		!filepath.IsAbs(job.Directory) || strings.TrimSpace(job.Prompt) == "" || len(job.Prompt) > maxPromptBytes ||
		(job.Resume != "" && ((job.Type != "CODE" && !(job.ReviewEnvironment && job.Session != nil)) || !uuidPattern.MatchString(job.Resume))) {
		return false
	}
	ai := job.adapter() != nil && len(job.Context) > 0 && job.Context[0] == '['
	switch job.Type {
	case "HELPER":
		return job.Test == nil && job.Profile == nil && job.Worktree == nil && len(job.Definition) == 0 && (job.Executor == "shell" || ai)
	case "CODE", "REVIEW", "VALIDATE":
		return ai && len(job.Definition) > 0 && job.Definition[0] == '{' &&
			job.validDevelopmentDirectory() &&
			(job.Test == nil || (job.Profile != nil && *job.Profile == "isolated-tests" &&
				uuidPattern.MatchString(job.Test.Workspace) && job.Test.Version > 0 &&
				job.Test.Revision == job.Worktree.Revision && job.Test.Run == job.Worktree.Run))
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
	lastTest           *atomic.Pointer[testEvidence]
	ollama             *atomic.Pointer[executorCapability]
	claudeStatus       *atomic.Pointer[string]
	quotas             *quotaReadings
	client             *http.Client
	endpoint           string
	token              string
	id                 string
	spool              *spool
	codex              *codexEvidence
	strictReviewSocket string
	testDBBroker       string
	limits             executionLimits // zero: defaults (M10.70)
}

type reportResponse struct {
	status               int
	legacyFieldRejection bool
}

// Journal and HTTPS bodies carry JSON, never HTML. Escaping each shell
// operator as six bytes in both result and transcript can exceed 1 MiB.
func agentJSON(value any) ([]byte, error) {
	var buf bytes.Buffer
	encoder := json.NewEncoder(&buf)
	encoder.SetEscapeHTML(false)
	err := encoder.Encode(value)
	return bytes.TrimSuffix(buf.Bytes(), []byte("\n")), err
}

func (a jobAgent) reportStatus(ctx context.Context, payload any) reportResponse {
	body, err := json.Marshal(payload)
	return a.reportEncoded(ctx, body, err)
}

func (a jobAgent) finishedStatus(ctx context.Context, meta event, result jobResult) reportResponse {
	payload := finishedReport(meta, result)
	if len(result.PackageCommands) == 0 {
		return a.reportStatus(ctx, payload)
	}
	body, err := agentJSON(payload)
	return a.reportEncoded(ctx, body, err)
}

func (a jobAgent) reportEncoded(ctx context.Context, body []byte, err error) reportResponse {
	if err != nil {
		return reportResponse{}
	}
	for {
		response := a.sendReportResponse(ctx, body, true)
		switch response.status {
		case http.StatusNoContent, http.StatusGone:
			return response
		case http.StatusBadRequest, http.StatusForbidden, http.StatusNotFound, http.StatusConflict,
			http.StatusRequestEntityTooLarge, http.StatusUnsupportedMediaType:
			log.Print("Agent report rejected; retained in spool")
			return response
		}
		timer := time.NewTimer(jobInterval)
		select {
		case <-ctx.Done():
			timer.Stop()
			return reportResponse{}
		case <-timer.C:
		}
	}
}

func (a jobAgent) sendReport(ctx context.Context, body []byte) int {
	return a.sendReportResponse(ctx, body, false).status
}

func (a jobAgent) sendReportResponse(ctx context.Context, body []byte, detectLegacyField bool) reportResponse {
	endpoint := strings.TrimSuffix(a.endpoint, pullPath) + reportPath
	response, err := post(ctx, a.client, endpoint, a.token, body)
	if err != nil {
		return reportResponse{}
	}
	defer response.Body.Close()
	reply := reportResponse{status: response.StatusCode}
	if detectLegacyField && reply.status == http.StatusBadRequest {
		// The accepted baseline parser uses this response for unknown fields.
		var rejection struct {
			Error string `json:"error"`
		}
		data, err := io.ReadAll(io.LimitReader(response.Body, 512))
		reply.legacyFieldRejection = err == nil && json.Unmarshal(data, &rejection) == nil &&
			rejection.Error == "Invalid job data."
	}
	return reply
}

func (a jobAgent) report(ctx context.Context, payload any) bool {
	return a.reportStatus(ctx, payload).status == http.StatusNoContent
}

func (a jobAgent) reportStart(ctx context.Context, job assignment, started string, live bool, dir string) bool {
	var resolved *startResolution
	if job.ResolveStart && job.Executor != "shell" {
		if loadRecord(dir, "resolution.json", &resolved) != nil || resolved == nil {
			return false
		}
	}
	return a.report(ctx, struct {
		event
		Resolved  *startResolution `json:"resolved,omitempty"`
		StartedAt string           `json:"started_at"`
		Live      bool             `json:"live_output,omitempty"`
	}{event{a.id, job.ID, job.ExecutionID, "started"}, resolved, started, live})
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
	response := a.reportFinished(ctx, meta, job, result)
	if response.status != http.StatusNoContent {
		return
	}
	if a.lastTest != nil && !result.Cancelled && result.ExitCode != nil &&
		!slices.ContainsFunc(result.ReviewDiagnostics, reviewDiagnostic.withholdsEvidence) {
		var test testEvidence
		if loadRecord(dir, "last-test.json", &test) == nil &&
			(test.Version == 2 || *result.ExitCode != 124 && *result.ExitCode != 125) && test.Role == job.Type && test.Executor == job.Executor && !test.Finished.After(time.Now()) {
			for {
				old := a.lastTest.Load()
				if old != nil && !old.Finished.Before(test.Finished) || a.lastTest.CompareAndSwap(old, &test) {
					break
				}
			}
		}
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

func (a jobAgent) reportFinished(ctx context.Context, meta event, job assignment, result jobResult) reportResponse {
	response := a.finishedStatus(ctx, meta, result)
	if (job.Type != "CODE" && job.Type != "REVIEW") ||
		(result.ReviewCandidate != "" && slices.ContainsFunc(result.ReviewDiagnostics, reviewDiagnostic.withholdsEvidence)) {
		return response
	}

	response, result = a.retryLegacyFinished(ctx, meta, job, result, response)
	if response.status != http.StatusRequestEntityTooLarge || ctx.Err() != nil ||
		(result.TurnEvidence == nil && (result.StrictReview == nil || job.StrictReview != "")) {
		return response
	}

	// Allow one size retry without the older optional evidence fields.
	// Any diagnostic omission must come from the separate legacy 400 path.
	result.TurnEvidence = nil
	// A server which ordered strict evidence must receive that exact receipt,
	// including on a replay after a lost response.
	if job.StrictReview == "" {
		result.StrictReview = nil
	}
	response = a.finishedStatus(ctx, meta, result)
	response, _ = a.retryLegacyFinished(ctx, meta, job, result, response)
	return response
}

func (a jobAgent) retryLegacyFinished(ctx context.Context, meta event, job assignment, result jobResult, response reportResponse) (reportResponse, jobResult) {
	if !response.legacyFieldRejection {
		return response, result
	}
	const (
		diagnostics = 1 << iota
		strict
		turns
		executionPreflight
	)
	available := 0
	if job.Type == "REVIEW" && result.OutputCount != nil && len(result.ReviewDiagnostics) != 0 {
		available |= diagnostics
	}
	if job.Type == "REVIEW" && job.StrictReview == "" && result.StrictReview != nil {
		available |= strict
	}
	if result.TurnEvidence != nil {
		available |= turns
	}

	if result.ExecutionPreflight != "" {
		available |= executionPreflight
	}

	// Legacy parsers reject unknown keys without naming them. Try the smallest
	// omissions first, with the newest field first at each size. Each request
	// uses the original journal and keeps the execution and candidate identity.
	sent := result
	for _, omit := range [...]int{executionPreflight, diagnostics, strict, turns, diagnostics | strict,
		diagnostics | turns, strict | turns, diagnostics | strict | turns, executionPreflight | diagnostics,
		executionPreflight | strict, executionPreflight | diagnostics | strict} {
		if !response.legacyFieldRejection || ctx.Err() != nil {
			break
		}
		if omit&available != omit {
			continue
		}
		fallback := result
		if omit&executionPreflight != 0 {
			fallback.ExecutionPreflight = ""
		}
		if omit&diagnostics != 0 {
			fallback.ReviewDiagnostics = nil
		}
		if omit&strict != 0 {
			fallback.StrictReview = nil
		}
		if omit&turns != 0 {
			fallback.TurnEvidence = nil
		}
		response = a.finishedStatus(ctx, meta, fallback)
		sent = fallback
	}
	return response, sent
}

func finishedReport(meta event, result jobResult) any {
	var payload any = struct {
		event
		jobResult
	}{meta, result}
	if result.OutputCount != nil {
		payload = struct {
			event
			FinishedAt           string              `json:"finished_at"`
			CodexFinishedAt      string              `json:"codex_finished_at,omitempty"`
			ExitCode             *int                `json:"exit_code"`
			Failure              *string             `json:"failure"`
			StdoutTruncated      bool                `json:"stdout_truncated"`
			StderrTruncated      bool                `json:"stderr_truncated"`
			FinalSequence        int                 `json:"final_sequence"`
			Usage                map[string]int64    `json:"usage,omitempty"` // legacy journal
			UsageEvents          []usageEvent        `json:"usage_events,omitempty"`
			TurnEvidence         *turnEvidence       `json:"turn_evidence,omitempty"`
			SessionID            string              `json:"session_id,omitempty"`
			Result               string              `json:"result,omitempty"`
			CodeCandidate        string              `json:"code_candidate,omitempty"`
			PackageCommands      []packageCommand    `json:"package_commands,omitempty"`
			ReviewDiagnostics    []reviewDiagnostic  `json:"review_diagnostics,omitempty"`
			ReviewCandidate      string              `json:"review_candidate,omitempty"`
			StrictReview         *strictReviewReport `json:"strict_review,omitempty"`
			AdministrativeDetail string              `json:"administrative_detail,omitempty"`
			OllamaPreflight      string              `json:"ollama_preflight,omitempty"`
			OllamaDetail         string              `json:"ollama_detail,omitempty"`
			ExecutionPreflight   string              `json:"execution_preflight,omitempty"`
			ClaudePreflight      string              `json:"claude_preflight,omitempty"`
			TestPreflight        string              `json:"test_preflight,omitempty"`
			Cancelled            bool                `json:"cancelled,omitempty"`
			LaunchID             string              `json:"launch_id,omitempty"`
		}{meta, result.FinishedAt, result.CodexFinishedAt, result.ExitCode, result.Failure,
			result.StdoutTruncated, result.StderrTruncated, *result.OutputCount, result.Usage, result.UsageEvents, result.TurnEvidence, result.SessionID, result.Result, result.CodeCandidate, result.PackageCommands, result.ReviewDiagnostics, result.ReviewCandidate, result.StrictReview, result.AdministrativeDetail, result.OllamaPreflight, result.OllamaDetail, result.ExecutionPreflight, result.ClaudePreflight, result.TestPreflight, result.Cancelled, result.LaunchID}
	}
	return payload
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
	var lastAccess, lastCandidate string
	var started string
	for {
		a.transferEnvironmentAccess(ctx, dir, job, &lastAccess)
		a.transferCandidate(ctx, dir, job, &lastCandidate)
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
	if syncDirectory(dir) != nil || !a.reportStart(ctx, job, started, true, dir) {
		return
	}
	lastContext := 0
	var retryContext time.Time
	transferContext := func(final *jobResult) bool {
		if !job.ObserveContext || (final != nil && final.SessionID == "") {
			return true
		}
		if final == nil && time.Now().Before(retryContext) {
			return false
		}
		var reading contextReading
		if err := loadRecord(dir, "context.json", &reading); err != nil {
			return errors.Is(err, os.ErrNotExist)
		}
		if reading.Sequence <= lastContext || (final != nil && reading.Session != final.SessionID) {
			return true
		}
		payload := struct {
			event
			Reading contextReading `json:"reading"`
		}{event{a.id, job.ID, job.ExecutionID, "context"}, reading}
		// Live delivery shares time with output. Once the executor has finished,
		// its matching final sample follows the durable output/finish retry path.
		attempt := ctx
		if final == nil {
			var cancel context.CancelFunc
			attempt, cancel = context.WithTimeout(ctx, 5*time.Second)
			defer cancel()
		}
		if !a.report(attempt, payload) {
			retryContext = time.Now().Add(jobInterval)
			return false
		}
		lastContext = reading.Sequence
		return true
	}
	var lastDraft string
	drafts := job.supportsReviewDrafts()
	liveValidation := job.Type == "VALIDATE" && !job.hasMilestonePlan()
	for sequence := 1; ctx.Err() == nil; {
		transferContext(nil)
		a.transferEnvironmentAccess(ctx, dir, job, &lastAccess)
		a.transferCandidate(ctx, dir, job, &lastCandidate)
		if (drafts && lastContext > 0) || liveValidation {
			a.transferDraft(ctx, dir, job, &lastDraft)
		}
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
				}{event{a.id, job.ID, job.ExecutionID, "test_ready"}, job.Test.Version, codex.CodexFinishedAt, binding}).status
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
				if syncDirectory(dir) == nil && transferContext(&result) {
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
	a.launch(ctx, dir, job, launch)
}

func (a jobAgent) launch(ctx context.Context, dir string, job assignment, launch string) {
	if !job.authorizedFor(a.id) {
		return
	}
	request := struct {
		event
		LaunchID    string           `json:"launch_id"`
		Binding     *executorBinding `json:"executor_binding,omitempty"`
		Environment json.RawMessage  `json:"test_environment,omitempty"`
	}{event{a.id, job.ID, job.ExecutionID, "launch"}, launch, job.Binding, job.TestEnvironment}
	status := a.reportStatus(ctx, request).status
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

// Publish cancellation in place of an order only before any local start.
func (a jobAgent) cancelJob(ctx context.Context, request cancellation, workers *sync.WaitGroup) {
	dir, err := a.spool.publish(request.ID, "unstarted.json", request, true)
	if err == nil {
		if saveUnstarted(dir, "") != nil {
			return
		}
		workers.Go(func() { a.transfer(ctx, dir, request.assignment(), nil) })
		return
	}
	if !errors.Is(err, os.ErrExist) {
		return
	}
	dir = filepath.Join(a.spool.path, request.ID)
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
	// A crash can leave a complete rename visible before the parent fsync.
	if err := syncDirectory(a.spool.path); err != nil {
		return err
	}
	entries, err := os.ReadDir(a.spool.path)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		// No worker can have started from an unpublished order. The server
		// will redeliver the reservation (or cancellation) with the same ID.
		if id, staged := strings.CutPrefix(entry.Name(), incomingPrefix); staged && uuidPattern.MatchString(id) {
			stage := filepath.Join(a.spool.path, entry.Name())
			if onlySpoolRecords(stage, "order.json", "unstarted.json") {
				if err := os.RemoveAll(stage); err != nil {
					return err
				}
			}
			continue
		}
		if !entry.IsDir() || !uuidPattern.MatchString(entry.Name()) {
			continue
		}
		dir := filepath.Join(a.spool.path, entry.Name())
		recoverReviewExportCleanup(dir)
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
			log.Print("Incomplete job spool record retained")
			continue
		}
		var launch string
		launchErr := loadRecord(dir, "launch.json", &launch)
		// Only a pristine journal proves that no supervisor could have
		// started. Reacquire server authorization for the exact order. Once
		// spawn.json exists only report recovery is permitted.
		plan := job.hasMilestonePlan()
		if (job.privateExport() || plan) && missing(filepath.Join(dir, "spawn.json")) &&
			missing(filepath.Join(dir, "result.json")) && (!job.authorizedFor(a.id) || !job.assignmentIntact()) {
			log.Print("Recovery refused a foreign or changed assignment")
			continue
		}
		replayLaunch := plan || job.codePackage() != nil || job.privateExport()
		if errors.Is(launchErr, os.ErrNotExist) && replayLaunch && onlySpoolRecords(dir, "order.json", "cancel.json") {
			workers.Go(func() { a.execute(ctx, dir, job) })
			continue
		}
		if launchErr == nil {
			if missing(filepath.Join(dir, "spawn.json")) && onlySpoolRecords(dir, "order.json", "launch.json", "cancel.json", "no-spawn.json") {
				if replayLaunch && missing(filepath.Join(dir, "no-spawn.json")) {
					workers.Go(func() { a.launch(ctx, dir, job, launch) })
					continue
				}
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
				if hasStart && !a.reportStart(ctx, job, started, false, dir) {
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
	TestProbe          *workspaceChallenge `json:"test_probe"`
	StoragePaths       []string            `json:"storage_paths"`
	GitOperation       *gitAssignment      `json:"git_operation"`
	Order              json.RawMessage     `json:"job"`
	Job                assignment          `json:"-"`
	Cancellations      []cancellation      `json:"cancellations"`
	StdoutCleanups     []cancellation      `json:"stdout_cleanups"`
	WorkspacePathCheck *workspacePathCheck `json:"workspace_path_check"`
	ProjectExport      *projectExportOrder `json:"project_export"`
	ProjectImport      *projectImportOrder `json:"project_import"`
}

func decodeReply(response *http.Response, acceptJobs bool) (pullReply, error) {
	var reply pullReply
	data, err := io.ReadAll(io.LimitReader(response.Body, maxCodeOrder+1))
	if err != nil || len(data) > maxCodeOrder || json.Unmarshal(data, &reply) != nil ||
		(len(reply.Order) > 0 && json.Unmarshal(reply.Order, &reply.Job) != nil) ||
		((reply.Job.Type == "VALIDATE" || reply.Job.hasMilestonePlan()) && jsonv2.Unmarshal(reply.Order, &assignment{}, jsonv2.RejectUnknownMembers(true)) != nil) ||
		(len(data) > maxControlReply && reply.Job.ID == "" && (reply.GitOperation == nil || reply.GitOperation.Acceptance == nil)) ||
		(reply.Job.ID != "" && (!acceptJobs || !reply.Job.valid())) ||
		(reply.GitOperation != nil && !reply.GitOperation.valid()) ||
		(reply.WorkspacePathCheck != nil && !reply.WorkspacePathCheck.valid()) ||
		(reply.ProjectExport != nil && !reply.ProjectExport.valid()) ||
		(reply.ProjectImport != nil && !reply.ProjectImport.valid()) ||
		(reply.TestProbe == nil && reply.Job.ID == "" && len(reply.Cancellations) == 0 && len(reply.StdoutCleanups) == 0 && reply.GitOperation == nil && reply.StoragePaths == nil && reply.WorkspacePathCheck == nil && reply.ProjectExport == nil && reply.ProjectImport == nil) || len(reply.StoragePaths) > 20 {
		if reply.Job.Type == "VALIDATE" {
			return pullReply{}, errors.New("invalid VALIDATE assignment or incompatible VALIDATE executor contract v1")
		}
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
