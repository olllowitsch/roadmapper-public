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
	"reflect"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

type batchCommit struct {
	Revision string `json:"revision"`
	Commit   string `json:"commit"`
	Tree     string `json:"tree"`
}

type restoreInput struct {
	Head string `json:"head"`
	Tree string `json:"tree"`
}

type privateBatchOrder struct {
	Supersedes  string        `json:"supersedes,omitempty"`
	Restore     *restoreInput `json:"restore,omitempty"`
	Run         string        `json:"run"`
	MainBase    string        `json:"main_base"`
	Predecessor string        `json:"predecessor"`
	Prefix      []batchCommit `json:"prefix,omitempty"`
	Chain       []batchCommit `json:"chain,omitempty"`
}

func (batch *privateBatchOrder) ref(revision string) string {
	return "refs/heads/roadmapper/batch/" + batch.Run + "/" + revision
}

func (batch *privateBatchOrder) valid(order gitAssignment) bool {
	if batch.Supersedes != "" && (order.Acceptance == nil || len(batch.Chain) != 0 || !commitPattern.MatchString(batch.Supersedes)) {
		return false
	}
	if r := batch.Restore; r != nil && (batch.Supersedes == "" || order.Acceptance.Apply ||
		!commitPattern.MatchString(r.Head) || !commitPattern.MatchString(r.Tree)) {
		return false
	}
	if !uuidPattern.MatchString(batch.Run) || batch.Run != strings.ToLower(batch.Run) ||
		order.ReleaseTag != "" || order.Previous != "" || order.SetAside ||
		(batch.MainBase != "" && !commitPattern.MatchString(batch.MainBase)) ||
		(batch.Predecessor != "" && (!uuidPattern.MatchString(batch.Predecessor) ||
			batch.Predecessor != strings.ToLower(batch.Predecessor) || batch.Predecessor == order.Revision ||
			batch.MainBase == "" || !commitPattern.MatchString(order.Base))) {
		return false
	}
	entries := batch.Chain
	if len(entries) == 0 {
		entries = batch.Prefix
		if len(entries) == 0 {
			return batch.Predecessor == "" && (order.Acceptance == nil || batch.MainBase != "")
		}
		last := entries[len(entries)-1]
		if last.Revision != batch.Predecessor || last.Commit != order.Base {
			return false
		}
	} else if len(batch.Prefix) != 0 || order.Acceptance == nil || !order.Acceptance.Apply || batch.MainBase == "" {
		return false
	}
	seen := map[string]bool{}
	for _, entry := range entries {
		if !uuidPattern.MatchString(entry.Revision) || entry.Revision != strings.ToLower(entry.Revision) ||
			seen[entry.Revision] || !commitPattern.MatchString(entry.Commit) || !commitPattern.MatchString(entry.Tree) {
			return false
		}
		seen[entry.Revision] = true
	}
	if len(batch.Chain) == 0 {
		return !seen[order.Revision]
	}
	last := batch.Chain[len(batch.Chain)-1]
	return last.Revision == order.Revision && last.Commit == order.Acceptance.TargetCommit && last.Tree == order.Acceptance.TargetTree
}

type gitAssignment struct {
	ID               string             `json:"id"`
	Run              string             `json:"milestone_run_id,omitempty"`
	Revision         string             `json:"revision_id,omitempty"`
	Workspace        string             `json:"workspace_directory"`
	Repository       string             `json:"repository_path"`
	Main             string             `json:"main_branch"`
	Previous         string             `json:"old_revision_id,omitempty"`
	Base             string             `json:"expected_base,omitempty"`
	Helpers          []string           `json:"helper_directories,omitempty"`
	Batch            *privateBatchOrder `json:"batch,omitempty"`
	Acceptance       *acceptanceOrder   `json:"acceptance,omitempty"`
	SetAside         bool               `json:"set_aside,omitempty"`
	RecoveryOnly     bool               `json:"recovery_only,omitempty"`
	ReleaseTag       string             `json:"release_tag,omitempty"`
	ReleaseTimestamp string             `json:"release_timestamp,omitempty"`
	Attempt          int                `json:"attempt,omitempty"`
}

func (order gitAssignment) worktree() codeWorktree {
	return codeWorktree{Run: order.Run, Revision: order.Revision, Workspace: order.Workspace, Repository: order.Repository, Base: order.Base}
}

func (order gitAssignment) valid() bool {
	if order.Run != "" && (order.Batch != nil || order.ReleaseTag != "" || order.Previous != "" || order.SetAside) {
		return false
	}
	if (order.Batch != nil && !order.Batch.valid(order)) || !uuidPattern.MatchString(order.ID) || order.ID != strings.ToLower(order.ID) {
		return false
	}
	if order.RecoveryOnly && (order.ReleaseTag != "" || order.Acceptance != nil || order.Previous != "" || order.SetAside) {
		return false
	}
	if order.ReleaseTag != "" {
		return releaseTagPattern.MatchString(order.ReleaseTag) && releaseTimestampPattern.MatchString(order.ReleaseTimestamp) &&
			order.Revision == "" && order.Previous == "" && order.Acceptance == nil && !order.SetAside &&
			commitPattern.MatchString(order.Base) && order.Attempt > 0
	}
	return order.ReleaseTimestamp == "" && order.worktree().validOwner() &&
		(!order.SetAside || (order.Acceptance == nil && order.Previous == order.Revision)) &&
		((order.Acceptance != nil && order.Previous == "" && commitPattern.MatchString(order.Base) && order.Attempt > 0 && order.Acceptance.valid()) ||
			(order.Acceptance == nil && order.Previous == "" && ((order.Attempt == 0 || order.Attempt >= 2 && order.Batch == nil) &&
				(order.Base == "" || commitPattern.MatchString(order.Base)) ||
				order.Attempt >= 2 && order.Batch != nil && commitPattern.MatchString(order.Batch.MainBase) && commitPattern.MatchString(order.Base))) ||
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
	detail = reportDetail(detail)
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
		if order.RecoveryOnly {
			return gitFailure("unclear", detail, nil)
		}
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
	if order.Batch != nil && len(order.Batch.Chain) != 0 {
		return integrateBatch(ctx, git, order, journal, base, lock, recheck)
	}
	if order.Batch != nil && order.Batch.MainBase != "" && base != order.Batch.MainBase {
		return failed("The configured main branch moved from the private batch base.")
	}
	if order.Acceptance != nil {
		return runAcceptance(ctx, git, order, journal, base, lock, recheck)
	}
	if order.Previous != "" {
		return restartGitWorktree(ctx, git, order, journal, lock, base, recheck)
	}

	mainBase := base
	basisRef := mainRef
	if order.Batch != nil && order.Batch.Predecessor != "" {
		if brokenBatchRef(git, order.Batch, order.Batch.Prefix) != "" {
			return failed("The private checkpoint prefix no longer matches the approved chain.")
		}
		basisRef = order.Batch.ref(order.Batch.Predecessor)
		var direct bool
		base, direct = directRevisionRef(git, basisRef)
		if !direct || base != order.Base {
			return failed("The private predecessor ref no longer matches the approved commit.")
		}
	}
	if order.Base != "" && base != order.Base {
		return failed("The configured main branch does not match the last accepted or published commit.")
	}

	proof := order.worktree()
	proof.Base = base
	branchRef := proof.branch()
	branch := strings.TrimPrefix(branchRef, "refs/heads/")
	target := proof.path()
	unclear := func(detail string) gitResult { return gitFailure("unclear", detail, &base) }
	// Prove absence of all three artifacts. Git may leave an administrative
	// registration even if the checkout directory and branch are both absent.
	registration := func() (bool, bool) {
		entries, err := listWorktrees(git)
		if err != nil {
			return false, false
		}
		admins, err := os.ReadDir(filepath.Join(repo, ".git", "worktrees"))
		// Git can omit an incomplete administrative entry from its listing.
		if (err != nil && !errors.Is(err, os.ErrNotExist)) || len(entries) != len(admins)+1 {
			return false, false
		}
		return revisionRegistration(entries, target, branchRef)
	}
	refAbsent := func(name string) bool {
		loose := filepath.Join(repo, ".git", name)
		return missing(loose) && missing(loose+".lock") && exitIs(git("show-ref", "--exists", name).Run(), 2)
	}
	basisUnchanged := func() bool {
		main, directMain := directRevisionRef(git, mainRef)
		basis, directBasis := directRevisionRef(git, basisRef)
		return directMain && directBasis && main == mainBase && basis == base &&
			(order.Batch == nil || (refAbsent(order.Batch.ref(order.Revision)) &&
				brokenBatchRef(git, order.Batch, order.Batch.Prefix) == ""))
	}
	clean := func() bool {
		present, valid := registration()
		return valid && !present && missing(target) && refAbsent(branchRef) &&
			basisUnchanged()
	}
	cleanFailed := func(detail string) gitResult {
		if !clean() {
			return unclear("Git worktree creation failed. The revision branch, worktree registration or basis could not be verified.")
		}
		if order.Batch != nil && order.Batch.MainBase == "" {
			// Retain the verified initial Main observation for an explicit bound retry.
			return unclear(detail)
		}
		return gitFailure("failed", detail, nil)
	}
	if !recheck {
		if !clean() {
			return unclear("The revision worktree path, branch, registration or Git basis is occupied or could not be verified.")
		}
		if order.RecoveryOnly {
			if order.Attempt > 0 {
				return cleanFailed("The Git preparation attempt ended before a result was recorded. No revision artifacts were found.")
			}
			return gitFailure("failed", "The development run stopped before Git worktree preparation.", nil)
		}
		preflightDir, preflightErr := os.MkdirTemp(order.Workspace, ".git-preflight-*")
		if preflightErr != nil {
			return cleanFailed("Workspace directory is not writable. Check agent filesystem permissions (e.g. ReadWritePaths in service configuration).")
		}
		if os.Remove(preflightDir) != nil {
			return unclear("Could not remove the Git preparation preflight directory.")
		}
		if git("worktree", "add", "--no-track", "-b", branch, "--", target, base).Run() != nil {
			return cleanFailed("Git worktree creation failed without partial state. Check filesystem permissions and disk space.")
		}
	}

	worktree := func(args ...string) (string, error) {
		output, err := gitCommand(ctx, target, args...).Output()
		return strings.TrimSuffix(string(output), "\n"), err
	}
	actual, direct := directRevisionRef(git, branchRef)
	present, valid := registration()
	if !direct || actual != base || !present || !valid || !linkedWorktree(ctx, proof, target) {
		return unclear("The revision branch and worktree registration could not be verified.")
	}
	head, headErr := worktree("symbolic-ref", "--quiet", "HEAD")
	commit, commitErr := worktree("rev-parse", "--verify", "HEAD")
	status, statusErr := worktree("status", "--porcelain", "--untracked-files=all", "--ignored")
	if headErr != nil || commitErr != nil || statusErr != nil || status != "" ||
		head != branchRef || commit != base || !basisUnchanged() {
		return unclear("The worktree, revision branch or main branch could not be verified after creation.")
	}
	return gitResult{Status: "succeeded", Base: &base}
}

func exitIs(err error, code int) bool {
	var exit *exec.ExitError
	return errors.As(err, &exit) && exit.ExitCode() == code
}

const gitSpoolPrefix = "git-"
const prepareJournalPrefix = "git-prepare-"

func (a jobAgent) executeGit(ctx context.Context, order gitAssignment) {
	if order.Acceptance != nil {
		a.executeAcceptance(ctx, order)
		return
	}
	if order.Previous != "" || order.ReleaseTag != "" {
		a.executeJournaledGit(ctx, order)
		return
	}
	if order.Attempt > 0 {
		a.executeInitialGitRetry(ctx, order)
		return
	}
	dir := filepath.Join(a.spool.path, gitSpoolPrefix+order.ID)
	if err := os.Mkdir(dir, 0o700); err != nil {
		if errors.Is(err, os.ErrExist) {
			// The spool lock and the Git execution slot exclude another local
			// execution. A previous execution may have changed Git before exiting.
			info, statErr := os.Lstat(dir)
			if statErr != nil || !info.IsDir() {
				log.Print("Git operation directory could not be verified")
				return
			}
			var stored gitAssignment
			var result gitResult
			storedErr := loadRecord(dir, "order.json", &stored)
			// A recovery-only delivery refers to the same original operation.
			stored.RecoveryOnly = order.RecoveryOnly
			if storedErr != nil || !reflect.DeepEqual(stored, order) ||
				loadRecord(dir, "result.json", &result) != nil {
				result = gitFailure("unclear", "Git preparation was interrupted without a confirmed local result. Check the revision branch and worktree before proceeding.", nil)
			}
			a.reportGit(ctx, dir, order, result)
		} else {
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

// The spool and Git execution slot serialize local dispatch. Each authorized
// attempt gets its own immutable order and result; legacy receipts stay intact.
func (a jobAgent) executeInitialGitRetry(ctx context.Context, order gitAssignment) {
	journal := filepath.Join(a.spool.path, prepareJournalPrefix+order.ID)
	if err := os.Mkdir(journal, 0o700); err != nil && !errors.Is(err, os.ErrExist) {
		return
	}
	if info, err := os.Lstat(journal); err != nil || !info.IsDir() || syncDirectory(a.spool.path) != nil {
		return
	}
	dir := filepath.Join(journal, "attempt-"+strconv.Itoa(order.Attempt))
	root := a.spool.root.Name()
	var result gitResult
	switch err := os.Mkdir(dir, 0o700); {
	case errors.Is(err, os.ErrExist):
		matches := initialGitOrderMatches(dir, order, order.Attempt)
		if !matches && onlySpoolRecords(dir) {
			// An empty publication never reached Git. Record its order and
			// inspect without mutation, so an operator can authorize the next attempt.
			matches = saveRecord(dir, "order.json", order) == nil
		}
		if !matches {
			a.reportGit(ctx, dir, order, gitFailure("unclear", "The Git preparation journal does not match the authorized attempt.", nil))
			return
		}
		if !missing(filepath.Join(dir, "result.json")) {
			if loadRecord(dir, "result.json", &result) != nil {
				result = gitFailure("unclear", "The Git preparation receipt is unreadable.", nil)
			} else if result.Status == "succeeded" {
				if result.Base == nil || !commitPattern.MatchString(*result.Base) ||
					order.Base != "" && *result.Base != order.Base || result.Detail != nil {
					result = gitFailure("unclear", "The Git preparation receipt does not match the authorized base.", nil)
				} else {
					order.Base = *result.Base
					result = runGitAssignment(ctx, root, order, "", nil, true)
				}
			}
			a.reportGit(ctx, dir, order, result)
			return
		}
		check := order
		check.RecoveryOnly = true
		result = runGitAssignment(ctx, root, check, "", nil, false)
	case err != nil:
		return
	default:
		if syncDirectory(journal) != nil || saveRecord(dir, "order.json", order) != nil {
			return
		}
		reconcile, safe := a.previousInitialGitResult(journal, order)
		if !safe {
			result = gitFailure("unclear", "An earlier Git preparation journal does not match the authorized assignment.", nil)
		} else {
			result = runGitAssignment(ctx, root, order, "", nil, reconcile)
		}
	}
	if saveRecord(dir, "result.json", result) != nil {
		log.Print("Git preparation retry result could not be recorded")
		return
	}
	a.reportGit(ctx, dir, order, result)
}

func initialGitOrderMatches(dir string, order gitAssignment, attempt int) bool {
	var stored gitAssignment
	info, err := os.Lstat(dir)
	if err != nil || !info.IsDir() || loadRecord(dir, "order.json", &stored) != nil || !stored.valid() ||
		stored.Attempt != attempt {
		return false
	}
	expected := order
	expected.Attempt = attempt
	expected.RecoveryOnly = stored.RecoveryOnly
	if (stored.Batch == nil) != (expected.Batch == nil) {
		return false
	}
	if attempt < order.Attempt && stored.Base == "" {
		expected.Base = ""
	}
	if attempt == 0 {
		if stored.Batch != nil && stored.Batch.MainBase == "" {
			batch := *expected.Batch
			batch.MainBase = ""
			expected.Batch = &batch
		}
	}
	return reflect.DeepEqual(stored, expected)
}

func (a jobAgent) previousInitialGitResult(journal string, order gitAssignment) (reconcile, safe bool) {
	entries, err := os.ReadDir(journal)
	if err != nil {
		return false, false
	}
	legacy := filepath.Join(a.spool.path, gitSpoolPrefix+order.ID)
	check := func(dir string, attempt int) bool {
		if onlySpoolRecords(dir) {
			return true
		}
		if !initialGitOrderMatches(dir, order, attempt) {
			return false
		}
		var result gitResult
		if missing(filepath.Join(dir, "result.json")) {
			return true
		}
		if loadRecord(dir, "result.json", &result) != nil {
			return false
		}
		switch result.Status {
		case "succeeded":
			if result.Base == nil || *result.Base != order.Base || result.Detail != nil {
				return false
			}
			reconcile = true
		case "failed", "unclear":
		default:
			return false
		}
		return true
	}
	if !missing(legacy) && !check(legacy, 0) {
		return false, false
	}
	for _, entry := range entries {
		name, found := strings.CutPrefix(entry.Name(), "attempt-")
		attempt, err := strconv.Atoi(name)
		if !found || err != nil || attempt < 2 || attempt > order.Attempt {
			return false, false
		}
		if attempt < order.Attempt && !check(filepath.Join(journal, entry.Name()), attempt) {
			return false, false
		}
	}
	return reconcile, true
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

func (a jobAgent) reportGitAttempt(ctx context.Context, dir, ack string, report gitReport) int {
	// A DB failure must return to the pull loop for a fresh Git check. An
	// uncertain HTTP outcome can be queried without applying the saved result.
	body, err := json.Marshal(report)
	if err != nil {
		return 0
	}
	status := a.sendReport(ctx, body)
	if status == http.StatusNoContent {
		saveGitAck(dir, ack)
	} else if status != http.StatusBadRequest || report.Event != "acceptance_finished" {
		a.checkGitReceipt(ctx, dir, ack, report)
	}
	return status
}

func (a jobAgent) checkGitReceipt(ctx context.Context, dir, ack string, report gitReport) {
	report.ReceiptOnly = true
	if report.Detail != nil {
		detail := reportDetail(*report.Detail)
		report.Detail = &detail
	}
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
		for _, prefix := range []string{"git-accept-", "git-restart-", "git-release-", prepareJournalPrefix} {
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
