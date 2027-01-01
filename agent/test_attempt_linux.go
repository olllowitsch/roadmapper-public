package main

import (
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"regexp"
	"slices"
	"strings"
	"time"
)

// Shared diagnostic projection. The common manager binds its full run
// record with a digest. Monitored REVIEW uses its own export-bound digest.
// Only authenticated supervisor records may enter the finish channel.
type testAttempt struct {
	Reason    string   `json:"execution_reason,omitempty"`
	Job       string   `json:"job"`
	Execution string   `json:"execution"`
	Candidate string   `json:"candidate"`
	Exit      int      `json:"exit_code"`
	Checks    []string `json:"checks"`
	Target    string   `json:"target"`
	Export    string   `json:"export_sha256"`
	Script    string   `json:"script_sha256"`
	Profile   string   `json:"profile_sha256"`
	Runtimes  []string `json:"runtimes"`
	Path      string   `json:"path"`
	Duration  int64    `json:"duration_ms"`
	Output    string   `json:"output_sha256"`
	Stderr    string   `json:"stderr_sha256"`
	Cleanup   *bool    `json:"cleanup"`
	Integrity bool     `json:"integrity"`
	Receipt   string   `json:"receipt_sha256"`
}

func (p *commonTestProof) attempt(j assignment, checks ...string) testAttempt {
	return testAttempt{Reason: p.Reason, Job: j.ID, Execution: j.ExecutionID, Checks: checks, Candidate: p.GitCandidate, Target: p.Target,
		Export: p.Digest, Script: p.Script, Profile: p.Profile, Runtimes: slices.Sorted(maps.Keys(p.Runtimes)),
		Path: p.Path, Duration: p.Duration, Output: p.Output, Stderr: p.Stderr, Exit: *p.Exit,
		Cleanup: &p.Cleanup, Integrity: p.Integrity != nil && len(p.Integrity) == 0, Receipt: p.Hash}
}

type testContract struct {
	Version  int      `json:"version"`
	Runtimes []string `json:"test_runtimes"`
}

func (j assignment) testContract() *testContract {
	var d struct {
		Review *testContract `json:"review_tests"`
		Code   *testContract `json:"code_tests"`
	}
	if json.Unmarshal(j.Definition, &d) != nil {
		return nil
	}
	if j.Type == "REVIEW" {
		return d.Review
	}
	if j.Type == "CODE" {
		return d.Code
	}
	return nil
}

var reviewCheckName = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_./-]{0,139}$`)

func requestedChecks(value string) []string {
	ids := strings.Split(value, ",")
	seen := map[string]bool{}
	for _, id := range ids {
		if !reviewCheckName.MatchString(id) || seen[id] {
			return nil
		}
		seen[id] = true
	}
	return ids
}

func (r *reviewCopy) runtimeNames(requested string) []string {
	return mergeTools(requested, r.required)
}

func mergeTools(requested string, required []string) []string {
	names := append([]string{}, required...)
	if requested != "" {
		names = append(names, strings.Split(requested, ",")...)
	}
	slices.Sort(names)
	return slices.Compact(names)
}

func (r *reviewCopy) recordAttempt(checks []string, script, requirements string, started time.Time, code int, out *reviewOutput, reply io.Writer) *testAttempt {
	if r.testJob == nil || !out.namespaces || r.testChanged || !out.ready || !r.limitWatch.inModelTurn() {
		return nil
	}
	cleaned := true
	a := &testAttempt{Job: r.testJob.ID, Execution: r.testJob.ExecutionID, Candidate: r.observed, Exit: code, Checks: checks, Target: "candidate",
		Export: r.comparisonHash, Script: script, Profile: r.testProfile, Runtimes: r.runtimeNames(requirements),
		Path: out.path, Duration: time.Since(started).Milliseconds(), Output: out.stdoutHash, Stderr: out.stderrHash, Cleanup: &cleaned, Integrity: true}
	if out.development {
		a.Profile = regressionHash("VALIDATE/development/v1")
	}
	body, _ := agentJSON([]any{a.Job, a.Execution, r.observed, a.Checks, a.Target, a.Export, a.Script, a.Profile, a.Runtimes, a.Path, a.Duration, a.Output, a.Stderr, code, a.Integrity, a.Cleanup})
	a.Receipt = regressionHash(string(body))
	data, _ := json.Marshal(a)
	fmt.Fprintf(reply, "\nROADMAP_TEST_RECEIPT %s\n", data)
	if code == 0 && len(checks) > 0 {
		if r.attempts == nil {
			r.attempts = make(map[string]packageCommand)
		}
		r.attempts[a.Receipt] = packageCommand{ID: "RV-" + a.Receipt[:60], Candidate: &r.observed, Command: "review/" + script, Attempt: a}
	}
	return a
}

// Only transfer receipts actually cited in the final answer. Model output
// selects records from the current job journal, never creates a record.
func (r *reviewCopy) selectedAttempts(message string, prior []packageCommand, log io.Writer) []packageCommand {
	type row struct {
		Receipt string `json:"receipt_sha256"`
	}
	var report struct {
		Criteria, Checks, Regressions []row
		Core                          []row `json:"core_tests"`
		Extra                         []row `json:"additional_tests"`
	}
	if r.testChanged || json.Unmarshal([]byte(message), &report) != nil {
		return prior
	}
	records := slices.Clone(prior)
	seen := map[string]bool{}
	for _, rows := range [][]row{report.Criteria, report.Checks, report.Regressions, report.Core, report.Extra} {
		for _, item := range rows {
			if entry, ok := r.attempts[item.Receipt]; ok && !seen[item.Receipt] {
				records = append(records, entry)
				seen[item.Receipt] = true
			}
		}
	}
	if data, err := agentJSON(records); err != nil || len(data) > packageEvidenceBytes {
		fmt.Fprintf(log, "REVIEW evidence exceeds transport budget (%d bytes, %d records; maximum %d bytes).\n", len(data), len(records), packageEvidenceBytes)
		return prior
	}
	return records
}
