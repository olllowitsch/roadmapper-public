package main

import (
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"log"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

type gitAssignment struct {
	ID               string           `json:"id"`
	Revision         string           `json:"revision_id"`
	Workspace        string           `json:"workspace_directory"`
	Repository       string           `json:"repository_path"`
	Main             string           `json:"main_branch"`
	Previous         string           `json:"old_revision_id,omitempty"`
	Base             string           `json:"expected_base,omitempty"`
	Helpers          []string         `json:"helper_directories,omitempty"`
	Acceptance       *acceptanceOrder `json:"acceptance,omitempty"`
	SetAside         bool             `json:"set_aside,omitempty"`
	ReleaseTag       string           `json:"release_tag,omitempty"`
	ReleaseTimestamp string           `json:"release_timestamp,omitempty"`
	Attempt          int              `json:"attempt,omitempty"`
}

func (order gitAssignment) valid() bool {
	if !uuidPattern.MatchString(order.ID) || order.ID != strings.ToLower(order.ID) {
		return false
	}
	if order.ReleaseTag != "" {
		return releaseTagPattern.MatchString(order.ReleaseTag) && releaseTimestampPattern.MatchString(order.ReleaseTimestamp) &&
			order.Revision == "" && order.Previous == "" && order.Acceptance == nil && !order.SetAside &&
			commitPattern.MatchString(order.Base) && order.Attempt > 0
	}
	return order.ReleaseTimestamp == "" && uuidPattern.MatchString(order.Revision) && order.Revision == strings.ToLower(order.Revision) &&
		(!order.SetAside || (order.Acceptance == nil && order.Previous == order.Revision)) &&
		((order.Acceptance != nil && order.Previous == "" && commitPattern.MatchString(order.Base) && order.Attempt > 0 && order.Acceptance.valid()) ||
			(order.Acceptance == nil && order.Previous == "" && (order.Base == "" || commitPattern.MatchString(order.Base)) && order.Attempt == 0) ||
			(order.Acceptance == nil && uuidPattern.MatchString(order.Previous) && order.Previous == strings.ToLower(order.Previous) &&
				(order.Previous != order.Revision || order.SetAside) && commitPattern.MatchString(order.Base) && order.Attempt > 0))
}

type gitResult struct {
	Status     string           `json:"status"`
	Base       *string          `json:"base_commit"`
	Detail     *string          `json:"detail"`
	Acceptance *acceptanceProof `json:"-"`
}

func gitFailure(status, detail string, base *string) gitResult {
	return gitResult{Status: status, Detail: &detail, Base: base}
}

func gitCommand(ctx context.Context, dir string, args ...string) *exec.Cmd {
	options := []string{
		"-c", "core.hooksPath=/dev/null", "-c", "core.attributesFile=/dev/null",
		"-c", "core.fsmonitor=false", "-c", "core.sparseCheckout=false",
		"-c", "maintenance.auto=false", "-c", "gc.auto=0",
	}
	cmd := exec.CommandContext(ctx, "/usr/bin/git", append(options, args...)...)
	cmd.Dir = dir
	// The operation uses only local Git objects and the explicitly assigned repository.
	cmd.Env = []string{"PATH=/usr/bin:/bin", "LC_ALL=C", "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null",
		"GIT_ATTR_NOSYSTEM=1", "GIT_TERMINAL_PROMPT=0", "GIT_ALLOW_PROTOCOL=", "GIT_NO_REPLACE_OBJECTS=1",
		"GIT_NO_LAZY_FETCH=1", "GIT_OPTIONAL_LOCKS=0"}
	return cmd
}

func missing(path string) bool {
	_, err := os.Lstat(path)
	return errors.Is(err, os.ErrNotExist)
}

func verifyGitMetadata(ctx context.Context, repo string) bool {
	metadata := filepath.Join(repo, ".git")
	info, err := os.Lstat(metadata)
	if err != nil || !info.IsDir() {
		return false
	}
	// Reject metadata that can redirect Git into another repository. Existing linked
	// worktree records contain ordinary files and are left alone.
	for _, path := range []string{"commondir", "gitdir", "config.worktree", "objects/info/alternates", "objects/info/http-alternates"} {
		if !missing(filepath.Join(metadata, path)) {
			return false
		}
	}
	err = filepath.WalkDir(metadata, func(_ string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if !entry.IsDir() && !entry.Type().IsRegular() {
			return errors.New("non-regular Git metadata")
		}
		return nil
	})
	if err != nil {
		return false
	}
	config := filepath.Join(metadata, "config")
	info, err = os.Lstat(config)
	if err != nil || !info.Mode().IsRegular() || info.Size() > 1024*1024 {
		return false
	}
	keys, err := gitCommand(ctx, repo, "config", "--file", config, "--no-includes", "--null", "--name-only", "--list").Output()
	if err != nil {
		return false
	}
	for key := range strings.SplitSeq(string(keys), "\x00") {
		if strings.HasPrefix(key, "include.") || strings.HasPrefix(key, "includeif.") ||
			strings.HasPrefix(key, "filter.") || strings.HasSuffix(key, ".promisor") ||
			key == "core.worktree" || key == "extensions.worktreeconfig" || key == "extensions.partialclone" {
			return false
		}
	}
	return true
}

var commitPattern = regexp.MustCompile(`^([a-f0-9]{40}|[a-f0-9]{64})$`)

func runCheckpointGit(ctx context.Context, root string, order gitAssignment) gitResult {
	return runGitAssignment(ctx, root, order, "", nil, false)
}

func runGitAssignment(ctx context.Context, root string, order gitAssignment, journal string, lock *os.File, recheck bool) gitResult {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	failed := func(detail string) gitResult {
		if order.ReleaseTag != "" {
			return gitFailure("blocked", detail, &order.Base)
		}
		if order.Acceptance != nil {
			return acceptanceFailure(order, detail)
		}
		if order.Previous != "" {
			return gitFailure("unclear", detail, &order.Base)
		}
		return gitFailure("failed", detail, nil)
	}

	if !order.valid() || os.Geteuid() == 0 || !filepath.IsAbs(order.Workspace) || order.Workspace == root || !within(root, order.Workspace) ||
		filepath.Dir(order.Repository) != order.Workspace {
		return failed("Workspace and repository must be assigned below the agent workspace root.")
	}
	for _, path := range []string{order.Workspace, order.Repository} {
		canonical, err := filepath.EvalSymlinks(path)
		if err != nil || canonical != path {
			return failed("Workspace and repository must be existing canonical directories.")
		}
	}
	for dir := order.Workspace; within(root, dir); dir = filepath.Dir(dir) {
		if !missing(filepath.Join(dir, ".git")) {
			return failed("The workspace must be a container outside existing Git worktrees.")
		}
	}
	repo := order.Repository
	if !verifyGitMetadata(ctx, repo) {
		return failed("Use a standalone local Git checkout with supported repository metadata.")
	}
	git := func(args ...string) *exec.Cmd {
		return gitCommand(ctx, repo, append([]string{"--git-dir=" + filepath.Join(repo, ".git")}, args...)...)
	}
	if bare, err := git("rev-parse", "--is-bare-repository").Output(); err != nil || string(bare) != "false\n" {
		return failed("The assigned repository is not a local Git checkout.")
	}
	mainRef := "refs/heads/" + order.Main
	if order.Main == "" || strings.HasPrefix(order.Main, "-") || strings.HasPrefix(order.Main, "refs/") ||
		strings.HasPrefix(order.Main, "roadmapper/") || git("check-ref-format", mainRef).Run() != nil {
		return failed("Invalid local main branch name.")
	}
	ref := func(name string) (string, error) {
		output, err := git("show-ref", "--hash", "--verify", "--", name).Output()
		return strings.TrimSuffix(string(output), "\n"), err
	}

	if !exitIs(git("symbolic-ref", "--quiet", mainRef).Run(), 1) {
		return failed("The main branch must be a direct local branch ref.")
	}
	base, err := ref(mainRef)
	if err != nil || !commitPattern.MatchString(base) {
		return failed("The configured local main branch does not resolve to a commit.")
	}
	if object, err := git("cat-file", "-t", base).Output(); err != nil || string(object) != "commit\n" {
		return failed("The configured main branch does not point directly to a commit.")
	}

	if order.ReleaseTag != "" {
		return runProductRelease(git, order, journal, base, lock)
	}
	if order.Acceptance != nil {
		return runAcceptance(ctx, git, order, journal, base, lock, recheck)
	}
	if order.Previous != "" {
		return restartGitWorktree(ctx, git, order, journal, lock, base, recheck)
	}

	if order.Base != "" && base != order.Base {
		return failed("The configured main branch does not match the last accepted or published commit.")
	}

	branch := "roadmapper/" + order.Revision
	branchRef := "refs/heads/" + branch
	target := filepath.Join(order.Workspace, "roadmapper-"+order.Revision)
	unclear := func(detail string) gitResult { return gitFailure("unclear", detail, &base) }
	// show-ref --exists differentiates a missing ref (2) from lookup errors (1).
	if !missing(target) || !exitIs(git("show-ref", "--exists", branchRef).Run(), 2) {
		return unclear("The revision worktree path or branch is occupied or could not be verified.")
	}
	if before, err := ref(mainRef); err != nil || before != base {
		return unclear("The main branch changed during verification.")
	}
	if git("worktree", "add", "--no-track", "-b", branch, "--", target, base).Run() != nil {
		return unclear("Git worktree creation failed. The revision branch or worktree may already exist.")
	}
	worktree := func(args ...string) (string, error) {
		output, err := gitCommand(ctx, target, args...).Output()
		return strings.TrimSuffix(string(output), "\n"), err
	}
	actual, actualErr := ref(branchRef)
	main, mainErr := ref(mainRef)
	head, headErr := worktree("symbolic-ref", "--quiet", "HEAD")
	commit, commitErr := worktree("rev-parse", "--verify", "HEAD")
	common, commonErr := worktree("rev-parse", "--path-format=absolute", "--git-common-dir")
	if actualErr != nil || mainErr != nil || headErr != nil || commitErr != nil || commonErr != nil ||
		actual != base || main != base || head != branchRef || commit != base || common != filepath.Join(repo, ".git") {
		return unclear("The worktree, revision branch or main branch could not be verified after creation.")
	}
	return gitResult{Status: "succeeded", Base: &base}
}

func exitIs(err error, code int) bool {
	var exit *exec.ExitError
	return errors.As(err, &exit) && exit.ExitCode() == code
}

const gitSpoolPrefix = "git-"

func (a jobAgent) executeGit(ctx context.Context, order gitAssignment) {
	if order.Acceptance != nil {
		a.executeAcceptance(ctx, order)
		return
	}
	if order.Previous != "" || order.ReleaseTag != "" {
		a.executeJournaledGit(ctx, order)
		return
	}
	dir := filepath.Join(a.spool.path, gitSpoolPrefix+order.ID)
	if err := os.Mkdir(dir, 0o700); err != nil {
		if !errors.Is(err, os.ErrExist) {
			log.Print("Git operation could not be recorded")
		}
		return
	}
	if syncDirectory(a.spool.path) != nil || saveRecord(dir, "order.json", order) != nil {
		log.Print("Git operation could not be recorded")
		return
	}
	result := runCheckpointGit(ctx, a.spool.root.Name(), order)
	if saveRecord(dir, "result.json", result) != nil {
		log.Print("Git operation result could not be recorded")
		return
	}
	a.reportGit(ctx, dir, order, result)
}

type gitReport struct {
	Agent       string `json:"agent_id"`
	Operation   string `json:"operation_id"`
	Event       string `json:"event"`
	Attempt     int    `json:"attempt,omitempty"`
	ReceiptOnly bool   `json:"receipt_only,omitempty"`
	gitResult
	*acceptanceProof
}

func (a jobAgent) reportGit(ctx context.Context, dir string, order gitAssignment, result gitResult) {
	report := gitReport{Agent: a.id, Operation: order.ID, Event: "git_finished", Attempt: order.Attempt, gitResult: result}
	if order.Attempt != 0 {
		a.reportGitAttempt(ctx, dir, "ack.json", report)
	} else if a.report(ctx, report) && saveRecord(dir, "ack.json", true) != nil {
		log.Print("Git operation confirmation could not be recorded")
	}
}

func (a jobAgent) reportGitAttempt(ctx context.Context, dir, ack string, report gitReport) {
	// A DB failure must return to the pull loop for a fresh Git check. An
	// uncertain HTTP outcome can be queried without applying the saved result.
	body, err := json.Marshal(report)
	if err == nil && a.sendReport(ctx, body) == http.StatusNoContent {
		saveGitAck(dir, ack)
		return
	}
	a.checkGitReceipt(ctx, dir, ack, report)
}

func (a jobAgent) checkGitReceipt(ctx context.Context, dir, ack string, report gitReport) {
	report.ReceiptOnly = true
	body, err := json.Marshal(report)
	if err != nil {
		return
	}
	for ctx.Err() == nil {
		switch status := a.sendReport(ctx, body); {
		case status == http.StatusNoContent:
			saveGitAck(dir, ack)
			return
		case status >= 400 && status < 500:
			return
		}
		timer := time.NewTimer(jobInterval)
		select {
		case <-ctx.Done():
			timer.Stop()
		case <-timer.C:
		}
	}
}

func saveGitAck(dir, ack string) {
	if saveRecord(dir, ack, true) != nil {
		log.Print("Git operation confirmation could not be recorded")
	}
}

func (a jobAgent) recoverGitReceipts(ctx context.Context, workers *sync.WaitGroup, dir, id, operationEvent string, acceptance bool) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	workers.Go(func() {
		for _, entry := range entries {
			path, ack := dir, "ack.json"
			resultFile, event := "result.json", operationEvent
			name, found := strings.CutPrefix(entry.Name(), "attempt-")
			if acceptance {
				name, found = strings.CutPrefix(entry.Name(), "result-")
				if found {
					name, found = strings.CutSuffix(name, ".json")
				}
				ack, resultFile, event = "ack-"+name+".json", entry.Name(), "acceptance_finished"
			} else {
				path = filepath.Join(dir, entry.Name())
			}
			attempt, err := strconv.Atoi(name)
			if !found || err != nil || attempt <= 0 || !missing(filepath.Join(path, ack)) {
				continue
			}
			report := gitReport{Agent: a.id, Operation: id, Event: event, Attempt: attempt}
			if acceptance {
				var stored acceptanceResult
				if loadRecord(path, resultFile, &stored) != nil {
					continue
				}
				report.gitResult, report.acceptanceProof = stored.Result, stored.Proof
			} else if loadRecord(path, resultFile, &report.gitResult) != nil {
				continue
			}
			a.checkGitReceipt(ctx, path, ack, report)
		}
	})
}

func (a jobAgent) recoverGitReports(ctx context.Context, workers *sync.WaitGroup) error {
	entries, err := os.ReadDir(a.spool.path)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		for _, prefix := range []string{"git-accept-", "git-restart-", "git-release-"} {
			id, matched := strings.CutPrefix(entry.Name(), prefix)
			if matched && entry.IsDir() && uuidPattern.MatchString(id) {
				event := "git_finished"
				if prefix == "git-release-" {
					event = "release_finished"
				}
				a.recoverGitReceipts(ctx, workers, filepath.Join(a.spool.path, entry.Name()), id, event, prefix == "git-accept-")
			}
		}
		id, git := strings.CutPrefix(entry.Name(), gitSpoolPrefix)
		if !git || !entry.IsDir() || !uuidPattern.MatchString(id) {
			continue
		}
		dir := filepath.Join(a.spool.path, entry.Name())
		var ack bool
		if loadRecord(dir, "ack.json", &ack) == nil && ack {
			continue
		}
		var order gitAssignment
		var result gitResult
		if loadRecord(dir, "order.json", &order) != nil || !order.valid() || order.ID != id ||
			loadRecord(dir, "result.json", &result) != nil {
			log.Print("Git operation has no confirmed local result; retained without restarting")
			continue
		}
		workers.Go(func() { a.reportGit(ctx, dir, order, result) })
	}
	return nil
}
