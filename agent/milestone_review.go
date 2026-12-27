package main

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

type milestoneReviewOrder struct {
	Run      string        `json:"run"`
	MainBase string        `json:"main_base"`
	Main     string        `json:"main_branch"`
	Chain    []batchCommit `json:"chain"`
}

func (job assignment) validDevelopmentDirectory() bool {
	if job.Worktree == nil {
		return false
	}
	if job.MilestoneReview == nil {
		return job.Worktree.valid(job.Directory)
	}
	proof := job.Worktree
	return job.Directory == proof.Repository &&
		proof.valid(filepath.Join(proof.Workspace, "roadmapper-"+proof.Revision))
}

func (order *milestoneReviewOrder) valid(job assignment) bool {
	proof := job.Worktree
	if job.Type != "REVIEW" || !job.ReviewEnvironment || !job.validDevelopmentDirectory() ||
		job.Resume != "" || job.Session != nil || job.Test != nil ||
		!uuidPattern.MatchString(order.Run) || order.Run != strings.ToLower(order.Run) ||
		order.Main == "" || order.MainBase != proof.Base || len(order.Chain) == 0 {
		return false
	}
	seen := map[string]bool{}
	for _, entry := range order.Chain {
		if !uuidPattern.MatchString(entry.Revision) || entry.Revision != strings.ToLower(entry.Revision) ||
			seen[entry.Revision] || !commitPattern.MatchString(entry.Commit) || !commitPattern.MatchString(entry.Tree) ||
			len(entry.Commit) != len(proof.Base) || len(entry.Tree) != len(proof.Base) {
			return false
		}
		seen[entry.Revision] = true
	}
	last := order.Chain[len(order.Chain)-1]
	return last.Revision == proof.Revision && job.ExpectedCandidate == last.Commit+":"+last.Tree
}

// Observe the repository through the pinned directory and use only read-only
// Git commands. The sealed batch commits are independent of retired worktrees.
func (order *milestoneReviewOrder) matches(workspace *os.File, proof *codeWorktree) bool {
	repo := proof.Repository
	opened, openErr := workspace.Stat()
	current, statErr := os.Lstat(repo)
	canonical, canonicalErr := filepath.EvalSymlinks(repo)
	if openErr != nil || statErr != nil || canonicalErr != nil || canonical != repo || !os.SameFile(opened, current) {
		return false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if !verifyGitMetadata(ctx, repo) || containsMount(filepath.Join(repo, ".git")) {
		return false
	}
	git := func(args ...string) *exec.Cmd {
		return gitCommand(ctx, repo, append([]string{"--git-dir=" + filepath.Join(repo, ".git")}, args...)...)
	}
	if git("check-ref-format", "refs/heads/"+order.Main).Run() != nil {
		return false
	}
	tip, direct := directRevisionRef(git, "refs/heads/"+order.Main)
	return direct && tip == order.MainBase &&
		brokenBatchRef(git, &privateBatchOrder{Run: order.Run, MainBase: order.MainBase}, order.Chain) == ""
}
