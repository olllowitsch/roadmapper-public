package main

import (
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"
)

type checkpointSession struct {
	Goal              string `json:"goal,omitempty"`
	Extended          bool   `json:"extended,omitempty"`
	SourceRevision    string `json:"source_revision,omitempty"`
	AcceptedCandidate string `json:"accepted_candidate,omitempty"`
	Key               string `json:"key"`
	SourceJob         string `json:"source_job,omitempty"`
}

// This receipt stays in the agent-owned spool. The CLI keeps the rollout in
// its existing home. Each new job creates its own scratch and private export.
type sessionReceipt struct {
	Executor, SelectedProvider                                 string
	Revision, Base, Directory                                  string
	Key, Role, Model, Effort, Provider, Version, ID, Candidate string
}

func (current sessionReceipt) matches(previous sessionReceipt, id string) bool {
	return current.Executor == previous.Executor && current.SelectedProvider == previous.SelectedProvider && previous.ID == id && previous.Candidate != "" && current.Model != "" && current.Effort != "" &&
		current.Version != "" && current.Provider != "" && current.Key == previous.Key &&
		current.Role == previous.Role && current.Model == previous.Model && current.Effort == previous.Effort &&
		current.Provider == previous.Provider && current.Version == previous.Version
}

func bindCheckpointSession(launch executorLaunch, job assignment, dir, candidate string) (sessionReceipt, startResolution, bool) {
	// Resolve as a new launch so a thread's inherited settings cannot hide a change.
	fresh := job
	fresh.Resume = ""
	config, provider := launch.Resolve(fresh)
	current := sessionReceipt{Key: job.Session.Key, Role: job.Type, Model: config.Model.Value, Effort: config.Reasoning.Value, Version: config.Version, Provider: provider}
	// Empty executor is the original Codex receipt format.
	if job.Executor != "codex" {
		current.Executor = job.Executor
	}
	if job.Binding != nil {
		current.SelectedProvider = stringValue(job.Binding.Provider)
	}
	current.Revision, current.Base = job.Worktree.Revision, job.Worktree.Base
	current.Directory = filepath.Join(job.Worktree.Workspace, "roadmapper-"+current.Revision)
	if job.Resume == "" {
		return current, config, true
	}
	var previous sessionReceipt
	spool := filepath.Dir(dir)
	if loadRecord(filepath.Join(spool, job.Session.SourceJob), "session.json", &previous) != nil {
		return current, config, false
	}
	return current, config, current.canResume(previous, job, candidate)
}

func (current sessionReceipt) canResume(previous sessionReceipt, job assignment, candidate string) bool {
	if !current.matches(previous, job.Resume) {
		return false
	}
	// A new worktree or private export needs a CLI whose explicit cwd on resume has been verified.
	if job.Session.Extended && (job.ReviewEnvironment || job.Session.SourceRevision != "") && current.Executor == "" && current.Version != "0.173.0" {
		return false
	}
	if job.Session.SourceRevision != "" {
		return (job.Type != "CODE" || strings.HasPrefix(candidate, current.Base+":")) && job.Session.Extended &&
			previous.Revision == job.Session.SourceRevision && previous.Revision != current.Revision &&
			previous.Directory == filepath.Join(job.Worktree.Workspace, "roadmapper-"+previous.Revision) &&
			previous.Candidate == job.Session.AcceptedCandidate
	}
	return (!job.Session.Extended || (previous.Revision == current.Revision && previous.Base == current.Base &&
		previous.Directory == current.Directory)) && (job.Type != "CODE" || candidate == previous.Candidate)
}

func sessionHandoff(job assignment, candidate string, paths []string) string {
	count := len(paths)
	if count > 20 {
		paths = paths[:20]
	}
	if paths == nil {
		paths = []string{}
	}
	names, _ := json.Marshal(paths)
	return fmt.Sprintf("Use prior conversation only as project knowledge. Current goal: %.320q (full assignment below). Never restore earlier work or carry over a verdict. Job %s, revision %s, current working directory %q, accepted base %s, current candidate %s. Changed paths relative to base (%d total, first 20): %s.\n\n",
		job.Session.Goal, job.ID, job.Worktree.Revision, job.Directory, job.Worktree.Base, candidate, count, names)
}
