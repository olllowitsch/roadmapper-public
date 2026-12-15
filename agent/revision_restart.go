package main

import (
	"context"
	"fmt"
	"io/fs"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
)

func (a jobAgent) executeJournaledGit(ctx context.Context, order gitAssignment) {
	prefix, event, blocked, success := "git-restart-", "git_finished", "unclear", "succeeded"
	if order.ReleaseTag != "" {
		prefix, event, blocked, success = "git-release-", "release_finished", "blocked", "published"
	}
	journal := filepath.Join(a.spool.path, prefix+order.ID)
	if err := os.Mkdir(journal, 0o700); err != nil && !os.IsExist(err) {
		log.Print("Git operation journal could not be opened")
		return
	}
	if syncDirectory(a.spool.path) != nil {
		return
	}
	dir := filepath.Join(journal, "attempt-"+strconv.Itoa(order.Attempt))
	unclear := func(detail string) gitResult { return gitFailure(blocked, detail, &order.Base) }

	lock, err := os.OpenFile(filepath.Join(journal, "mutation.lock"), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return
	}
	defer lock.Close()
	if syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB) != nil {
		return
	}
	var result gitResult
	switch err := os.Mkdir(dir, 0o700); {
	case os.IsExist(err):
		if loadRecord(dir, "result.json", &result) != nil {
			result = unclear("The Git operation was interrupted before the outcome was recorded. Confirm recheck to continue.")
		} else if result.Status == success {
			result = runGitAssignment(ctx, a.spool.root.Name(), order, journal, lock, true)
		}
	case err != nil:
		return
	default:
		if syncDirectory(journal) != nil || saveRecord(dir, "order.json", order) != nil {
			return
		}
		result = runGitAssignment(ctx, a.spool.root.Name(), order, journal, lock, false)
	}
	if saveRecord(dir, "result.json", result) != nil {
		log.Print("Git operation result could not be recorded")
		return
	}
	report := gitReport{Agent: a.id, Operation: order.ID, Event: event, Attempt: order.Attempt, gitResult: result}
	a.reportGitAttempt(ctx, dir, "ack.json", report)
}

type fileIdentity struct {
	Device uint64
	Inode  uint64
}

func identity(path string) (fileIdentity, bool) {
	info, err := os.Lstat(path)
	if err != nil || !info.IsDir() {
		return fileIdentity{}, false
	}
	stat := info.Sys().(*syscall.Stat_t)
	return fileIdentity{uint64(stat.Dev), stat.Ino}, true
}

type restartPlan struct {
	Repository fileIdentity
	Previous   fileIdentity
	Admin      fileIdentity
	OldTip     string
	MainTip    string
	Next       fileIdentity
	NextAdmin  fileIdentity
}

type worktreeEntry struct {
	Path   string
	Branch string
	Locked bool
}

type repositoryGit func(...string) *exec.Cmd

func listWorktrees(git repositoryGit) ([]worktreeEntry, error) {
	out, err := git("worktree", "list", "--porcelain", "-z").Output()
	if err != nil {
		return nil, err
	}
	var entries []worktreeEntry
	for record := range strings.SplitSeq(string(out), "\x00\x00") {
		if record == "" {
			continue
		}
		var entry worktreeEntry
		for field := range strings.SplitSeq(record, "\x00") {
			switch {
			case strings.HasPrefix(field, "worktree "):
				entry.Path = strings.TrimPrefix(field, "worktree ")
			case strings.HasPrefix(field, "branch "):
				entry.Branch = strings.TrimPrefix(field, "branch ")
			case field == "locked" || strings.HasPrefix(field, "locked "):
				entry.Locked = true
			}
		}
		if entry.Path == "" {
			return nil, fmt.Errorf("invalid worktree listing")
		}
		entries = append(entries, entry)
	}
	return entries, nil
}

// Any registration of the desired branch or path elsewhere is a conflict.
func revisionRegistration(entries []worktreeEntry, path, branch string) (present, valid bool) {
	for _, entry := range entries {
		if entry.Path == path || entry.Branch == branch {
			if present || entry.Path != path || entry.Branch != branch || entry.Locked {
				return false, false
			}
			present = true
		}
	}
	return present, true
}

func directRevisionRef(git repositoryGit, ref string) (tip string, valid bool) {
	if exitIs(git("show-ref", "--exists", ref).Run(), 2) {
		return "", true
	}
	if !exitIs(git("symbolic-ref", "--quiet", ref).Run(), 1) {
		return "", false
	}
	out, err := git("show-ref", "--hash", "--verify", "--", ref).Output()
	tip = strings.TrimSuffix(string(out), "\n")
	return tip, err == nil && commitPattern.MatchString(tip)
}

// The standard linked-worktree layout is required for destructive operations.
func linkedRevision(ctx context.Context, order gitAssignment, revision, path string) bool {
	canonical, err := filepath.EvalSymlinks(path)
	if err != nil || canonical != path {
		return false
	}
	dir, err := os.Open(path)
	if err != nil {
		return false
	}
	defer dir.Close()
	job := assignment{Directory: path, Worktree: &codeWorktree{
		Revision: revision, Workspace: order.Workspace, Repository: order.Repository, Base: order.Base,
	}}
	if !verifyCodeWorktree(filepath.Dir(order.Workspace), dir, job) {
		return false
	}
	admin, err := gitCommand(ctx, path, "rev-parse", "--absolute-git-dir").Output()
	expected := filepath.Join(order.Repository, ".git", "worktrees", filepath.Base(path))
	return err == nil && string(admin) == expected+"\n"
}

func containsMount(path string) bool {
	data, err := os.ReadFile("/proc/self/mountinfo")
	if err != nil {
		return true
	}
	unescape := strings.NewReplacer(`\040`, " ", `\011`, "\t", `\012`, "\n", `\134`, `\`)
	for line := range strings.SplitSeq(strings.TrimSpace(string(data)), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 6 || within(path, unescape.Replace(fields[4])) {
			return true
		}
	}
	return false
}

func safeRemoval(root string) bool {
	return filepath.WalkDir(root, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.Name() == ".git" && path != filepath.Join(root, ".git") {
			return fmt.Errorf("nested Git metadata")
		}
		return nil
	}) == nil
}

// Git can remove the checkout and all admin files but leave the empty admin
// directory itself if the worktrees parent is not writable.
func emptyRevisionAdmin(path string, expected fileIdentity) bool {
	actual, ok := identity(path)
	if !ok || actual != expected {
		return false
	}
	entries, err := os.ReadDir(path)
	return err == nil && len(entries) == 0
}

func removeEmptyRevisionAdmin(path string, expected fileIdentity) bool {
	return missing(path) || (emptyRevisionAdmin(path, expected) && os.Remove(path) == nil)
}

func restartGitWorktree(ctx context.Context, git repositoryGit, order gitAssignment, journal string,
	lock *os.File, mainTip string, recheck bool) gitResult {
	unclear := func(detail string) gitResult { return gitFailure("unclear", detail, &order.Base) }
	if journal == "" || lock == nil || order.Repository == filepath.Join(order.Workspace, "roadmapper-"+order.Previous) ||
		order.Repository == filepath.Join(order.Workspace, "roadmapper-"+order.Revision) {
		return unclear("The revision worktrees are not distinct from the main checkout.")
	}
	previous := filepath.Join(order.Workspace, "roadmapper-"+order.Previous)
	next := filepath.Join(order.Workspace, "roadmapper-"+order.Revision)
	oldBranch := "refs/heads/roadmapper/" + order.Previous
	newBranch := "refs/heads/roadmapper/" + order.Revision
	repoAdmin := filepath.Join(order.Repository, ".git")
	oldAdmin := filepath.Join(repoAdmin, "worktrees", filepath.Base(previous))
	newAdmin := filepath.Join(repoAdmin, "worktrees", filepath.Base(next))
	for _, directory := range order.Helpers {
		path, err := filepath.EvalSymlinks(directory)
		if err != nil || within(path, previous) || within(previous, path) ||
			within(path, next) || within(next, path) {
			return unclear("A reserved Codex HELPER may be using the revision worktrees.")
		}
	}
	if containsMount(previous) || containsMount(next) || containsMount(repoAdmin) {
		return unclear("A mount overlaps revision worktrees or Git metadata.")
	}
	if kind, err := git("cat-file", "-t", order.Base).Output(); err != nil || string(kind) != "commit\n" {
		return unclear("The saved revision base is not available in the assigned repository.")
	}
	repository, repoOK := identity(repoAdmin)
	entries, err := listWorktrees(git)
	oldRegistered, oldValid := revisionRegistration(entries, previous, oldBranch)
	newRegistered, newValid := revisionRegistration(entries, next, newBranch)
	oldTip, oldRefOK := directRevisionRef(git, oldBranch)
	newTip, newRefOK := directRevisionRef(git, newBranch)
	if err != nil || !repoOK || !oldValid || !newValid || !oldRefOK || !newRefOK {
		return unclear("A revision branch or worktree registration conflicts with the assigned paths.")
	}

	// Capture the original association before either Git mutation. A matching
	// ref name alone never authorizes removal.
	var plan restartPlan
	planPath := filepath.Join(journal, "plan.json")
	if missing(planPath) {
		if recheck {
			return unclear("The saved Git restart plan is missing.")
		}
		oldID, dirOK := identity(previous)
		adminID, adminOK := identity(oldAdmin)
		if !oldRegistered || !dirOK || !adminOK || oldTip == "" ||
			!linkedRevision(ctx, order, order.Previous, previous) || !safeRemoval(previous) {
			return unclear("The previous worktree and branch could not be verified for removal.")
		}
		if !order.SetAside && (newRegistered || newTip != "" || !missing(next) || !missing(newAdmin)) {
			return unclear("The new revision path, branch or Git registration is already occupied.")
		}
		plan = restartPlan{Repository: repository, Previous: oldID, Admin: adminID, OldTip: oldTip, MainTip: mainTip}
		if saveRecord(journal, "plan.json", plan) != nil {
			return unclear("The verified Git restart plan could not be saved.")
		}
	} else if loadRecord(journal, "plan.json", &plan) != nil || plan.Repository != repository ||
		!commitPattern.MatchString(plan.OldTip) {
		return unclear("The saved Git restart plan does not match the repository.")
	}

	if plan.MainTip != "" && plan.MainTip != mainTip {
		return unclear("The main branch changed since the Git restart plan was saved.")
	}

	verifiedPrevious := func(entries []worktreeEntry) (bool, bool) {
		registered, valid := revisionRegistration(entries, previous, oldBranch)
		tip, direct := directRevisionRef(git, oldBranch)
		if !valid || !direct || (tip != "" && tip != plan.OldTip) {
			return false, false
		}
		if !registered {
			return false, missing(previous) && (missing(oldAdmin) || emptyRevisionAdmin(oldAdmin, plan.Admin))
		}
		for _, entry := range entries {
			if entry.Path != previous && within(previous, entry.Path) {
				return false, false
			}
		}
		admin, adminOK := identity(oldAdmin)
		if tip != plan.OldTip || !adminOK || admin != plan.Admin {
			return false, false
		}
		if missing(previous) {
			// Git may have finished removing the checkout before removing the
			// linked admin directory. Require the original admin and backlink.
			backlink, err := readFile(filepath.Join(oldAdmin, "gitdir"), 4096, nil)
			return true, err == nil && strings.TrimSpace(string(backlink)) == filepath.Join(previous, ".git")
		}
		dir, dirOK := identity(previous)
		return true, dirOK && dir == plan.Previous && linkedRevision(ctx, order, order.Previous, previous) &&
			safeRemoval(previous) && !containsMount(previous)
	}
	if _, verified := verifiedPrevious(entries); !verified {
		return unclear("The previous worktree or branch no longer matches the saved Git restart plan.")
	}

	mutate := func(args ...string) error {
		cmd := git(args...)
		// A surviving Git process retains the operation lock after agent interruption.
		cmd.ExtraFiles = []*os.File{lock}
		return cmd.Run()
	}
	newReady := func() bool {
		entries, err := listWorktrees(git)
		registered, valid := revisionRegistration(entries, next, newBranch)
		tip, direct := directRevisionRef(git, newBranch)
		if err != nil || !registered || !valid || !direct || tip != order.Base ||
			!linkedRevision(ctx, order, order.Revision, next) {
			return false
		}
		status, err := gitCommand(ctx, next, "status", "--porcelain=v1", "--untracked-files=all", "--ignored").Output()
		return err == nil && len(status) == 0
	}
	if recheck && (oldRegistered || oldTip != "" || !missing(previous) || !missing(oldAdmin)) {
		return unclear("The old revision cleanup no longer matches the recorded Git result.")
	}
	if !order.SetAside {
		created := !recheck && plan.Next == (fileIdentity{}) &&
			!newRegistered && newTip == "" && missing(next) && missing(newAdmin)
		if created {
			branch := strings.TrimPrefix(newBranch, "refs/heads/")
			if mutate("worktree", "add", "--no-track", "-b", branch, "--", next, order.Base) != nil {
				return unclear("Creating the new worktree was interrupted or failed. Confirm recheck after inspecting Git.")
			}
		}
		resultDir, dirOK := identity(next)
		resultAdmin, adminOK := identity(newAdmin)
		if !dirOK || !adminOK || (!created && (resultDir != plan.Next || resultAdmin != plan.NextAdmin)) {
			return unclear("The replacement worktree identity does not match the saved Git restart plan.")
		}
		if !newReady() {
			return unclear("The new worktree is not verified clean on the saved base.")
		}
		if created {
			plan.Next, plan.NextAdmin = resultDir, resultAdmin
			if saveRecord(journal, "plan.json", plan) != nil {
				return unclear("The replacement worktree identity could not be saved before discarding the previous worktree.")
			}
		}
	}
	if !recheck {
		entries, err = listWorktrees(git)
		oldRegistered, oldValid = verifiedPrevious(entries)
		if err != nil || !oldValid {
			return unclear("The previous worktree or branch changed before removal.")
		}

		if oldRegistered && mutate("worktree", "remove", "--force", "--", previous) != nil {
			return unclear("Removal of the previous worktree did not finish. Confirm recheck after inspecting Git.")
		}
		entries, err = listWorktrees(git)
		oldRegistered, oldValid = revisionRegistration(entries, previous, oldBranch)
		if err != nil || oldRegistered || !oldValid || !missing(previous) || !removeEmptyRevisionAdmin(oldAdmin, plan.Admin) {
			return unclear("Removal of the previous worktree could not be verified.")
		}
		oldTip, oldRefOK = directRevisionRef(git, oldBranch)
		if !oldRefOK || (oldTip != "" && oldTip != plan.OldTip) {
			return unclear("The previous revision branch changed before deletion.")
		}
		if oldTip != "" && mutate("update-ref", "--no-deref", "-d", oldBranch, plan.OldTip) != nil {
			return unclear("The previous revision branch could not be deleted at its verified tip.")
		}
	}
	oldTip, oldRefOK = directRevisionRef(git, oldBranch)
	main, mainOK := directRevisionRef(git, "refs/heads/"+order.Main)
	entries, err = listWorktrees(git)
	oldRegistered, oldValid = revisionRegistration(entries, previous, oldBranch)
	if err != nil || oldRegistered || !oldValid || !missing(previous) || !missing(oldAdmin) ||
		!oldRefOK || oldTip != "" || !mainOK || main != mainTip || (!order.SetAside && !newReady()) {
		return unclear("Final verification of the revision worktrees and main branch failed.")
	}
	if !order.SetAside {
		dir, dirOK := identity(next)
		admin, adminOK := identity(newAdmin)
		if !dirOK || !adminOK || dir != plan.Next || admin != plan.NextAdmin {
			return unclear("The replacement worktree identity changed before final verification.")
		}
	}

	return gitResult{Status: "succeeded", Base: &order.Base}
}
