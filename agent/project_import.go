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
	"reflect"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unsafe"
)

type projectImportOrder struct {
	ID                string `json:"id"`
	Receipt           string `json:"receipt"`
	Directory         string `json:"directory"`
	Phase             string `json:"phase"`
	Bytes             int64  `json:"bytes"`
	Digest            string `json:"sha256"`
	AcceptanceTargets map[string]struct {
		Tree string `json:"tree"`
		Base string `json:"base"`
	} `json:"acceptance_targets"`
	Repository *struct {
		projectExportOrder
		exportGitInventory
	} `json:"repository"`
}

const importMarker = ".roadmapper-project-import"

func (order projectImportOrder) valid() bool {
	if !uuidPattern.MatchString(order.ID) || !uuidPattern.MatchString(order.Receipt) || !canonicalWorkspacePath(order.Directory) {
		return false
	}
	for name := range strings.SplitSeq(order.Directory, "/") {
		revision, worktree := strings.CutPrefix(name, "roadmapper-")
		if name == ".git" || strings.HasPrefix(name, ".roadmapper-import-") || (worktree && uuidPattern.MatchString(revision)) {
			return false
		}
	}
	switch order.Phase {
	case "publish", "verify", "cleanup":
		return order.Bytes == 0
	case "stage":
		if order.Repository == nil {
			return order.Bytes == 0
		}
	default:
		return false
	}
	return order.Bytes >= 32 && order.Bytes <= projectPackLimit && len(order.Digest) == 64
}

func (a *jobAgent) fetchImportPack(ctx context.Context, order projectImportOrder, file *os.File) error {
	sum := sha256.New()
	writer := io.MultiWriter(file, sum)
	for offset := int64(0); offset < order.Bytes; offset += 256 * 1024 {
		payload, _ := json.Marshal(map[string]any{"agent_id": a.id, "event": "project_import_chunk", "import_id": order.ID, "offset": offset})
		response, err := post(ctx, a.client, strings.TrimSuffix(a.endpoint, pullPath)+reportPath, a.token, payload)
		if err != nil {
			return errors.New("The import pack could not be downloaded.")
		}
		data, readErr := io.ReadAll(io.LimitReader(response.Body, 400*1024))
		response.Body.Close()
		var result struct {
			Data []byte `json:"data"`
		}
		if response.StatusCode != 200 || readErr != nil || json.Unmarshal(data, &result) != nil ||
			int64(len(result.Data)) != min(int64(256*1024), order.Bytes-offset) {
			return errors.New("The import pack transfer is incomplete.")
		}
		if _, err := writer.Write(result.Data); err != nil {
			return err
		}
	}
	if hex.EncodeToString(sum.Sum(nil)) != order.Digest {
		return errors.New("The target agent could not verify the pack checksum.")
	}
	_, err := file.Seek(0, io.SeekStart)
	return err
}

func importGitOrder(order projectImportOrder, root string) projectExportOrder {
	gitOrder := order.Repository.projectExportOrder
	gitOrder.Directory = root
	gitOrder.Repository = filepath.Join(root, "repository")
	gitOrder.Verify = true
	return gitOrder
}

func initImportedGit(ctx context.Context, order projectImportOrder, root string, pack *os.File) error {
	inventory := order.Repository
	if inventory.Format != "sha1" && inventory.Format != "sha256" {
		return errors.New("Unsupported Git object format.")
	}
	repository := filepath.Join(root, "repository")
	if gitCommand(ctx, root, "init", "--template=", "--object-format="+inventory.Format, repository).Run() != nil {
		return errors.New("The private Git repository could not be initialized.")
	}
	git := func(args ...string) *exec.Cmd { return gitCommand(ctx, repository, args...) }
	index := git("index-pack", "--stdin", "--strict", "--keep=Roadmapper imported project history")
	index.Stdin = pack
	if index.Run() != nil {
		return errors.New("Git pack integrity check failed.")
	}
	if !commitPattern.MatchString(inventory.Head) || gitValue(git, "cat-file", "-t", inventory.Head) != "commit" {
		return errors.New("The source checkout HEAD is missing from the Git pack.")
	}
	var refs strings.Builder
	for _, ref := range inventory.Refs {
		if !commitPattern.MatchString(ref.Object) || !(strings.HasPrefix(ref.Name, "refs/heads/") || strings.HasPrefix(ref.Name, "refs/tags/")) ||
			git("check-ref-format", ref.Name).Run() != nil {
			return errors.New("An imported Git reference is invalid.")
		}
		refs.WriteString("create " + ref.Name + " " + ref.Object + "\n")
	}
	update := git("update-ref", "--stdin")
	update.Stdin = strings.NewReader(refs.String())
	if update.Run() != nil {
		return errors.New("Git references could not be installed in the private repository.")
	}
	branches := make([]string, 0, len(inventory.Main))
	for branch := range inventory.Main {
		branches = append(branches, branch)
	}
	sort.Strings(branches)
	if len(branches) == 0 {
		return errors.New("No main branch is available.")
	}
	primary := branches[0]
	for _, branch := range branches {
		if gitValue(git, "rev-parse", "--verify", "refs/heads/"+branch) == inventory.Head {
			primary = branch
			break
		}
	}
	mainRef := "refs/heads/" + primary
	mainTree := gitValue(git, "rev-parse", "--verify", mainRef+"^{tree}")
	checkoutBudget := int64(512 * 1024 * 1024)
	if !commitPattern.MatchString(mainTree) || git("symbolic-ref", "HEAD", mainRef).Run() != nil ||
		populateImportedTree(git, mainTree, mainTree, &checkoutBudget) != nil {
		return errors.New("The project main checkout could not be prepared.")
	}
	for _, worktree := range inventory.Worktrees {
		if !uuidPattern.MatchString(worktree.Revision) {
			return errors.New("Invalid Git revision identifier.")
		}
		name := "roadmapper-" + worktree.Revision
		path := filepath.Join(root, name)
		branch := "refs/heads/roadmapper/" + worktree.Revision
		if gitValue(git, "rev-parse", "--verify", branch) != worktree.Head ||
			git("worktree", "add", "--no-checkout", "--", path, strings.TrimPrefix(branch, "refs/heads/")).Run() != nil {
			return errors.New("A Git candidate worktree could not be registered.")
		}
		workGit := func(args ...string) *exec.Cmd { return gitCommand(ctx, path, args...) }
		if err := populateImportedTree(workGit, worktree.Index, worktree.Tree, &checkoutBudget); err != nil {
			return err
		}
	}
	return nil
}

func populateImportedTree(git repositoryGit, index, tree string, budget *int64) error {
	for position, object := range []string{index, tree} {
		if !commitPattern.MatchString(object) || gitValue(git, "cat-file", "-t", object) != "tree" {
			return errors.New("An imported index or working tree object is missing.")
		}
		entries, err := git("ls-tree", "-r", "-z", "-l", object).Output()
		if err != nil || len(entries) > 16*1024*1024 {
			return errors.New("The imported working tree cannot be enumerated.")
		}
		for entry := range strings.SplitSeq(string(entries), "\x00") {
			if entry == "" {
				continue
			}
			meta, name, ok := strings.Cut(entry, "\t")
			fields := strings.Fields(meta)
			if !ok || !(strings.HasPrefix(meta, "100644 blob ") || strings.HasPrefix(meta, "100755 blob ")) ||
				len(fields) != 4 || len(name) > 4095 || protectedCandidatePath(name, func() bool { return true }) {
				return errors.New("An imported checkout contains an unsupported working file.")
			}
			size, err := strconv.ParseInt(fields[3], 10, 64)
			if err != nil || size < 0 || size > 128*1024*1024 {
				return errors.New("An imported working file exceeds the checkout limit.")
			}
			if position == 1 {
				*budget -= size
				if *budget < 0 {
					return errors.New("The expanded workspaces exceed the checkout limit.")
				}
			}
			for part := range strings.SplitSeq(name, "/") {
				if part == "" || part == "." || part == ".." || strings.EqualFold(part, ".git") {
					return errors.New("An imported checkout contains an invalid working path.")
				}
			}
		}
	}
	if git("read-tree", tree).Run() != nil || git("checkout-index", "--all").Run() != nil || git("read-tree", index).Run() != nil {
		return errors.New("The imported index and working contents could not be prepared.")
	}
	return nil
}

func checkImportMarker(path, receipt string) error {
	info, err := os.Lstat(path)
	if err != nil || !info.IsDir() {
		return errors.New("The target workspace is unavailable.")
	}
	marker := filepath.Join(path, importMarker)
	markerInfo, err := os.Lstat(marker)
	if err != nil || !markerInfo.Mode().IsRegular() {
		return errors.New("The target directory already exists and is not owned by this import.")
	}
	data, err := readFile(marker, 64, nil)
	if err != nil || string(data) != receipt {
		return errors.New("The target directory already belongs to another workspace.")
	}
	return nil
}

func verifyImportedWorkspace(ctx context.Context, order projectImportOrder, path string) error {
	if err := checkImportMarker(path, order.Receipt); err != nil {
		return err
	}

	if order.Repository == nil {
		entries, err := os.ReadDir(path)
		if err != nil || len(entries) != 1 {
			return errors.New("The imported workspace directory changed before activation.")
		}
		return nil
	}
	if !verifyGitMetadata(ctx, filepath.Join(path, "repository")) {
		return errors.New("The target Git repository is unavailable or changed.")
	}
	scratch, err := os.MkdirTemp("", "roadmapper-import-check-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(scratch)
	observed, _, err := captureProjectGit(ctx, importGitOrder(order, path), scratch)
	if err != nil {
		return err
	}
	git := func(args ...string) *exec.Cmd { return gitCommand(ctx, filepath.Join(path, "repository"), args...) }
	for commit, target := range order.AcceptanceTargets {
		if !commitPattern.MatchString(commit) || !commitPattern.MatchString(target.Tree) ||
			gitValue(git, "rev-parse", "--verify", commit+"^{tree}") != target.Tree {
			return errors.New("An acceptance commit does not match its recorded tree.")
		}
		if !commitPattern.MatchString(target.Base) ||
			gitValue(git, "rev-list", "--parents", "-n", "1", commit) != commit+" "+target.Base {
			return errors.New("An acceptance commit does not have the recorded base as its only parent.")
		}
	}
	if !reflect.DeepEqual(observed.Refs, order.Repository.Refs) || !reflect.DeepEqual(observed.Worktrees, order.Repository.Worktrees) ||
		observed.Format != order.Repository.Format {
		return errors.New("The imported Git identities or workspace files do not match the package.")
	}
	return nil
}

func rewriteImportedWorktreePaths(order projectImportOrder, stage, destination string) error {
	for _, tree := range order.Repository.Worktrees {
		name := "roadmapper-" + tree.Revision
		adminPath := filepath.Join("repository", ".git", "worktrees", name)
		if err := os.WriteFile(filepath.Join(stage, name, ".git"),
			[]byte("gitdir: "+filepath.Join(destination, adminPath)+"\n"), 0o600); err != nil {
			return err
		}
		if err := os.WriteFile(filepath.Join(stage, adminPath, "gitdir"),
			[]byte(filepath.Join(destination, name, ".git")+"\n"), 0o600); err != nil {
			return err
		}
	}
	return nil
}

// Publish a new name atomically, including when a competing process creates an empty
// destination directory. The kernel refuses to replace any existing directory entry.
func publishImport(parent *os.File, stage, target string) error {
	var call uintptr
	switch runtime.GOARCH {
	case "amd64":
		call = 316 // renameat2
	case "arm64":
		call = 276
	default:
		return errors.New("Atomic workspace publication is unavailable on this agent.")
	}
	oldName, err := syscall.BytePtrFromString(stage)
	if err != nil {
		return err
	}
	newName, err := syscall.BytePtrFromString(target)
	if err != nil {
		return err
	}
	const renameNoReplace = 1
	_, _, errno := syscall.Syscall6(call, parent.Fd(), uintptr(unsafe.Pointer(oldName)), parent.Fd(), uintptr(unsafe.Pointer(newName)), renameNoReplace, 0)
	if errno != 0 {
		return errno
	}
	return nil
}

func syncImportFiles(path string) error {
	var directories []string
	err := filepath.WalkDir(path, func(entry string, info os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if info.IsDir() {
			directories = append(directories, entry)
			return nil
		}
		if !info.Type().IsRegular() {
			return errors.New("The private workspace contains unsupported file types.")
		}
		return syncImportDirectory(entry)
	})
	if err != nil {
		return err
	}
	for i := len(directories) - 1; i >= 0; i-- {
		if err := syncImportDirectory(directories[i]); err != nil {
			return err
		}
	}
	return nil
}

func syncImportDirectory(path string) error {
	file, err := os.Open(path)
	if err != nil {
		return err
	}
	defer file.Close()
	return file.Sync()
}

func (a *jobAgent) prepareProjectImport(ctx context.Context, order projectImportOrder) error {
	if !order.valid() || os.Geteuid() == 0 || !within(a.spool.root.Name(), order.Directory) ||
		order.Directory == a.spool.root.Name() || !a.spool.workspaceRootCurrent() {
		return errors.New("The import directory must be below the target agent workspace root.")
	}
	parentPath := filepath.Dir(order.Directory)
	var parent *os.File
	var err error
	if parentPath == a.spool.root.Name() {
		parent, err = a.spool.root.OpenFile(".", openPath|syscall.O_DIRECTORY, 0)
	} else {
		parent, err = a.spool.openWorkspace(parentPath)
	}
	if err != nil {
		return errors.New("The target workspace parent is missing or not canonical.")
	}
	defer parent.Close()

	parentCurrent := func() bool {
		check, err := os.Open(parentPath)
		if err != nil {
			return false
		}
		defer check.Close()
		return sameDirectory(parent, check) && a.spool.workspaceRootCurrent()
	}
	name := filepath.Base(order.Directory)
	stageName := ".roadmapper-import-" + order.Receipt
	stage := filepath.Join(parentPath, stageName)
	if !parentCurrent() {
		return errors.New("The target workspace parent changed.")
	}
	if order.Phase == "cleanup" {
		if missing(stage) {
			return nil
		}
		if err := checkImportMarker(stage, order.Receipt); err != nil {
			return err
		}
		if containsMount(stage) || !parentCurrent() {
			return errors.New("Private staging cannot be cleared safely.")
		}
		return os.RemoveAll(filepath.Join(descriptorPath(parent), stageName))
	}
	if entry, err := pinChild(parent, name); err == nil {
		entry.Close()
		if err := verifyImportedWorkspace(ctx, order, order.Directory); err != nil {
			return err
		}
		return syncImportDirectory(descriptorPath(parent))
	} else if !errors.Is(err, os.ErrNotExist) {
		return errors.New("The target directory cannot be verified.")
	}
	if order.Phase == "verify" {
		return errors.New("An imported workspace disappeared before activation.")
	}

	rewrite := func(from, to string) error {
		if order.Repository == nil {
			return nil
		}
		return rewriteImportedWorktreePaths(order, from, to)
	}
	if !missing(stage) {
		if err := checkImportMarker(stage, order.Receipt); err != nil {
			return err
		}
		// A stopped publisher may have rewritten the private worktree links just before renaming.
		if err := rewrite(stage, stage); err != nil {
			return err
		}
		if err := verifyImportedWorkspace(ctx, order, stage); err != nil {
			return err
		}
		if order.Phase == "stage" {
			return nil
		}
		if err := rewrite(stage, order.Directory); err != nil {
			return err
		}
		if err := syncImportFiles(stage); err != nil {
			return err
		}
		if !parentCurrent() {
			return errors.New("The target workspace parent changed.")
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := publishImport(parent, stageName, name); err != nil {
			return errors.New("The target workspace could not be published without replacing an existing directory.")
		}
		if err := syncImportDirectory(descriptorPath(parent)); err != nil {
			return err
		}
		return verifyImportedWorkspace(ctx, order, order.Directory)
	}
	if order.Phase != "stage" {
		return errors.New("The verified private workspace is missing. Retry import staging.")
	}
	private, err := os.MkdirTemp(descriptorPath(parent), stageName+"-")
	if err != nil {
		return errors.New("Private target staging could not be created.")
	}
	defer os.RemoveAll(private)
	buildPath := filepath.Join(parentPath, filepath.Base(private))
	if err := os.WriteFile(filepath.Join(private, importMarker), []byte(order.Receipt), 0o600); err != nil {
		return err
	}
	if order.Repository != nil {
		pack, err := os.CreateTemp("", "roadmapper-import-pack-")
		if err != nil {
			return err
		}
		defer os.Remove(pack.Name())
		defer pack.Close()
		if err := a.fetchImportPack(ctx, order, pack); err != nil {
			return err
		}
		if !parentCurrent() {
			return errors.New("The target workspace parent changed.")
		}
		if err := initImportedGit(ctx, order, buildPath, pack); err != nil {
			return err
		}
		if err := verifyImportedWorkspace(ctx, order, buildPath); err != nil {
			return err
		}
		if err := rewrite(buildPath, stage); err != nil {
			return err
		}
	}
	if err := syncImportFiles(private); err != nil {
		return err
	}
	if !parentCurrent() {
		return errors.New("The target workspace parent changed.")
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := publishImport(parent, filepath.Base(private), stageName); err != nil {
		return errors.New("Private staging could not be reserved without replacing an existing directory.")
	}
	return syncImportDirectory(descriptorPath(parent))
}

func (a *jobAgent) importProject(ctx context.Context, order projectImportOrder) {
	ctx, cancel := context.WithTimeout(ctx, 135*time.Second)
	defer cancel()
	fields := map[string]any{"agent_id": a.id, "event": "project_import", "import_id": order.ID, "status": "ready"}
	if err := a.prepareProjectImport(ctx, order); err != nil {
		fields["status"] = "failed"
		fields["detail"] = err.Error()
	}
	a.report(ctx, fields)
}
