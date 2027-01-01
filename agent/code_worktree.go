package main

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

type codeWorktree struct {
	Run        string `json:"milestone_run_id,omitempty"`
	Revision   string `json:"revision_id,omitempty"`
	Workspace  string `json:"workspace_directory"`
	Repository string `json:"repository_path"`
	Base       string `json:"base_commit"`
}

// Existing runs keep their original revision checkout. New runs own the
// checkout directly. Reject ambiguous identities before deriving any path.
func (proof codeWorktree) owner() string {
	if proof.Run != "" {
		if proof.Revision != "" {
			return ""
		}
		return proof.Run
	}
	return proof.Revision
}

func (proof codeWorktree) validOwner() bool {
	id := proof.owner()
	return uuidPattern.MatchString(id) && id == strings.ToLower(id)
}

func (proof codeWorktree) path() string {
	return filepath.Join(proof.Workspace, "roadmapper-"+proof.owner())
}

func (proof codeWorktree) branch() string {
	return "refs/heads/roadmapper/" + proof.owner()
}

func (proof codeWorktree) valid(directory string) bool {
	return proof.validOwner() &&
		commitPattern.MatchString(proof.Base) && filepath.IsAbs(proof.Workspace) &&
		filepath.Clean(proof.Workspace) == proof.Workspace && filepath.Clean(proof.Repository) == proof.Repository &&
		filepath.Dir(proof.Repository) == proof.Workspace && proof.Repository != directory &&
		directory == proof.path()
}

func verifyCodeWorktree(root string, workspace *os.File, job assignment) bool {
	proof := job.Worktree
	if !proof.valid(job.Directory) || proof.Workspace == root || !within(root, proof.Workspace) {
		return false
	}
	descriptor := fmt.Sprintf("/proc/self/fd/%d", workspace.Fd())
	if path, err := os.Readlink(descriptor); err != nil || path != job.Directory {
		return false
	}
	for _, path := range []string{proof.Repository, job.Directory} {
		canonical, err := filepath.EvalSymlinks(path)
		if err != nil || canonical != path {
			return false
		}
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if !verifyGitMetadata(ctx, proof.Repository) {
		return false
	}
	common := filepath.Join(proof.Repository, ".git")
	marker := filepath.Join(descriptor, ".git")
	if info, err := os.Lstat(marker); err != nil || !info.Mode().IsRegular() {
		return false
	}
	data, err := readFile(marker, 4096, nil)
	if err != nil || !strings.HasPrefix(string(data), "gitdir: ") {
		return false
	}
	admin := strings.TrimSpace(strings.TrimPrefix(string(data), "gitdir: "))
	if filepath.Clean(admin) != admin || filepath.Dir(admin) != filepath.Join(common, "worktrees") {
		return false
	}
	link, err := readFile(filepath.Join(admin, "gitdir"), 4096, nil)
	if err != nil || strings.TrimSpace(string(link)) != filepath.Join(job.Directory, ".git") {
		return false
	}
	commonLink, err := readFile(filepath.Join(admin, "commondir"), 4096, nil)
	if err != nil || strings.TrimSpace(string(commonLink)) != "../.." {
		return false
	}

	git := func(args ...string) (string, error) {
		data, err := gitCommand(ctx, descriptor, args...).Output()
		return strings.TrimSuffix(string(data), "\n"), err
	}
	head, err := git("symbolic-ref", "--quiet", "HEAD")
	if err != nil || head != proof.branch() {
		return false
	}
	return gitCommand(ctx, descriptor, "merge-base", "--is-ancestor", proof.Base, "HEAD").Run() == nil
}
