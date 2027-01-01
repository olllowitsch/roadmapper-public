package main

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"time"
	"unicode/utf8"
)

type regressionCase struct{ Finding, Test, Binding string }
type recoveryOrder struct {
	Version         int
	Cases           []regressionCase
	Focus, Approval string
	original        string
}
type regressionProgram struct {
	Script     string
	Runtimes   []string
	Assertions []struct {
		Name                 string
		Reproduced, Expected *int64
	}
}
type regressionRun struct {
	Receipt string  `json:"receipt"`
	Values  []int64 `json:"values"`
}
type recoveryEvidence struct {
	Finding string          `json:"finding"`
	Runs    []regressionRun `json:"runs"`
}

func (j assignment) recoveryOrder() *recoveryOrder {
	var d struct {
		Repeat struct {
			Recovery *recoveryOrder
			Original string `json:"original_candidate"`
		} `json:"milestone_repeat"`
	}
	if j.Type != "REVIEW" || j.MilestoneReview == nil || !j.ReviewEnvironment || json.Unmarshal(j.Definition, &d) != nil || d.Repeat.Recovery == nil {
		return nil
	}
	d.Repeat.Recovery.original = d.Repeat.Original
	return d.Repeat.Recovery
}

// Only the immediate sealed predecessor of Fixes is eligible. Never fall
// back to main, a worktree, or a different checkpoint.
func (r *reviewCopy) regressionSource(j assignment, order *recoveryOrder) string {
	if j.MilestoneReview == nil || order == nil || order.Version != 0 && (order.Version != 2 || j.ResultContract != 2) || j.ID == "" || !testDigestPattern.MatchString(order.Approval) || len(order.Cases) == 0 {
		return ""
	}
	seen := map[string]bool{}
	for _, c := range order.Cases {
		if !testDigestPattern.MatchString(c.Binding) || c.Test != "AB-"+c.Binding[:60] ||
			!strings.HasPrefix(c.Finding, "FX-") || !testDigestPattern.MatchString(c.Finding[3:]) || seen[c.Test] || seen[c.Finding] {
			return ""
		}
		seen[c.Test], seen[c.Finding] = true, true
	}
	chain := j.MilestoneReview.Chain
	if len(chain) < 2 || r.observed == "" || r.observed != j.ExpectedCandidate || order.original == r.observed {
		return ""
	}
	index := len(chain) - 2
	role := checkpointRole(index)
	if chain[index+1].Commit+":"+chain[index+1].Tree != j.ExpectedCandidate || chain[index].Commit+":"+chain[index].Tree != order.original || r.checkpoints[role] == nil {
		return ""
	}
	return filepath.Join(filepath.Dir(r.source), role)
}

func regressionHash(data string) string { return fmt.Sprintf("%x", sha256.Sum256([]byte(data))) }

func (p regressionProgram) vectors() (names [][]any, before, after []int64) {
	if len(p.Script) > codexResultLimit || strings.TrimSpace(p.Script) == "" || strings.ContainsRune(p.Script, 0) ||
		len(p.Runtimes) == 0 || !(codePackage{TestRuntimes: p.Runtimes}).validRuntimes() || len(p.Assertions) > 64 {
		return
	}
	seen := map[string]bool{}
	for _, a := range p.Assertions {
		if !packageID.MatchString(a.Name) || a.Name[0] < 'A' || seen[a.Name] || a.Reproduced == nil || a.Expected == nil ||
			!safeMeasurement(*a.Reproduced) || !safeMeasurement(*a.Expected) {
			return nil, nil, nil
		}
		seen[a.Name] = true
		names = append(names, []any{a.Name, *a.Reproduced, *a.Expected})
		before = append(before, *a.Reproduced)
		after = append(after, *a.Expected)
	}
	if slices.Equal(before, after) {
		return nil, nil, nil
	}
	return
}

func safeMeasurement(n int64) bool { return n >= -9007199254740991 && n <= 9007199254740991 }

// Owned by the serial REVIEW service. Only the supervisor can populate this
// journal. The executor reads the final selection after the service has joined.
type regressionSession struct {
	job    assignment
	order  *recoveryOrder
	states map[string]*regressionState
	log    func([]byte)
}

type regressionState struct {
	assertions [][]any
	program    regressionProgram
	attempt    int
	negative   bool
	command    *packageCommand
}

type regressionSide struct {
	testAttempt
	Side        string  `json:"side"`
	Phase       string  `json:"phase"`
	Diagnostic  string  `json:"diagnostic"`
	Values      []int64 `json:"values"`
	WorkCleanup *bool   `json:"work_cleanup"`
	Request     string  `json:"request_id"`
}

type regressionAttempt struct {
	Job      string           `json:"job"`
	Test     string           `json:"test"`
	Attempt  int              `json:"attempt"`
	Script   string           `json:"script_sha256"`
	Runtimes []string         `json:"runtimes"`
	Status   string           `json:"status"`
	Runs     []regressionSide `json:"runs"`
}

func regressionDiagnostic(output string) string {
	// The receipt travels separately, from the private manager directory.
	// Treat all script output (including imitation receipts) as untrusted text.
	if strings.HasPrefix(output, "Roadmapper common test runner:") {
		_, output, _ = strings.Cut(output, "\n")
		if end := strings.LastIndex(output, "ROADMAP_TEST_RECEIPT "); end >= 0 {
			output = output[:end]
		}
	}
	output = strings.TrimSpace(output)
	return output
}

func (side *regressionSide) measure(ctx context.Context, job assignment, private string, root *os.File, c regressionCase, p regressionProgram, names [][]any) *commonTestProof {
	payload, _ := json.Marshal([]any{job.ID, c.Binding, side.Candidate, regressionHash(p.Script), p.Runtimes, names})
	side.Request = regressionHash(string(payload))
	code, out, proof := runCommonTest(ctx, job, root, private, strings.Join(p.Runtimes, ","), p.Script, side)
	side.Exit, side.Diagnostic = code, regressionDiagnostic(out)
	if proof != nil {
		side.testAttempt = proof.attempt(job, c.Test)
	}
	switch {
	case side.WorkCleanup != nil && !*side.WorkCleanup:
		side.Phase = "cleanup_failed"
	case ctx.Err() == context.Canceled:
		side.Phase = "cancelled"
	case ctx.Err() == context.DeadlineExceeded || proof != nil && proof.Reason == "timeout":
		side.Phase = "timeout"
	case proof == nil || proof.Reason != "test":
		side.Phase = "infrastructure"
	case code != 0:
		side.Phase = "program_aborted"
	default:
		for _, name := range p.Runtimes {
			if len(proof.Runtimes[name]) == 0 {
				side.Phase, side.Diagnostic = "infrastructure", "missing runtime "+name
				return nil
			}
		}
		_, body, _ := strings.Cut(out, "\n")
		line, _, ok := strings.Cut(body, "\n")
		var values []int64
		side.Phase = "invalid_measurement"
		if !ok || regressionHash(line+"\n") != proof.Output || json.Unmarshal([]byte(line), &values) != nil || len(values) != len(names) {
			return nil
		}
		canonical, _ := json.Marshal(values)
		if string(canonical) != line || slices.ContainsFunc(values, func(n int64) bool { return !safeMeasurement(n) }) {
			return nil
		}
		// Preserve the exact diagnostic bytes, including terminal whitespace.
		// Never interpret a receipt-looking line in the script's output.
		side.Diagnostic = ""
		if proof.StderrBytes != 0 {
			_, diagnostic, ok := strings.Cut(body, "[ROADMAP stderr]\n")
			if !ok || proof.StderrBytes < 0 || proof.StderrBytes > len(diagnostic) ||
				regressionHash(diagnostic[:proof.StderrBytes]) != proof.Stderr {
				side.Phase = "infrastructure"
				return nil
			}
			side.Diagnostic = diagnostic[:proof.StderrBytes]
		}
		side.Phase, side.Values = "measured", values
		return proof
	}
	return nil
}

// Match the independent server checks in recoveryProof before reporting a pass.
func comparableRegression(a, b *commonTestProof) bool {
	return a.Digest != b.Digest && a.Hash != b.Hash && sameTestEnvironment(a, b)
}

func sameTestEnvironment(a, b *commonTestProof) bool {
	var x, y map[string]any
	if json.Unmarshal([]byte(a.Raw), &x) != nil || json.Unmarshal([]byte(b.Raw), &y) != nil {
		return false
	}
	for _, key := range []string{"executor", "isolation", "path", "policy_sha256", "profile_sha256", "runtimes", "fixtures", "offline_generations", "npm_cacache_digest"} {
		if !reflect.DeepEqual(x[key], y[key]) {
			return false
		}
	}
	return x["format"] == float64(1) && y["format"] == float64(1) && x["sockets"] == true && y["sockets"] == true &&
		(x["isolation"] == "bwrap" || !testEnvironmentTrusted && x["isolation"] == "inherited")
}

// The executor can still be draining its streams after a terminal event.
// Never start or credit an A/B measurement in that interval.
func (w *executionWatch) inModelTurn() bool {
	if w == nil {
		return true
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.terminal.IsZero() && w.fired == ""
}

func (s *regressionSession) request(ctx context.Context, r *reviewCopy, id, body string, out io.Writer) (exit int) {
	reject := func(reason string) int {
		fmt.Fprintln(out, "REVIEW A/B rejected:", reason)
		return 125
	}
	original := r.regressionSource(s.job, s.order)
	index := slices.IndexFunc(s.order.Cases, func(c regressionCase) bool { return c.Test == id })
	if ctx.Err() != nil || !r.limitWatch.inModelTurn() || original == "" || r.testChanged || index < 0 {
		return reject("no active matching assignment")
	}
	c := s.order.Cases[index]
	var p regressionProgram
	d := json.NewDecoder(strings.NewReader(body))
	d.DisallowUnknownFields()
	if !utf8.ValidString(body) || d.Decode(&p) != nil || d.Decode(new(any)) != io.EOF {
		return reject("expected a single regression program")
	}
	names, before, after := p.vectors()
	if names == nil {
		return reject("invalid script, assertions or runtimes")
	}
	state := s.states[id]
	if state != nil {
		switch {
		case !reflect.DeepEqual(state.assertions, names):
			return reject("assertions are frozen")
		case state.negative:
			return reject("negative measurement retained")
		case reflect.DeepEqual(state.program, p):
			return reject("duplicate program")
		}
	} else {
		state = &regressionState{assertions: names}
		s.states[id] = state
	}
	state.program, state.command = p, nil
	state.attempt++
	attempt := regressionAttempt{Job: s.job.ID, Test: id, Attempt: state.attempt, Script: regressionHash(p.Script), Runtimes: p.Runtimes}
	defer func() {
		// A diagnostic can explain a missing pair. It never proves a pass.
		if s.job.ResultContract == 2 && attempt.Status != "verified" {
			issue := attempt.Status
			if issue == "infrastructure" && len(attempt.Runs) > 0 {
				if reason := attempt.Runs[len(attempt.Runs)-1].Reason; reason != "" && reason != "test" {
					issue = reason
				}
			}
			if state.command == nil && issue != "export_integrity" && issue != "cleanup_failed" && issue != "cancelled" {
				state.command = &packageCommand{ID: c.Test, Candidate: &s.job.ExpectedCandidate, Command: "regression/" + attempt.Script, ExitCode: exit}
			}
			if state.command != nil {
				state.command.RecoveryIssue = issue
			}
		}
		data, _ := agentJSON(attempt)
		if len(data)+1 > reviewOutputBytes {
			state.command = nil
			exit = 125
			data = fmt.Appendf(nil, "REVIEW A/B response exceeds budget (%d bytes, maximum %d). Evidence withheld.", len(data)+1, reviewOutputBytes)
		}
		fmt.Fprintf(out, "%s\n", data)
		s.log(fmt.Appendf(nil, "REVIEW A/B %s\n", data))
	}()
	defer r.limitWatch.begin()()
	ctx, cancel := context.WithTimeout(ctx, 10*time.Minute)
	defer cancel()
	stop := func() bool { return ctx.Err() != nil || !r.limitWatch.inModelTurn() }
	evidence := &recoveryEvidence{Finding: c.Finding}
	var proofs [2]*commonTestProof
	role := checkpointRole(len(s.job.MilestoneReview.Chain) - 2)
	sides := []struct {
		name, tree, path, mismatch string
		files                      map[string]reviewFile
		want                       []int64
	}{
		{"original", s.order.original, original, "original_not_reproduced", r.checkpoints[role], before},
		{"fix", s.job.ExpectedCandidate, r.source, "fix_failed", r.files, after},
	}
	code := 0
	for i, target := range sides {
		side := regressionSide{Side: target.name, testAttempt: testAttempt{Candidate: target.tree, Exit: 125}, Phase: "export_integrity"}
		if verifyReviewTree(target.path, target.files, stop) {
			if root, err := os.Open(target.path); err == nil {
				proofs[i] = side.measure(ctx, s.job, r.root, root, c, p, names)
				root.Close()
				if !stop() && !verifyReviewTree(target.path, target.files, stop) {
					side.Phase = "export_integrity"
				}
			}
		}
		if stop() && side.Phase != "cleanup_failed" {
			side.Phase = "cancelled"
			if ctx.Err() == context.DeadlineExceeded {
				side.Phase = "timeout"
			}
		}
		attempt.Runs = append(attempt.Runs, side)
		switch side.Phase {
		case "cleanup_failed":
			r.recordExportIntegrity(reviewDiagnostic{Kind: "cleanup", Reason: "copy_cleanup"}, nil)
			attempt.Status = side.Phase
			return 125
		case "export_integrity":
			r.recordExportIntegrity(reviewDiagnostic{Kind: "integrity", Reason: "export_binding"}, nil)
			attempt.Status = side.Phase
			return 125
		case "timeout", "cancelled":
			attempt.Status = side.Phase
			return 124
		case "infrastructure":
			attempt.Status = side.Phase
			return 125
		case "measured":
			evidence.Runs = append(evidence.Runs, regressionRun{proofs[i].Raw, side.Values})
			if !state.negative && !slices.Equal(side.Values, target.want) {
				state.negative = true
				attempt.Status = target.mismatch
			}
		default:
			code = 1
			if !state.negative {
				attempt.Status = side.Phase
			}
		}
	}
	if code != 0 {
		return code
	}
	if !comparableRegression(proofs[0], proofs[1]) {
		attempt.Status = "incomparable"
		return 125
	}
	if stop() {
		attempt.Status = "cancelled"
		return 124
	}
	if state.negative {
		code = 1
	} else {
		attempt.Status = "verified"
	}
	state.command = &packageCommand{ID: c.Test, Candidate: &s.job.ExpectedCandidate, Command: "regression/" + attempt.Script, Recovery: evidence, ExitCode: code}
	return code
}

// No execution here. A changed final declaration, omitted case, failed retry
// or report from another job cannot select an earlier successful measurement.
func (s *regressionSession) commands(message string, prior []packageCommand) []packageCommand {
	var report struct {
		Job, Candidate string
		Comparison     []struct {
			Original, Status string
			Regression       *regressionProgram
		}
	}
	if json.Unmarshal([]byte(message), &report) != nil || report.Job != s.job.ID || report.Candidate != s.job.ExpectedCandidate {
		return prior
	}
	for _, c := range s.order.Cases {
		state := s.states[c.Test]
		if state == nil || state.command == nil {
			continue
		}
		for _, item := range report.Comparison {
			if item.Original != c.Finding {
				continue
			}
			if state.command.RecoveryIssue == "" && ((!state.negative && item.Status != "resolved") ||
				((!state.negative || item.Regression != nil) && !reflect.DeepEqual(item.Regression, &state.program))) {
				break
			}
			next := append(prior, *state.command)
			data, err := agentJSON(next)
			if err != nil || len(data) > packageEvidenceBytes || len(next) > 101 {
				s.log([]byte("REVIEW A/B package_commands capacity exceeded, evidence withheld\n"))
				return prior
			}
			prior = next
			break
		}
	}
	return prior
}
