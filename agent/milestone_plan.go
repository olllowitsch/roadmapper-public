package main

import (
	"context"
	"encoding/json"
	jsonv2 "encoding/json/v2"
	"os"
	"path/filepath"
	"time"
)

// The server owns the plan's criteria. Only its run identity, Git proof and
// fresh job binding affect the supervisor. Reject mixed wire contracts so
// that an embedded package, form or review snapshot cannot change execution.
type planDefinition struct {
	Plan     json.RawMessage `json:"milestone_plan"`
	CodeJob  string          `json:"code_job"`
	CodeBase string          `json:"code_base"`
	Base     string          `json:"base"`
	Expected string          `json:"expected_candidate"`
	Session  struct {
		Mode   string `json:"mode"`
		Ref    string `json:"ref"`
		Reason string `json:"reason"`
	} `json:"session_binding"`
}

// Only plans already anchored to a checkpoint use these fields. Keeping
// separate decoders prevents a new order from claiming a second identity.
type revisionPlanDefinition struct {
	planDefinition
	ID           string `json:"id"`
	CodeRevision string `json:"code_revision"`
	Revision     string `json:"revision"`
}

func (j assignment) hasMilestonePlan() bool {
	var marker struct {
		Plan json.RawMessage `json:"milestone_plan"`
	}
	return json.Unmarshal(j.Definition, &marker) == nil && marker.Plan != nil
}

func (j assignment) validMilestonePlan() bool {
	var d planDefinition
	var run struct {
		ID string `json:"id"`
	}
	w := j.Worktree
	if w == nil || !w.valid(j.Directory) {
		return false
	}
	if w.Run != "" {
		if jsonv2.Unmarshal(j.Definition, &d, jsonv2.RejectUnknownMembers(true)) != nil {
			return false
		}
	} else {
		var legacy revisionPlanDefinition
		if jsonv2.Unmarshal(j.Definition, &legacy, jsonv2.RejectUnknownMembers(true)) != nil {
			return false
		}
		if j.Type == "CODE" {
			if legacy.CodeRevision != w.Revision || legacy.Revision != "" || j.ExecutionID != "" && legacy.ID != w.Revision {
				return false
			}
		} else if legacy.Revision != w.Revision || legacy.ID != "" || legacy.CodeRevision != "" {
			return false
		}
		d = legacy.planDefinition
	}
	if json.Unmarshal(d.Plan, &run) != nil || !uuidPattern.MatchString(run.ID) || w.Run != "" && run.ID != w.Run ||
		(j.Type == "REVIEW" && !uuidPattern.MatchString(d.CodeJob)) || (j.Type != "REVIEW" && d.CodeJob != "") ||
		d.Expected != j.ExpectedCandidate || d.Expected != "" && !validPackageCandidate(d.Expected, len(w.Base)) {
		return false
	}
	profile := stringValue(j.Profile)
	if j.Type == "CODE" {
		if d.CodeBase != w.Base || d.Base != "" {
			return false
		}
		// A readiness probe contains no launch, session or instruction.
		if j.ExecutionID == "" {
			return true
		}
		if !j.CaptureCandidate ||
			profile != "restricted" && profile != "isolated-tests" && profile != "development" && profile != "development-db" {
			return false
		}
	} else if (j.Type != "VALIDATE" && j.Type != "REVIEW") || j.CaptureCandidate || profile != "restricted" || j.Test != nil ||
		d.CodeBase != "" || d.Expected == "" || d.Base != w.Base || !uuidPattern.MatchString(d.Session.Ref) {
		return false
	}
	if j.Binding == nil || !j.ResolveStart || d.Session.Mode != "job" || j.Resume != "" || j.Session != nil ||
		j.StrictReview != "" || j.MilestoneReview != nil || j.ReviewEnvironment != (j.Type == "REVIEW") ||
		j.RequireModelConfirmation || j.RoadmapPlanner || len(j.TestEnvironment) != 0 || len(j.ClaudeReviewSchema) != 0 ||
		j.AssignmentText != "" {
		return false
	}
	return j.Type != "VALIDATE" || j.Executor == "codex" && j.Binding.Provider == nil &&
		j.Binding.ValidationSHA256 == regressionHash(string(j.Definition)) &&
		j.Model == "" && j.Reasoning == "" && !j.ObserveContext && string(j.Context) == "[]"
}

// A read-only check runs on a private copy. Re-observe the original, pinned
// worktree as well, so an intact export cannot attest to a changed checkout.
func (j assignment) planCandidateMatches(workspace *os.File, dir string) bool {
	if j.ExpectedCandidate == "" || j.Worktree == nil ||
		!verifyCodeWorktree(filepath.Dir(j.Worktree.Workspace), workspace, j) {
		return false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	objects, err := os.MkdirTemp(dir, "candidate-objects-")
	if err != nil {
		return false
	}
	defer os.RemoveAll(objects)
	head, tree := stagedCodeTree(ctx, workspace, dir, j, objects)
	return tree != "" && head+":"+tree == j.ExpectedCandidate
}

// Apply this at the network boundary only. Previously journaled orders keep
// their original decoder for receipt delivery and recovery after a restart.
func (reply pullReply) currentDevelopment() bool {
	if git := reply.GitOperation; git != nil && git.Batch != nil {
		return false
	}
	if j := reply.Job; j.ID != "" && j.Type != "HELPER" && !j.hasMilestonePlan() {
		return false
	}
	if probe := reply.TestProbe; probe != nil {
		j := probe.assignment
		if probe.PackageInput != nil || j.sealedCandidate() != nil {
			return false
		}
		if j.Type == "CODE" {
			return j.hasMilestonePlan() && j.validCodeBinding()
		}
		return j.privateExport() && j.Worktree != nil && len(j.Definition) == 0 &&
			validPackageCandidate(j.ExpectedCandidate, len(j.Worktree.Base))
	}
	return true
}
