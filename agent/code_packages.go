package main

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"regexp"
	"slices"
	"strings"
	"time"
)

type codePackage struct {
	ID          string   `json:"id"`
	Order       int      `json:"order"`
	Input       string   `json:"input_candidate"`
	Source      string   `json:"source_job"`
	CoreTests   []string `json:"core_test_ids"`
	Regressions []string `json:"regression_ids"`
	PlanHash    string   `json:"plan_hash,omitempty"`
}

func (pkg codePackage) caseIDs(job assignment) []string {
	// Older deliveries appended the regression IDs to core_test_ids on
	// the wire. Recover a spooled order only if its original assignment
	// independently confirms that exact expansion.
	n := len(pkg.CoreTests) - len(pkg.Regressions)
	if len(pkg.Regressions) > 0 && n >= 0 && slices.Equal(pkg.CoreTests[n:], pkg.Regressions) {
		var original struct {
			Package  codePackage     `json:"package_execution"`
			Commands json.RawMessage `json:"verification_command_ids"`
		}
		text, ok := strings.CutPrefix(job.AssignmentText, "Checkpoint definition (JSON):\n")
		line, _, _ := strings.Cut(text, "\n")
		if ok && json.Unmarshal([]byte(line), &original) == nil && original.Commands == nil &&
			original.Package.ID == pkg.ID && original.Package.Order == pkg.Order &&
			slices.Equal(original.Package.CoreTests, pkg.CoreTests[:n]) && slices.Equal(original.Package.Regressions, pkg.Regressions) {
			return pkg.CoreTests
		}
	}
	return slices.Concat(pkg.CoreTests, pkg.Regressions)
}

func (pkg codePackage) commandIDs(job assignment) []string {
	return slices.Concat([]string{"@package"}, pkg.caseIDs(job))
}

var packageID = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`)

func (job assignment) codePackage() *codePackage {
	var definition struct {
		Package *codePackage `json:"package_execution"`
	}
	if json.Unmarshal(job.Definition, &definition) != nil {
		return nil
	}
	return definition.Package
}

func validPackageCandidate(value string, length int) bool {
	head, tree, ok := strings.Cut(value, ":")
	return ok && len(head) == length && len(tree) == length &&
		commitPattern.MatchString(head) && commitPattern.MatchString(tree)
}

func (pkg codePackage) valid(job assignment) bool {
	ids := pkg.caseIDs(job)
	if !job.CaptureCandidate || !job.ResolveStart || job.Resume != "" || !packageID.MatchString(pkg.ID) ||
		pkg.Order < 1 || pkg.Order > 50 || (pkg.Order > 1 && pkg.Input == "") ||
		(pkg.Input != "" && (!validPackageCandidate(pkg.Input, len(job.Worktree.Base)) || pkg.Source == "")) ||
		(pkg.Source != "" && (!uuidPattern.MatchString(pkg.Source) || pkg.Source == job.ID)) ||
		len(ids) > 100 {
		return false
	}
	seen := map[string]bool{}
	for _, id := range ids {
		if !packageID.MatchString(id) || seen[id] {
			return false
		}
		seen[id] = true
	}
	return true
}

func (pkg codePackage) matchesInput(workspace *os.File, dir string, job assignment) bool {
	actual := codeCandidate(workspace, dir, job)
	if pkg.Input != "" {
		return actual == pkg.Input
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	tree := gitValue(func(args ...string) *exec.Cmd { return gitCommand(ctx, job.Directory, args...) },
		"rev-parse", job.Worktree.Base+"^{tree}")
	return tree != "" && actual == job.Worktree.Base+":"+tree
}

// Candidate is set only when the observation is bound to one unchanged
// candidate. Agent-executed package checks additionally record their
// contract, both Git observations and the fixed expectation (exit 0).
type packageCommand struct {
	ID        string  `json:"id"`
	Candidate *string `json:"candidate"`
	Command   string  `json:"command"`
	ExitCode  int     `json:"exit_code"`
	Measured  *int64  `json:"measured,omitempty"`
	Runner    string  `json:"runner,omitempty"`
	Package   string  `json:"package,omitempty"`
	PlanHash  string  `json:"plan_hash,omitempty"`
	Start     string  `json:"start_candidate,omitempty"`
	End       string  `json:"end_candidate,omitempty"`
	Expected  *int    `json:"expected_exit_code,omitempty"`
}

// A REVIEW measures the sealed export, which includes the acceptance
// document. CODE results from the preceding worktree cannot substitute.
func (job assignment) measurementTrace(candidate string) *packageTrace {
	if job.Type != "REVIEW" || !job.ReviewEnvironment || candidate == "" || job.ExpectedCandidate != candidate {
		return nil
	}
	var definition struct {
		Repeat struct {
			Checks []struct{ Test, Command string } `json:"authorized_checks"`
		} `json:"milestone_repeat"`
	}
	if json.Unmarshal(job.Definition, &definition) != nil || len(definition.Repeat.Checks) == 0 {
		return nil
	}
	trace := &packageTrace{candidate: candidate, measurements: map[string]string{}}
	for _, check := range definition.Repeat.Checks {
		if !packageID.MatchString(check.Test) || check.Command == "" || trace.measurements[check.Command] != "" {
			return nil
		}
		trace.measurements[check.Command] = check.Test
	}
	return trace
}

// Only REVIEW measurements are observed from CLI events. CODE package
// evidence is produced by the agent itself (package_checks.go) and never
// derived from model-printed output.
type packageTrace struct {
	candidate    string
	measurements map[string]string
	commands     []packageCommand
}

func (trace *packageTrace) observe(line []byte) {
	var event struct {
		Item struct {
			Type     string `json:"type"`
			Command  string `json:"command"`
			Output   string `json:"aggregated_output"`
			ExitCode *int   `json:"exit_code"`
			Status   string `json:"status"`
		} `json:"item"`
	}
	if trace.measurements == nil || json.Unmarshal(line, &event) != nil {
		return
	}
	item := event.Item
	if item.Type != "command_execution" || item.ExitCode == nil || *item.ExitCode < 0 ||
		*item.ExitCode > 255 || len(item.Command) > 4096 || strings.ContainsRune(item.Command, '\x00') {
		return
	}
	id, ok := trace.measurements[item.Command]
	if !ok {
		return
	}
	// An ambiguous retry, a failed command or anything other than one
	// nonnegative JSON integer leaves the case without machine evidence.
	if i := slices.IndexFunc(trace.commands, func(c packageCommand) bool { return c.ID == id }); i >= 0 {
		trace.commands[i].Measured = nil
		return
	}
	observed := packageCommand{ID: id, Command: item.Command, Candidate: &trace.candidate, ExitCode: *item.ExitCode}
	var n *int64
	if item.Status == "completed" && *item.ExitCode == 0 && json.Unmarshal([]byte(item.Output), &n) == nil && n != nil && *n >= 0 && *n <= 9007199254740991 {
		observed.Measured = n
	}
	trace.commands = append(trace.commands, observed)
}

func (trace *packageTrace) receipt() []packageCommand {
	if trace == nil || len(trace.commands) == 0 {
		return nil
	}
	data, err := json.Marshal(trace.commands)
	if err != nil || len(data) > 96*1024 {
		return nil
	}
	return trace.commands
}
