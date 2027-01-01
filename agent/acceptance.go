package main

import (
	"bufio"
	"context"
	"crypto/sha256"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"syscall"
)

const exportedRoadmap = "docs/roadmapper-acceptance.md"

type acceptanceOrder struct {
	Apply         bool   `json:"apply"`
	Documentation string `json:"documentation"`
	Head          string `json:"head"`
	Tree          string `json:"tree"`
	TargetTree    string `json:"target_tree"`
	TargetCommit  string `json:"target_commit"`
	AuthorizedAt  int64  `json:"authorized_at"`
}

func (order acceptanceOrder) valid() bool {
	if len(order.Documentation) == 0 || len(order.Documentation) > 512*1024 {
		return false
	}
	if !order.Apply {
		return order.Head == "" && order.Tree == "" && order.TargetTree == "" && order.TargetCommit == "" && order.AuthorizedAt == 0
	}
	return commitPattern.MatchString(order.Head) && commitPattern.MatchString(order.Tree) &&
		commitPattern.MatchString(order.TargetTree) && (order.TargetCommit == "" || commitPattern.MatchString(order.TargetCommit)) &&
		order.AuthorizedAt > 0
}

type acceptanceProof struct {
	Head        *string         `json:"candidate_head"`
	Tree        *string         `json:"candidate_tree"`
	TargetTree  *string         `json:"target_tree"`
	Commit      *string         `json:"target_commit"`
	Uncommitted *batchNonCommit `json:"batch_uncommitted,omitempty"`
}

type acceptancePlan struct {
	Run        string `json:"milestone_run_id,omitempty"`
	Repository fileIdentity
	Worktree   fileIdentity
	Admin      fileIdentity
	Head       string
	Tree       string
	TargetTree string
	Commit     string
}

type acceptanceResult struct {
	Run    string           `json:"milestone_run_id,omitempty"`
	Result gitResult        `json:"result"`
	Proof  *acceptanceProof `json:"proof"`
}

func (a jobAgent) executeAcceptance(ctx context.Context, order gitAssignment) {
	journal := filepath.Join(a.spool.path, "git-accept-"+order.ID)
	if err := os.Mkdir(journal, 0o700); (err != nil && !os.IsExist(err)) || syncDirectory(a.spool.path) != nil {
		return
	}
	lock, err := os.OpenFile(filepath.Join(journal, "mutation.lock"), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return
	}
	defer lock.Close()
	if syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB) != nil {
		return
	}
	record := "result-" + strconv.Itoa(order.Attempt) + ".json"
	if !missing(filepath.Join(journal, "rejected-"+record)) {
		return
	}
	var stored acceptanceResult
	if missing(filepath.Join(journal, record)) {
		stored.Run = order.Run
		stored.Result = runGitAssignment(ctx, a.spool.root.Name(), order, journal, lock, false)
		stored.Proof = stored.Result.Acceptance
	} else if loadRecord(journal, record, &stored) != nil || stored.Run != order.Run ||
		(stored.Result.Status == "completed" && (!order.Acceptance.Apply || stored.Proof == nil || stored.Proof.Commit == nil || !commitPattern.MatchString(*stored.Proof.Commit))) {
		log.Print("Invalid acceptance result journal; reporting safe failure")
		stored.Run = order.Run
		stored.Result = acceptanceFailure(order, "Invalid acceptance result journal. Verify Git state before retrying.")
		stored.Proof = stored.Result.Acceptance
	} else if stored.Result.Status == "blocked" && stored.Proof != nil && stored.Proof.Uncommitted != nil {
		// Replaying a failed attempt must never advance main. Drop the recovery
		// permission unless the same pre-transaction failure is still observable.
		checked := runGitAssignment(ctx, a.spool.root.Name(), order, journal, lock, true)
		if checked.Acceptance == nil || checked.Acceptance.Uncommitted == nil ||
			*checked.Acceptance.Uncommitted != *stored.Proof.Uncommitted {
			stored.Proof.Uncommitted = nil
		}
	} else if stored.Result.Status == "completed" {
		order.Acceptance.TargetCommit = *stored.Proof.Commit
		stored.Result = runGitAssignment(ctx, a.spool.root.Name(), order, journal, lock, true)
		stored.Proof = stored.Result.Acceptance
		// A recorded success always takes precedence over an absent intent
		// record. A failed recheck cannot prove this attempt never committed.
		stored.Proof.Uncommitted = nil
	}
	// Normalize results persisted by older agents before replay, too.
	if stored.Result.Detail != nil {
		detail := reportDetail(*stored.Result.Detail)
		stored.Result.Detail = &detail
	}
	if saveRecord(journal, record, stored) != nil {
		log.Print("Acceptance result could not be recorded; the Git operation will be checked again")
		return
	}
	report := gitReport{Agent: a.id, Operation: order.ID, Event: "acceptance_finished", Attempt: order.Attempt,
		gitResult: stored.Result, acceptanceProof: stored.Proof}
	ack := "ack-" + strconv.Itoa(order.Attempt) + ".json"
	if a.reportGitAttempt(ctx, journal, ack, report) != http.StatusBadRequest {
		return
	}
	// A definite protocol rejection is not an uncertain delivery. Rebuild a
	// failure solely from the current assignment, never retry a malformed success.
	log.Printf("Acceptance %s attempt %d rejected (HTTP 400); reporting safe failure", order.ID, order.Attempt)
	failure := acceptanceFailure(order, "Agent result rejected (HTTP 400). Check agent compatibility and the Git state before retrying.")
	stored = acceptanceResult{Run: order.Run, Result: failure, Proof: failure.Acceptance}
	if saveRecord(journal, record, stored) != nil {
		log.Print("Could not save acceptance rejection")
		return
	}
	report.gitResult, report.acceptanceProof = stored.Result, stored.Proof
	if a.reportGitAttempt(ctx, journal, ack, report) == http.StatusBadRequest {
		log.Printf("Acceptance %s attempt %d fallback rejected; delivery stopped. Check server compatibility and agent journal.", order.ID, order.Attempt)
		if saveRecord(journal, "rejected-"+record, true) != nil {
			log.Print("Could not record permanent acceptance rejection")
		}
	}
}

// The API accepts 1..250 printable ASCII bytes. Bound the escaped form,
// retaining the path tail and a fingerprint even for non-UTF8 Git names.
func reportDetail(detail string) string {
	if detail == "" {
		return "No diagnostic available."
	}
	if strings.IndexFunc(detail, func(r rune) bool { return r < 32 || r > 126 }) >= 0 {
		detail = strconv.QuoteToASCII(detail)
	}
	return shortenDetail(detail, 250)
}

func shortenDetail(text string, limit int) string {
	if len(text) <= limit {
		return text
	}
	digest := sha256.Sum256([]byte(text))
	marker := fmt.Sprintf("...[sha256:%x]...", digest[:8])
	n := (limit - len(marker)) / 2
	return text[:n] + marker + text[len(text)-n:]
}

func acceptanceFailure(order gitAssignment, detail string) gitResult {
	detail = reportDetail(detail)
	status := "inspect_failed"
	proof := &acceptanceProof{}
	if order.Acceptance.Apply {
		status = "blocked"
		proof.Head = &order.Acceptance.Head
		proof.Tree = &order.Acceptance.Tree
		proof.TargetTree = &order.Acceptance.TargetTree
		if order.Acceptance.TargetCommit != "" {
			proof.Commit = &order.Acceptance.TargetCommit
		}
	}
	return gitResult{Status: status, Base: &order.Base, Detail: &detail, Acceptance: proof}
}

var (
	protectedCandidateArtifact = regexp.MustCompile(`(?i)(^|/)(\.env([.]|$)|\.ssh(/|$)|\.aws(/|$)|\.codex(/|$)|secrets?([./_-]|$)|id_(rsa|ed25519)([.]|$)|job[-_]?logs?(/|$)|spool(/|$))|\.(pem|key|p12|pfx|log|dump)$`)
	credentialDirectory        = regexp.MustCompile(`(?i)(^|/)credentials?([._-][^/]*)?/`)
	credentialFilename         = regexp.MustCompile(`(?i)^credentials?([._-]|$)`)
)

// This path and file type check does not inspect file contents for secrets.
func protectedCandidatePath(name string, regularFile func() bool) bool {
	if protectedCandidateArtifact.MatchString(name) || credentialDirectory.MatchString(name) {
		return true
	}
	if !credentialFilename.MatchString(filepath.Base(name)) {
		return false
	}
	switch strings.ToLower(filepath.Ext(name)) {
	case ".md", ".js", ".cjs", ".mjs", ".jsx", ".ts", ".cts", ".mts", ".tsx":
		return !regularFile()
	default:
		return true
	}
}

func protectedCandidateDetail(name string) string {
	return "Candidate path " + shortenDetail(strconv.QuoteToASCII(name), 140) + " matches a credential, job log or transfer artifact. Keep it outside the tracked candidate."
}

func gitValue(git repositoryGit, args ...string) string {
	out, err := git(args...).Output()
	if err != nil {
		return ""
	}
	return strings.TrimSuffix(string(out), "\n")
}

func supportedIndex(git repositoryGit) bool {
	_, ok := supportedIndexEntries(git)
	return ok
}

func supportedIndexEntries(git repositoryGit) (string, bool) {
	flags, err := git("ls-files", "-v", "-z").Output()
	if err != nil {
		return "", false
	}
	for entry := range strings.SplitSeq(string(flags), "\x00") {
		if entry != "" && !strings.HasPrefix(entry, "H ") {
			return "", false
		}
	}
	entries, err := git("ls-files", "--stage", "-z").Output()
	if err != nil {
		return "", false
	}
	for entry := range strings.SplitSeq(string(entries), "\x00") {
		if entry == "" {
			continue
		}
		meta, _, found := strings.Cut(entry, "\t")
		if !found || !strings.HasSuffix(meta, " 0") || strings.HasPrefix(meta, "160000 ") {
			return "", false
		}
	}
	return string(entries), true
}

// Stage the tested working files in a private copy of the revision index.
// The operator's staging area and the candidate branch are never modified.
func candidateTrees(ctx context.Context, git repositoryGit, path, admin, journal string, order gitAssignment) (string, string, string, string) {
	return candidateTreesWithObjects(ctx, git, path, admin, journal, order, nil)
}

func candidateTreesWithObjects(ctx context.Context, git repositoryGit, path, admin, journal string, order gitAssignment, objects []string) (string, string, string, string) {
	worktree := func(args ...string) *exec.Cmd {
		cmd := gitCommand(ctx, path, append([]string{"--git-dir=" + admin, "--work-tree=" + path}, args...)...)
		cmd.Env = append(cmd.Env, objects...)
		return cmd
	}
	original, supported := supportedIndexEntries(worktree)
	if !supported || !missing(filepath.Join(admin, "index.lock")) || !safeRemoval(path) {
		return "", "", "", "The candidate has unsupported index entries, nested Git metadata or an active index lock."
	}
	head := gitValue(worktree, "rev-parse", "--verify", "HEAD")
	paths, err := worktree("ls-files", "-z", "--cached", "--others", "--exclude-standard").Output()
	if err != nil || !commitPattern.MatchString(head) {
		return "", "", "", "The candidate files and branch tip could not be enumerated."
	}
	var working *reviewWorkingSet
	if objects != nil {
		working = reviewWorkingFiles(path, paths, original)
		if working == nil {
			return "", "", "", "Unsafe review candidate file."
		}
	} else {
		for name := range strings.SplitSeq(string(paths), "\x00") {
			if name == "" {
				continue
			}
			if protectedCandidatePath(name, func() bool {
				info, err := os.Lstat(filepath.Join(path, name))
				// A deleted source file has no working contents to stage.
				return os.IsNotExist(err) || (err == nil && info.Mode().IsRegular())
			}) {
				return "", "", "", protectedCandidateDetail(name)
			}
		}
	}
	scratch, err := os.MkdirTemp(journal, "index-")
	if err != nil {
		return "", "", "", "The private candidate index could not be created."
	}
	defer os.RemoveAll(scratch)
	file := filepath.Join(scratch, "index")
	fresh := order.Batch != nil || objects != nil
	if source := filepath.Join(admin, "index"); !fresh && !missing(source) {
		index, err := os.ReadFile(source)
		if err != nil || os.WriteFile(file, index, 0o600) != nil {
			return "", "", "", "The revision index could not be copied."
		}
	}
	private := func(args ...string) *exec.Cmd {
		cmd := worktree(args...)
		cmd.Env = append(cmd.Env, "GIT_INDEX_FILE="+file)
		return cmd
	}
	const stageFailure = "The complete working candidate could not be staged in the private index."
	// A correction can edit a just-restored file without changing its size
	// within the same filesystem tick. Seed only paths, modes and objects in
	// the scratch index so Git re-reads the bytes instead of cached stat data.
	if fresh {
		seed := private("update-index", "-z", "--index-info")
		seed.Stdin = strings.NewReader(original)
		if seed.Run() != nil {
			return "", "", "", stageFailure
		}
	}
	if objects != nil {
		if copied, ok := supportedIndexEntries(private); !ok || copied != original {
			return "", "", "", "The candidate index changed while it was being copied."
		}
	}
	if private("add", "--all", "--", ".").Run() != nil {
		return "", "", "", stageFailure
	}
	entries, ok := supportedIndexEntries(private)
	if !ok {
		return "", "", "", stageFailure
	}
	if objects != nil {
		current, ok := supportedIndexEntries(worktree)
		again, err := worktree("ls-files", "-z", "--cached", "--others", "--exclude-standard").Output()
		if !ok || current != original || err != nil || !slices.Equal(paths, again) ||
			!missing(filepath.Join(admin, "index.lock")) || !safeRemoval(path) ||
			!working.matches(reviewWorkingFiles(path, again, current)) {
			return "", "", "", "The candidate changed during private staging."
		}
	}
	// Check the actual staged paths and modes as well, in case the worktree
	// changed between enumeration and staging.
	for entry := range strings.SplitSeq(entries, "\x00") {
		if entry == "" {
			continue
		}
		meta, name, _ := strings.Cut(entry, "\t")
		mode, _, _ := strings.Cut(meta, " ")
		if objects != nil {
			file, found := working.files[name]
			if !found || file.mode != mode {
				return "", "", "", stageFailure
			}
			delete(working.files, name)
		}
		if protectedCandidatePath(name, func() bool { return mode == "100644" || mode == "100755" }) {
			return "", "", "", protectedCandidateDetail(name)
		}
	}
	if working != nil && len(working.files) != 0 {
		return "", "", "", stageFailure
	}
	tree := gitValue(private, "write-tree")
	if !commitPattern.MatchString(tree) || gitValue(worktree, "rev-parse", "--verify", "HEAD") != head {
		return "", "", "", "The candidate changed while it was being recorded."
	}
	if order.Acceptance == nil { // REVIEW observes the working candidate before the export exists.
		return head, tree, "", ""
	}
	// Recurse into docs so the pathspec filters file entries within the changed tree.
	if git("diff-tree", "-r", "--quiet", order.Base, tree, "--", exportedRoadmap).Run() != nil {
		return "", "", "", "The candidate changes docs/roadmapper-acceptance.md, which is reserved for the acceptance export."
	}
	blob := git("hash-object", "-w", "--stdin")
	blob.Stdin = strings.NewReader(order.Acceptance.Documentation)
	data, err := blob.Output()
	object := strings.TrimSpace(string(data))
	if err != nil || !commitPattern.MatchString(object) ||
		private("update-index", "--add", "--cacheinfo", "100644,"+object+","+exportedRoadmap).Run() != nil {
		return "", "", "", "The acceptance Markdown could not be added to the candidate tree."
	}
	target := gitValue(private, "write-tree")
	if !commitPattern.MatchString(target) {
		return "", "", "", "The target Git tree could not be recorded."
	}
	pathsChanged, err := changedPaths(git, "diff-tree", "--no-renames", "--name-only", "-r", "-z", tree, target)
	if err != nil || len(pathsChanged) != 1 || (pathsChanged[0] != "" && pathsChanged[0] != exportedRoadmap) {
		return "", "", "", "The Markdown export conflicts with existing candidate paths."
	}
	return head, tree, target, ""
}

func runAcceptance(ctx context.Context, git repositoryGit, order gitAssignment, journal, mainTip string, lock *os.File, recheck bool) gitResult {
	return consolidate(ctx, git, order, journal, mainTip, lock, recheck, os.Rename)
}

func consolidate(ctx context.Context, git repositoryGit, order gitAssignment, journal, mainTip string, lock *os.File, recheck bool, move func(string, string) error) gitResult {
	request := order.Acceptance
	fail := func(detail string) gitResult { return acceptanceFailure(order, detail) }
	if journal == "" || lock == nil {
		return fail("The persistent acceptance journal is unavailable.")
	}
	proof := order.worktree()
	path := proof.path()
	adminRoot := filepath.Join(order.Repository, ".git")
	admin := filepath.Join(adminRoot, "worktrees", filepath.Base(path))
	branch := proof.branch()
	mainRef := "refs/heads/" + order.Main
	destination := mainRef
	current := mainTip
	if order.Batch != nil {
		destination = order.Batch.ref(order.Revision)
		var direct bool
		current, direct = directRevisionRef(git, destination)
		if !direct || !batchBasisMatches(git, order, mainTip) {
			return fail("The private branch or bound predecessor changed.")
		}
	}
	unapplied := current == order.Base
	if order.Batch != nil {
		unapplied = current == order.Batch.Supersedes
	}
	if order.Repository == path || containsMount(path) || containsMount(adminRoot) {
		return fail("The revision worktree is not distinct or a mount overlaps Git metadata.")
	}
	for _, directory := range order.Helpers {
		resolved, err := filepath.EvalSymlinks(directory)
		if err != nil || within(resolved, path) || within(path, resolved) ||
			within(resolved, order.Repository) || within(order.Repository, resolved) {
			return fail("A reserved Codex HELPER may be using the revision or main checkout.")
		}
	}
	entries, err := listWorktrees(git)
	registered, valid := revisionRegistration(entries, path, branch)
	tip, direct := directRevisionRef(git, branch)
	repository, found := identity(adminRoot)
	if err != nil || !valid || !direct || !found {
		return fail("A worktree registration or branch conflicts with the assigned Git resources.")
	}

	if order.Batch != nil && order.Batch.Restore != nil {
		r := order.Batch.Restore
		if !unapplied || gitValue(git, "rev-list", "--parents", "-n", "1", current) != current+" "+order.Base ||
			git("merge-base", "--is-ancestor", order.Base, r.Head).Run() != nil {
			return fail("The sealed correction basis changed.")
		}
		// Never reset an existing checkout. A replay can only inspect it.
		if !registered && tip == "" && missing(path) && missing(admin) && !recheck {
			if git("worktree", "add", "--no-track", "-b", "roadmapper/"+order.Revision, "--", path, r.Head).Run() != nil ||
				!linkedWorktree(ctx, proof, path) ||
				gitCommand(ctx, path, "restore", "--source="+current, "--staged", "--worktree", "--", ".", ":(exclude)"+exportedRoadmap).Run() != nil {
				return fail("Could not restore the sealed correction worktree.")
			}
			registered, tip = true, r.Head
		}
		if !registered || tip != r.Head || !linkedWorktree(ctx, proof, path) {
			return fail("The correction worktree is not bound to the approved revision.")
		}
		head, tree, target, detail := candidateTrees(ctx, git, path, admin, journal, order)
		if detail != "" || head != r.Head || tree != r.Tree || gitValue(git, "rev-parse", current+"^{tree}") != target {
			return fail("The restored correction input differs from the verified package.")
		}
		return gitResult{Status: "ready", Base: &order.Base, Acceptance: &acceptanceProof{Head: &head, Tree: &tree, TargetTree: &target}}
	}

	planFile := "plan-" + request.Head + "-" + request.TargetTree + ".json"
	var plan acceptancePlan
	planned := request.Apply && !missing(filepath.Join(journal, planFile))
	if planned {
		if loadRecord(journal, planFile, &plan) != nil || plan.Run != order.Run || plan.Repository != repository ||
			plan.Head != request.Head || plan.Tree != request.Tree || plan.TargetTree != request.TargetTree ||
			!commitPattern.MatchString(plan.Commit) || (request.TargetCommit != "" && request.TargetCommit != plan.Commit) {
			return fail("The saved acceptance plan conflicts with this repository or checked candidate.")
		}
		request.TargetCommit = plan.Commit
	}
	if recheck && (!planned || current != plan.Commit || registered || tip != "") {
		if order.Batch != nil {
			return fail("The private ref or revision cleanup no longer matches the recorded candidate.")
		}
		return fail("The main ref or revision cleanup no longer matches the recorded acceptance result.")
	}
	if !unapplied && (!planned || current != plan.Commit) {
		if order.Batch != nil {
			return fail("The private branch is occupied by a different commit.")
		}
		return fail("The main branch no longer points to the expected base or the saved target commit.")
	}
	if !planned || unapplied {
		dirID, dirOK := identity(path)
		adminID, adminOK := identity(admin)
		if !registered || !dirOK || !adminOK || !linkedWorktree(ctx, proof, path) {
			return fail("The assigned revision worktree and its Git metadata could not be verified.")
		}
		head, tree, target, detail := candidateTrees(ctx, git, path, admin, journal, order)
		if detail != "" {
			return fail(detail)
		}
		if tip != head || gitValue(git, "rev-parse", "--verify", mainRef) != mainTip ||
			(order.Batch != nil && !batchBasisMatches(git, order, mainTip)) {
			return fail("The revision branch or main branch changed during verification.")
		}
		checkedFile := "checked-" + head + "-" + target + ".json"
		checked := acceptancePlan{Run: order.Run, Repository: repository, Worktree: dirID, Admin: adminID, Head: head, Tree: tree, TargetTree: target}
		if !request.Apply {
			if saveRecord(journal, checkedFile, checked) != nil {
				return fail("The candidate and worktree identities could not be recorded.")
			}
			return gitResult{Status: "ready", Base: &order.Base, Acceptance: &acceptanceProof{Head: &head, Tree: &tree, TargetTree: &target}}
		}
		if request.Head != head || request.Tree != tree || request.TargetTree != target {
			result := fail("The candidate changed after it was checked. Repeat the practical test before accepting the new files.")
			if !planned {
				result.Status = "stale"
			}
			return result
		}
		if planned {
			if plan.Worktree != dirID || plan.Admin != adminID {
				return fail("The inspected worktree was replaced after the acceptance plan was saved.")
			}
		} else {
			var inspected acceptancePlan
			if loadRecord(journal, checkedFile, &inspected) != nil || inspected != checked {
				result := fail("The checked worktree identity changed or could not be verified. Verify the replacement before accepting.")
				result.Status = "stale"
				return result
			}
			message := "Accept Roadmapper checkpoint " + order.Revision
			if order.Run != "" {
				message = "Accept Roadmapper milestone run " + order.Run
			} else if order.Batch != nil {
				message = "Roadmapper checkpoint " + order.Revision
			}
			create := git("commit-tree", "--no-gpg-sign", request.TargetTree, "-p", order.Base, "-m", message)
			date := strconv.FormatInt(request.AuthorizedAt, 10) + " +0000"
			create.Env = append(create.Env, "GIT_AUTHOR_NAME=Roadmapper", "GIT_AUTHOR_EMAIL=roadmapper@localhost",
				"GIT_COMMITTER_NAME=Roadmapper", "GIT_COMMITTER_EMAIL=roadmapper@localhost",
				"GIT_AUTHOR_DATE="+date, "GIT_COMMITTER_DATE="+date)
			data, err := create.Output()
			commit := strings.TrimSpace(string(data))
			plan = checked
			plan.Commit = commit
			if err != nil || !commitPattern.MatchString(commit) || saveRecord(journal, planFile, plan) != nil {
				return fail("The single target commit and its recovery plan could not be saved.")
			}
			request.TargetCommit = commit
		}
	}
	if gitValue(git, "rev-list", "--parents", "-n", "1", plan.Commit) != plan.Commit+" "+order.Base ||
		gitValue(git, "rev-parse", plan.Commit+"^{tree}") != plan.TargetTree {
		return fail("The saved target is not the verified single commit on the original base.")
	}
	if unapplied {
		if detail := advanceMain(ctx, git, entries, order, plan, journal, lock); detail != "" {
			return fail(detail)
		}
	}
	if detail := verifyConsolidation(ctx, git, order, plan); detail != "" {
		return fail(detail)
	}

	if !recheck && saveRecord(journal, "consolidated.json", plan.Commit) != nil {
		return fail("The verified destination branch update could not be recorded before cleanup.")
	}

	// A ref lock never freezes files. Retire the directory by rename, never
	// recursively unlink it. Even writes through open descriptors survive.
	if registered {
		if detail := retireCandidate(ctx, git, order, plan, journal, path, admin, tip, move); detail != "" {
			return fail(detail)
		}
	}
	if !missing(path) || !missing(admin) {
		return fail("Unexpected files or Git metadata remain at the revision path after cleanup.")
	}
	entries, err = listWorktrees(git)
	stillRegistered, valid := revisionRegistration(entries, path, branch)
	if err != nil || !valid || stillRegistered {
		return fail("The revision worktree registration could not be confirmed as removed.")
	}
	if tip != "" {
		remove := git("update-ref", "--no-deref", "-d", branch, plan.Head)
		remove.ExtraFiles = []*os.File{lock}
		if tip != plan.Head || remove.Run() != nil {
			return fail("The revision branch changed before cleanup or could not be removed.")
		}
	}
	if !exitIs(git("show-ref", "--exists", branch).Run(), 2) {
		return fail("The final destination branch and revision cleanup could not be verified.")
	}
	if detail := verifyConsolidation(ctx, git, order, plan); detail != "" {
		return fail(detail)
	}
	result := fail("")
	result.Status, result.Detail = "completed", nil
	return result
}

func retireCandidate(ctx context.Context, git repositoryGit, order gitAssignment, plan acceptancePlan, journal, path, admin, tip string, move func(string, string) error) string {
	destination := "Main has the authorized tree."
	if order.Batch != nil {
		destination = "The private branch has the verified tree."
	}
	archive := filepath.Join(order.Workspace, ".retained-"+filepath.Base(path))
	if order.Batch != nil && order.Batch.Supersedes != "" {
		archive += "-" + order.Batch.Supersedes
	}
	files := filepath.Join(archive, "files")
	metadata := filepath.Join(order.Repository, ".git", filepath.Base(archive))
	matches := func(dir string) bool {
		id, ok := identity(dir)
		adminID, valid := identity(admin)
		if !ok || !valid || id != plan.Worktree || adminID != plan.Admin || tip != plan.Head {
			return false
		}
		head, tree, target, detail := candidateTrees(ctx, git, dir, admin, journal, order)
		return detail == "" && head == plan.Head && tree == plan.Tree && target == plan.TargetTree
	}
	if !missing(path) {
		if !linkedWorktree(ctx, order.worktree(), path) || !matches(path) {
			return destination + " The changed revision worktree was retained; restore the checked candidate before retrying."
		}
		if err := os.Mkdir(archive, 0700); err != nil && !os.IsExist(err) {
			return "The private revision archive could not be created."
		}
	}
	info, err := os.Lstat(archive)
	if err != nil || !info.IsDir() || info.Mode().Perm() != 0700 || info.Sys().(*syscall.Stat_t).Uid != uint32(os.Geteuid()) {
		return "Missing or unsafe private revision archive."
	}
	if !missing(path) && (!missing(files) || move(path, files) != nil) {
		return "The revision worktree could not be moved into private retention."
	}
	if !missing(path) || !matches(files) {
		return destination + " Check retained files in " + filepath.Base(archive) + "/files and restore the checked candidate before retrying."
	}
	if syncDirectory(archive) != nil || syncDirectory(order.Workspace) != nil || !missing(metadata) || move(admin, metadata) != nil {
		return "The worktree is retained but its Git registration could not be retired."
	}
	if syncDirectory(filepath.Dir(admin)) != nil || syncDirectory(filepath.Dir(metadata)) != nil {
		return "The retired Git registration could not be synchronized."
	}
	return ""
}

func verifyAcceptedCheckout(ctx context.Context, git repositoryGit, order gitAssignment, plan acceptancePlan) string {
	mainRef := "refs/heads/" + order.Main
	entries, err := listWorktrees(git)
	if err != nil {
		return "The main checkout registration could not be verified."
	}
	for _, entry := range entries {
		if entry.Branch != mainRef {
			continue
		}
		if entry.Path != order.Repository || entry.Locked {
			return "The main branch is checked out in another or locked worktree."
		}
		worktree := func(args ...string) *exec.Cmd { return gitCommand(ctx, entry.Path, args...) }
		changed, changedErr := changedPaths(git, "diff-tree", "--no-renames", "--name-only", "-r", "-z", order.Base, plan.Commit)
		staged, stagedErr := changedPaths(worktree, "diff-index", "--cached", "--no-renames", "--name-only", "-z", plan.Commit)
		unstaged, unstagedErr := changedPaths(worktree, "diff-files", "--no-renames", "--name-only", "-z")
		untracked, untrackedErr := changedPaths(worktree, "ls-files", "--others", "-z")
		if gitValue(worktree, "symbolic-ref", "--quiet", "HEAD") != mainRef || !supportedIndex(worktree) ||
			!missing(filepath.Join(entry.Path, ".git", "index.lock")) ||
			changedErr != nil || stagedErr != nil || unstagedErr != nil || untrackedErr != nil ||
			overlapping(changed, staged) || overlapping(changed, unstaged) || overlapping(changed, untracked) {
			return "The main checkout no longer matches the target on changed paths. Local changes were retained."
		}
	}
	tip, direct := directRevisionRef(git, mainRef)
	if !direct || tip != plan.Commit {
		return "The main branch does not point directly to the verified target commit."
	}
	return ""
}

func changedPaths(git repositoryGit, args ...string) ([]string, error) {
	out, err := git(args...).Output()
	return strings.Split(strings.TrimSuffix(string(out), "\x00"), "\x00"), err
}

func overlapping(a, b []string) bool {
	for _, path := range a {
		if path != "" && slices.ContainsFunc(b, func(other string) bool {
			return other != "" && (path == other || strings.HasPrefix(path, other+"/") || strings.HasPrefix(other, path+"/"))
		}) {
			return true
		}
	}
	return false
}

// Prepare the main-ref compare-and-swap before touching a checked-out index.
// read-tree's two-tree merge carries independent staged/unstaged changes and
// guards worktree files, including untracked paths. It never uses --reset.
func advanceMain(ctx context.Context, git repositoryGit, entries []worktreeEntry, order gitAssignment, plan acceptancePlan, journal string, lock *os.File) string {
	mainRef := "refs/heads/" + order.Main
	destination := mainRef
	staging := order.Batch != nil && len(order.Batch.Chain) == 0
	integrating := order.Batch != nil && !staging
	if staging {
		destination = order.Batch.ref(order.Revision)
	}
	var checkout string
	for _, entry := range entries {
		if entry.Branch == destination {
			if staging || checkout != "" || entry.Path != order.Repository || entry.Locked {
				return "The main branch is checked out in another or locked worktree."
			}
			checkout = entry.Path
		}
	}
	cmd := git("update-ref", "--no-deref", "--stdin")
	cmd.ExtraFiles = []*os.File{lock}
	input, err := cmd.StdinPipe()
	if err != nil {
		return "The main ref transaction could not be opened."
	}
	output, err := cmd.StdoutPipe()
	if err != nil || cmd.Start() != nil {
		return "The main ref transaction could not be started."
	}
	defer func() {
		input.Close()
		cmd.Wait()
	}()
	scanner := bufio.NewScanner(output)
	send := func(command, expected string) bool {
		_, err := fmt.Fprintln(input, command)
		return err == nil && scanner.Scan() && scanner.Text() == expected
	}
	// Verify the source refs in the transaction before changing any checkout files.
	proof := order.worktree()
	commands := []string{"verify " + proof.branch() + " " + plan.Head}
	update := "update " + destination + " " + plan.Commit + " " + order.Base
	if staging {
		commands = append(commands, "verify "+mainRef+" "+order.Batch.MainBase)
		for _, entry := range order.Batch.Prefix {
			commands = append(commands, "verify "+order.Batch.ref(entry.Revision)+" "+entry.Commit)
		}
		update = "create " + destination + " " + plan.Commit
		if previous := order.Batch.Supersedes; previous != "" {
			if previous == plan.Commit {
				return "Correction did not produce a new candidate."
			}
			commands = append(commands, "create "+destination+"-prior-"+previous+" "+previous)
			update = "update " + destination + " " + plan.Commit + " " + previous
		}
	}
	if integrating {
		commands = nil
		for _, entry := range order.Batch.Chain {
			commands = append(commands, "verify "+order.Batch.ref(entry.Revision)+" "+entry.Commit)
		}
	}
	commands = append(commands, update, "prepare")
	if !send("start", "start: ok") || !send(strings.Join(commands, "\n"), "prepare: ok") {
		if order.Batch != nil {
			return "An expected Git ref changed or is locked."
		}
		return "The expected main ref changed or is locked, or the revision ref moved or is locked."
	}
	if !integrating {
		path := proof.path()
		common := filepath.Join(order.Repository, ".git")
		admin := filepath.Join(common, "worktrees", filepath.Base(path))
		if !linkedWorktree(ctx, proof, path) {
			return "The revision worktree link changed before consolidation."
		}
		head, tree, target, detail := candidateTrees(ctx, git, path, admin, journal, order)
		if detail != "" {
			return detail
		}
		repoID, repoOK := identity(common)
		dirID, dirOK := identity(path)
		adminID, adminOK := identity(admin)
		if !repoOK || !dirOK || !adminOK || repoID != plan.Repository || dirID != plan.Worktree || adminID != plan.Admin ||
			head != plan.Head || tree != plan.Tree || target != plan.TargetTree {
			return "The revision worktree or candidate changed before consolidation. Restore the checked candidate to retry."
		}
	}

	if checkout != "" {
		worktree := func(args ...string) *exec.Cmd { return gitCommand(ctx, checkout, args...) }
		if gitValue(worktree, "symbolic-ref", "--quiet", "HEAD") != mainRef || !supportedIndex(worktree) ||
			!missing(filepath.Join(checkout, ".git", "MERGE_HEAD")) || !missing(filepath.Join(checkout, ".git", "rebase-merge")) ||
			!missing(filepath.Join(checkout, ".git", "rebase-apply")) || !missing(filepath.Join(checkout, ".git", "CHERRY_PICK_HEAD")) ||
			!missing(filepath.Join(checkout, ".git", "REVERT_HEAD")) || !missing(filepath.Join(checkout, ".git", "sequencer")) {
			return "The main checkout has a changed HEAD, unsupported index or an in-progress Git operation."
		}
		changed, err := changedPaths(git, "diff-tree", "--no-renames", "--name-only", "-r", "-z", order.Base, plan.Commit)
		staged, stagedErr := changedPaths(worktree, "diff-index", "--cached", "--no-renames", "--name-only", "-z", order.Base)
		unstaged, unstagedErr := changedPaths(worktree, "diff-files", "--no-renames", "--name-only", "-z")
		// With no exclude rules this also enumerates ignored paths. Git's
		// checkout machinery can overwrite ignored files on some transitions.
		untracked, untrackedErr := changedPaths(worktree, "ls-files", "--others", "-z")
		if untrackedErr != nil || overlapping(changed, untracked) {
			return "The main checkout has colliding local or untracked paths, including ignored files."
		}
		if err != nil || stagedErr != nil || unstagedErr != nil || overlapping(changed, unstaged) {
			return "The main checkout has colliding unstaged changes, or its index could not be verified."
		}
		checkoutRecord := "checkout-" + plan.Commit + ".json"
		var prepared string
		// After an interruption between read-tree and the ref commit, verify
		// that affected index entries already match the target before resuming.
		if overlapping(changed, staged) {
			targetDiff, diffErr := changedPaths(worktree, "diff-index", "--cached", "--no-renames", "--name-only", "-z", plan.Commit)
			if loadRecord(journal, checkoutRecord, &prepared) != nil || prepared != plan.Commit ||
				diffErr != nil || overlapping(changed, targetDiff) {
				return "The main checkout has staged changes that collide with the candidate."
			}
		} else {
			if saveRecord(journal, checkoutRecord, plan.Commit) != nil {
				return "The checkout update could not be recorded before updating its files."
			}
			update := worktree("read-tree", "-m", "-u", order.Base, plan.Commit)
			update.ExtraFiles = []*os.File{lock}
			if update.Run() != nil {
				return "Git could not update the main checkout. Resolve colliding local or untracked paths, index locks or filesystem errors."
			}
		}
	}
	if !send("commit", "commit: ok") {
		return "The main ref transaction was interrupted; the saved checkout and target must be rechecked."
	}
	return ""
}
