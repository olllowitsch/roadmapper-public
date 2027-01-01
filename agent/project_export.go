package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

const projectPackLimit = 64 * 1024 * 1024

type projectExportOrder struct {
	ID         string              `json:"id"`
	Directory  string              `json:"directory"`
	Repository string              `json:"repository"`
	Main       map[string][]string `json:"main"`
	Tags       map[string]string   `json:"tags"`
	Objects    map[string]string   `json:"objects"`
	Revisions  map[string]struct {
		Base     string `json:"base"`
		Required bool   `json:"required"`
	} `json:"revisions"`
	Verify bool `json:"verify"`
}

func (order projectExportOrder) valid() bool {
	if !uuidPattern.MatchString(order.ID) || !canonicalWorkspacePath(order.Directory) ||
		!canonicalWorkspacePath(order.Repository) || filepath.Dir(order.Repository) != order.Directory ||
		len(order.Main) == 0 || len(order.Objects) > 8192 || len(order.Revisions) > 2048 {
		return false
	}
	for object, kind := range order.Objects {
		if !commitPattern.MatchString(object) || (kind != "commit" && kind != "tree") {
			return false
		}
	}
	for revision, requirement := range order.Revisions {
		if !uuidPattern.MatchString(revision) || (requirement.Base != "" && !commitPattern.MatchString(requirement.Base)) {
			return false
		}
	}
	for _, base := range order.Tags {
		if !commitPattern.MatchString(base) {
			return false
		}
	}
	for _, bases := range order.Main {
		for _, base := range bases {
			if !commitPattern.MatchString(base) {
				return false
			}
		}
	}
	return true
}

type exportGitRef struct {
	Name   string `json:"name"`
	Object string `json:"object"`
}
type exportGitWorktree struct {
	Revision string `json:"revision"`
	Head     string `json:"head"`
	Index    string `json:"index"`
	Tree     string `json:"tree"`
}
type exportGitInventory struct {
	Format    string              `json:"format"`
	Head      string              `json:"head"`
	Refs      []exportGitRef      `json:"refs"`
	Worktrees []exportGitWorktree `json:"worktrees"`
	Witness   string              `json:"witness"`
}

func exportIndex(git repositoryGit, admin, scratch string) string {
	file, err := os.CreateTemp(scratch, "project-index-")
	if err != nil {
		return ""
	}
	name := file.Name()
	defer os.Remove(name)
	file.Close()
	before, ok := supportedIndexEntries(git)
	if !ok || !missing(filepath.Join(admin, "index.lock")) {
		return ""
	}
	content, err := readFile(filepath.Join(admin, "index"), 32*1024*1024, nil)
	if err != nil || os.WriteFile(name, content, 0o600) != nil {
		return ""
	}
	private := func(args ...string) *exec.Cmd {
		cmd := git(args...)
		cmd.Env = append(cmd.Env, "GIT_INDEX_FILE="+name)
		return cmd
	}
	if copied, ok := supportedIndexEntries(private); !ok || copied != before {
		return ""
	}
	tree := gitValue(private, "write-tree")
	if after, ok := supportedIndexEntries(git); !ok || after != before || !missing(filepath.Join(admin, "index.lock")) {
		return ""
	}
	return tree
}

func captureProjectGit(ctx context.Context, order projectExportOrder, scratch string) (exportGitInventory, *os.File, error) {
	out := exportGitInventory{Refs: []exportGitRef{}, Worktrees: []exportGitWorktree{}}
	repo := order.Repository
	admin := filepath.Join(repo, ".git")
	objects := filepath.Join(scratch, "objects")
	if err := os.Mkdir(objects, 0o700); err != nil {
		return out, nil, err
	}
	env := []string{"GIT_OBJECT_DIRECTORY=" + objects, "GIT_ALTERNATE_OBJECT_DIRECTORIES=" + strconv.Quote(filepath.Join(admin, "objects"))}
	gitAt := func(path, gitDir string) repositoryGit {
		return func(args ...string) *exec.Cmd {
			cmd := gitCommand(ctx, path, append([]string{"--git-dir=" + gitDir, "--work-tree=" + path}, args...)...)
			cmd.Env = append(cmd.Env, env...)
			return cmd
		}
	}
	git := gitAt(repo, admin)
	out.Format = gitValue(git, "rev-parse", "--show-object-format")
	if (out.Format != "sha1" && out.Format != "sha256") || gitValue(git, "rev-parse", "--is-shallow-repository") != "false" ||
		!missing(filepath.Join(admin, "info", "grafts")) {
		return out, nil, errors.New("A complete standalone Git object database is required.")
	}
	roots := make(map[string]bool)
	checkObjects := func(kind string) error {
		for object, recordedKind := range order.Objects {
			if recordedKind != kind {
				continue
			}
			if gitValue(git, "cat-file", "-t", object) != kind {
				return errors.New("A referenced Git " + kind + " is missing: " + object)
			}
			roots[object] = true
		}
		return nil
	}
	if err := checkObjects("commit"); err != nil {
		return out, nil, err
	}

	refs, err := git("for-each-ref", "--sort=refname", "--format=%(refname)%09%(objectname)%09%(symref)", "refs/heads", "refs/tags").Output()
	if err != nil || len(refs) > 1024*1024 || !utf8.Valid(refs) {
		return out, nil, errors.New("Local Git refs could not be enumerated.")
	}
	byName := make(map[string]string)
	for line := range strings.SplitSeq(strings.TrimSuffix(string(refs), "\n"), "\n") {
		fields := strings.Split(line, "\t")
		if len(fields) != 3 || !commitPattern.MatchString(fields[1]) || fields[2] != "" {
			return out, nil, errors.New("An unsupported local Git ref was found.")
		}
		if revision, managed := strings.CutPrefix(fields[0], "refs/heads/roadmapper/"); managed {
			if _, belongs := order.Revisions[revision]; !belongs {
				return out, nil, errors.New("A development branch belongs to an unassigned revision.")
			}
		}
		byName[fields[0]] = fields[1]
		roots[fields[1]] = true
		out.Refs = append(out.Refs, exportGitRef{fields[0], fields[1]})
	}
	for branch, bases := range order.Main {
		tip := byName["refs/heads/"+branch]
		if tip == "" || gitValue(git, "cat-file", "-t", tip) != "commit" {
			return out, nil, errors.New("The configured main branch is missing.")
		}
		for _, base := range bases {
			if git("merge-base", "--is-ancestor", base, tip).Run() != nil {
				return out, nil, errors.New("Main no longer descends from the recorded acceptance or release.")
			}
		}
	}
	for name, object := range order.Tags {
		tag := byName["refs/tags/"+name]
		if tag == "" || gitValue(git, "rev-parse", "--verify", tag+"^{commit}") != object {
			return out, nil, errors.New("A published Git tag is missing or points to a different commit.")
		}
	}
	entries, err := listWorktrees(git)
	if err != nil {
		return out, nil, errors.New("Git worktree registration could not be verified.")
	}
	mainHead := gitValue(git, "rev-parse", "--verify", "HEAD")
	out.Head = mainHead
	mainTree := gitValue(git, "rev-parse", "--verify", mainHead+"^{tree}")
	mainIndex := exportIndex(git, admin, scratch)
	head, tree, _, problem := candidateTreesWithObjects(ctx, git, repo, admin, scratch, gitAssignment{}, env)
	if problem != "" || !commitPattern.MatchString(mainHead) || head != mainHead ||
		!commitPattern.MatchString(mainTree) || tree != mainTree || mainIndex != mainTree {
		return out, nil, errors.New("The main checkout has changes or cannot be captured safely. Use a clean main checkout.")
	}
	roots[mainHead] = true
	for _, entry := range entries {
		if entry.Path == repo {
			continue
		}
		revision := strings.TrimPrefix(entry.Branch, "refs/heads/roadmapper/")
		expected, belongs := order.Revisions[revision]
		path := filepath.Join(order.Directory, "roadmapper-"+revision)
		workAdmin := filepath.Join(admin, "worktrees", filepath.Base(path))
		before, known := identity(path)
		if !belongs || entry.Path != path || entry.Locked || !known || expected.Base == "" || containsMount(path) ||
			!linkedWorktree(ctx, codeWorktree{Revision: revision, Workspace: order.Directory, Repository: repo, Base: expected.Base}, path) {
			return out, nil, errors.New("A linked Git worktree cannot be assigned safely to the project.")
		}
		workGit := gitAt(path, workAdmin)
		index := exportIndex(workGit, workAdmin, scratch)
		head, tree, _, problem := candidateTreesWithObjects(ctx, git, path, workAdmin, scratch, gitAssignment{}, env)
		after, kept := identity(path)
		if problem != "" || !kept || before != after || !commitPattern.MatchString(index) ||
			!commitPattern.MatchString(tree) || head != byName[entry.Branch] || exportIndex(workGit, workAdmin, scratch) != index {
			return out, nil, errors.New("A candidate working tree or index changed or contains unsupported files.")
		}
		roots[head], roots[index], roots[tree] = true, true, true
		out.Worktrees = append(out.Worktrees, exportGitWorktree{revision, head, index, tree})
	}
	for revision, requirement := range order.Revisions {
		if requirement.Required {
			path := filepath.Join(order.Directory, "roadmapper-"+revision)
			if exists, valid := revisionRegistration(entries, path, "refs/heads/roadmapper/"+revision); !exists || !valid {
				return out, nil, errors.New("An expected development worktree is missing.")
			}
		}
	}
	// A CODE receipt can name a tree that only exists after private staging.
	// Check the recorded identity against the captured trees and source objects.
	if err := checkObjects("tree"); err != nil {
		return out, nil, err
	}
	sort.Slice(out.Worktrees, func(i, j int) bool { return out.Worktrees[i].Revision < out.Worktrees[j].Revision })
	observed, _ := json.Marshal(out)
	info, ok := identity(repo)
	if !ok {
		return out, nil, errors.New("The assigned Git checkout disappeared.")
	}
	witness, _ := json.Marshal([]any{string(observed), mainHead, info.Device, info.Inode})
	out.Witness = digestExport(witness)

	ids := make([]string, 0, len(roots))
	for root := range roots {
		ids = append(ids, root)
	}
	sort.Strings(ids)
	if order.Verify {
		connected := git("rev-list", "--objects", "--missing=error", "--stdin")
		connected.Stdin = strings.NewReader(strings.Join(ids, "\n") + "\n")
		if connected.Run() != nil {
			return out, nil, errors.New("A referenced Git object could no longer be read.")
		}
		return out, nil, nil
	}
	pack, err := buildProjectPack(ctx, git, out.Format, scratch, ids)
	return out, pack, err
}

func digestExport(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func buildProjectPack(ctx context.Context, git repositoryGit, format, scratch string, roots []string) (*os.File, error) {
	pack, err := os.CreateTemp(scratch, "export-pack-")
	if err != nil {
		return nil, err
	}
	keep := false
	defer func() {
		if !keep {
			pack.Close()
		}
	}()
	cmd := git("pack-objects", "--revs", "--stdout", "--no-reuse-delta")
	cmd.Stdin = strings.NewReader(strings.Join(roots, "\n") + "\n")
	source, err := cmd.StdoutPipe()
	if err != nil || cmd.Start() != nil {
		return nil, errors.New("Git could not start the project pack.")
	}
	size, writeErr := io.Copy(pack, io.LimitReader(source, projectPackLimit+1))
	if writeErr != nil || size > projectPackLimit {
		source.Close()
	}
	if cmd.Wait() != nil || writeErr != nil || size > projectPackLimit || ctx.Err() != nil {
		return nil, errors.New("Git objects are missing or the pack exceeds 64 MiB.")
	}
	destination := filepath.Join(scratch, "verify.git")
	if gitCommand(ctx, scratch, "init", "--bare", "--template=", "--object-format="+format, destination).Run() != nil {
		return nil, errors.New("The private Git verification store could not be created.")
	}
	if _, err := pack.Seek(0, io.SeekStart); err != nil {
		return nil, err
	}
	index := gitCommand(ctx, scratch, "--git-dir="+destination, "index-pack", "--strict", "--stdin")
	index.Stdin = pack
	if index.Run() != nil {
		return nil, errors.New("The project pack failed standalone Git integrity verification.")
	}
	connected := gitCommand(ctx, scratch, "--git-dir="+destination, "rev-list", "--objects", "--missing=error", "--stdin")
	connected.Stdin = strings.NewReader(strings.Join(roots, "\n") + "\n")
	if connected.Run() != nil {
		return nil, errors.New("The project pack does not contain all referenced objects.")
	}
	if _, err := pack.Seek(0, io.SeekStart); err != nil {
		return nil, err
	}
	keep = true
	return pack, nil
}

func (a *jobAgent) exportProjectGit(ctx context.Context, order projectExportOrder) {
	ctx, cancel := context.WithTimeout(ctx, 110*time.Second)
	defer cancel()
	send := func(fields map[string]any) bool {
		fields["agent_id"], fields["event"], fields["export_id"] = a.id, "project_export", order.ID
		return a.report(ctx, fields)
	}
	fail := func(detail string) { send(map[string]any{"error": detail}) }
	if !order.valid() || os.Geteuid() == 0 {
		fail("Invalid Git export assignment.")
		return
	}
	check := workspacePathCheck{ID: order.ID, Operation: "update", Directory: order.Directory, Repository: &order.Repository}
	if a.spool.checkWorkspacePaths(ctx, check) != "ok" {
		fail("The assigned repository is unavailable or has unsupported metadata.")
		return
	}
	scratch, err := os.MkdirTemp("", "roadmapper-project-export-")
	if err != nil {
		fail("Private Git export storage is unavailable.")
		return
	}
	defer os.RemoveAll(scratch)
	before, ok := identity(order.Repository)
	observation, pack, err := captureProjectGit(ctx, order, scratch)
	if pack != nil {
		defer pack.Close()
	}
	if err != nil {
		fail(err.Error())
		return
	}
	after, exists := identity(order.Repository)
	if !ok || !exists || before != after || a.spool.checkWorkspacePaths(ctx, check) != "ok" {
		fail("The assigned repository changed during export.")
		return
	}
	if order.Verify {
		send(map[string]any{"inventory": observation})
		return
	}
	sum := sha256.New()
	reader := io.TeeReader(pack, sum)
	chunk := make([]byte, 256*1024)
	for seq := 0; ; seq++ {
		n, readErr := io.ReadFull(reader, chunk)
		if readErr != nil && readErr != io.EOF && readErr != io.ErrUnexpectedEOF {
			fail("The private Git pack could not be read.")
			return
		}
		if n > 0 && !send(map[string]any{"sequence": seq, "chunk": chunk[:n]}) {
			return
		}
		if readErr != nil {
			break
		}
	}
	send(map[string]any{"inventory": observation, "sha256": hex.EncodeToString(sum.Sum(nil))})
}
