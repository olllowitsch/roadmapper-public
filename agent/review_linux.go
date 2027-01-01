package main

import (
	"context"
	"crypto/sha1"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"hash"
	"io"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// Export raw Git blobs, never a checkout (filters, export-ignore, links or
// worktree administration). Bind the materialized bytes to each tree entry.
type reviewFile struct {
	oid        string
	executable bool
	inode      uint64
	changed    syscall.Timespec
	mode       os.FileMode
	size       int64
}
type reviewCopy struct {
	root, source, base, scratch, observed string
	files, baseFiles                      map[string]reviewFile
	checkpoints                           map[string]map[string]reviewFile
	objects                               []string
	comparisonHash                        string
	acceptanceVerified                    bool
	baseTree                              string
	changed                               []string
	administrativeBlocked                 bool
	testChanged                           bool // written by the runner before the supervisor joins it
	diagnostics                           []reviewDiagnostic

	// M140.40: offline npm generation and fixtures verified by the
	// pre-model preflight for this candidate and base. Empty keeps the
	// legacy operator cache.
	testJob                  *assignment
	attempts                 map[string]packageCommand
	finalValidation          *validationReply
	required                 []string
	runtimePath, testProfile string
	environmentView          string
	environment              *environmentSession
	profiled                 bool
	emptyNPM                 bool
	resources                [][2]string
	evidence                 func(string, int)
	testCache                string
	testFixtures             [][2]string

	drafts      *draftBridge
	regressions *regressionSession
	limitWatch  *executionWatch // M10.70 activity of bound REVIEW tests, may be nil
}

func inspectReviewFile(root *os.File, name, oid string, stop func() bool) (reviewFile, error) {
	return inspectBoundReviewFile(root, name, oid, nil, stop)
}

func inspectBoundReviewFile(root *os.File, name, oid string, expected *reviewFile, stop func() bool) (reviewFile, error) {
	f, err := openCandidateFile(root, name)
	if err != nil {
		return reviewFile{}, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return reviewFile{}, err
	}
	if expected != nil && info.Size() != expected.size {
		return reviewFile{size: info.Size(), mode: info.Mode()}, nil
	}
	stat := info.Sys().(*syscall.Stat_t)
	var digest hash.Hash = sha1.New()
	if len(oid) == 64 {
		digest = sha256.New()
	}
	fmt.Fprintf(digest, "blob %d\x00", info.Size())
	if _, err = io.Copy(digest, io.LimitReader(testCopyReader{f, stop}, info.Size()+1)); err != nil {
		return reviewFile{}, err
	}
	return reviewFile{hex.EncodeToString(digest.Sum(nil)), info.Mode()&0100 != 0, stat.Ino, stat.Ctim, info.Mode(), info.Size()}, nil
}

func (r *reviewCopy) git(ctx context.Context, repo string, args ...string) *exec.Cmd {
	cmd := gitCommand(ctx, repo, args...)
	cmd.Env = append(cmd.Env, r.objects...)
	return cmd
}

func (r *reviewCopy) unchanged(stop func() bool) bool {
	if r.testChanged || !r.validComparison() {
		return false
	}
	for role, files := range r.exportTrees() {
		if !verifyReviewTree(filepath.Join(filepath.Dir(r.source), role), files, stop) {
			return false
		}
	}
	return true
}

func (r *reviewCopy) exportTrees() map[string]map[string]reviewFile {
	trees := map[string]map[string]reviewFile{"base": r.baseFiles, "candidate": r.files}
	for role, files := range r.checkpoints {
		trees[role] = files
	}
	return trees
}

func verifyReviewTree(path string, files map[string]reviewFile, stop func() bool) bool {
	root, err := os.Open(path)
	if err != nil {
		return false
	}
	defer root.Close()
	dirs := map[string]bool{path: true}
	for name := range files {
		for dir := filepath.Dir(filepath.Join(path, name)); !dirs[dir]; dir = filepath.Dir(dir) {
			dirs[dir] = true
		}
	}
	seen := 0
	err = filepath.WalkDir(path, func(full string, entry os.DirEntry, err error) error {
		if err != nil || stop() {
			return errTestInput
		}
		if entry.IsDir() {
			if info, err := entry.Info(); err == nil && dirs[full] && info.Mode().Perm() == 0700 {
				return nil
			}
			return errTestInput
		}
		name := strings.TrimPrefix(full, path+"/")
		want, ok := files[name]
		if !ok {
			return errTestInput
		}
		got, err := inspectReviewFile(root, name, want.oid, stop)
		if err != nil || got != want {
			return errTestInput
		}
		seen++
		return nil
	})
	return err == nil && seen == len(files)
}

// Keep unreviewed content out of the repository object store even when rejecting drift.
func matchesCorrection(workspace *os.File, dir string, job assignment) bool {
	return job.ExpectedCandidate != "" && job.matchesCodeInput(workspace, dir, job.ExpectedCandidate)
}

func (job assignment) matchesCodeInput(workspace *os.File, dir string, expected string) bool {
	actual := codeCandidate(workspace, dir, job)
	if expected != "" {
		return actual == expected
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	tree := gitValue(func(args ...string) *exec.Cmd { return gitCommand(ctx, job.Directory, args...) },
		"rev-parse", job.Worktree.Base+"^{tree}")
	return tree != "" && actual == job.Worktree.Base+":"+tree
}

func codeCandidate(workspace *os.File, dir string, job assignment) string {
	candidate, _ := codeSessionCandidate(workspace, dir, job, false)
	return candidate
}

func codeSessionCandidate(workspace *os.File, dir string, job assignment, changes bool) (string, []string) {
	if !job.validCodeBinding() {
		return "", nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	objects, err := os.MkdirTemp(dir, "correction-objects-")
	if err != nil {
		return "", nil
	}
	defer os.RemoveAll(objects)
	head, tree := stagedCodeTree(ctx, workspace, dir, job, objects)
	if tree == "" {
		return "", nil
	}
	var paths []string
	if changes {
		admin := filepath.Join(job.Worktree.Repository, ".git", "worktrees", filepath.Base(job.Directory))
		cmd := gitCommand(ctx, job.Directory, "--git-dir="+admin, "diff-tree", "--no-commit-id", "--no-renames", "-r", "--name-only", "-z", job.Worktree.Base, tree)
		cmd.Env = append(cmd.Env, candidateObjects(job, objects)...)
		names, err := cmd.Output()
		if err != nil {
			return "", nil
		}
		paths = strings.Split(strings.TrimSuffix(string(names), "\x00"), "\x00")
		if len(names) == 0 {
			paths = nil
		}
	}
	return head + ":" + tree, paths
}

// Use the very same private index and object store for CODE observations
// and for materializing the inputs of a common test.
func stagedCodeTree(ctx context.Context, workspace *os.File, dir string, job assignment, objects string) (string, string) {
	admin := filepath.Join(job.Worktree.Repository, ".git", "worktrees", filepath.Base(job.Directory))
	head, tree, _, detail := candidateTreesWithObjects(ctx, nil, job.Directory, admin, dir, gitAssignment{}, candidateObjects(job, objects))
	opened, openErr := workspace.Stat()
	current, statErr := os.Lstat(job.Directory)
	if detail != "" || openErr != nil || statErr != nil || !os.SameFile(opened, current) ||
		len(head) != len(job.Worktree.Base) || len(tree) != len(head) ||
		gitCommand(ctx, job.Directory, "--git-dir="+admin, "merge-base", "--is-ancestor", job.Worktree.Base, head).Run() != nil {
		return "", ""
	}
	return head, tree
}

func candidateObjects(job assignment, objects string) []string {
	return []string{"GIT_OBJECT_DIRECTORY=" + objects, "GIT_ALTERNATE_OBJECT_DIRECTORIES=" + strconv.Quote(filepath.Join(job.Worktree.Repository, ".git", "objects"))}
}

func prepareReview(workspace *os.File, dir string, job assignment, cancelled func() bool) (*reviewCopy, error) {
	if !job.valid() {
		return nil, errTestInput
	}
	return prepareBoundExport(workspace, dir, job, cancelled)
}

func prepareBoundExport(workspace *os.File, dir string, job assignment, cancelled func() bool) (*reviewCopy, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	stop := func() bool { return cancelled() || ctx.Err() != nil }
	if !job.privateExport() || !job.validDevelopmentDirectory() ||
		!developmentMountsSafe([]string{job.Directory, filepath.Join(job.Worktree.Repository, ".git")}) {
		return nil, errTestInput
	}
	root := filepath.Join(dir, "review")
	exportRoot := filepath.Join(root, "export")
	r := &reviewCopy{root: root, source: filepath.Join(exportRoot, "candidate"), base: filepath.Join(exportRoot, "base"), scratch: filepath.Join(root, "scratch")}
	if os.Mkdir(root, 0700) != nil {
		return nil, errTestInput
	}
	owner, ok := identity(root)
	if !ok || saveRecord(dir, "review-root.json", owner) != nil || os.Mkdir(exportRoot, 0700) != nil ||
		os.Mkdir(r.source, 0700) != nil || os.Mkdir(r.base, 0700) != nil || os.Mkdir(r.scratch, 0700) != nil {
		return nil, errTestInput
	}
	objects := filepath.Join(root, "objects")
	if os.Mkdir(objects, 0700) != nil {
		return nil, errTestInput
	}
	// Keep even unreachable blobs and trees out of the original object store.
	r.objects = candidateObjects(job, objects)
	if order := job.sealedCandidate(); order != nil {
		if !order.valid(job) || !order.matches(workspace, job.Worktree) {
			return nil, fmt.Errorf("private milestone refs differ from the approved chain: %w", errTestInput)
		}
		last := order.Chain[len(order.Chain)-1]
		r.observed = last.Commit + ":" + last.Tree
		// The sealed target tree includes Roadmapper's generated acceptance export.
		if err := r.export(ctx, job, last.Commit, last.Tree, stop); err != nil {
			return nil, err
		}
		if !order.matches(workspace, job.Worktree) || stop() {
			return nil, fmt.Errorf("private milestone changed during export: %w", errTestInput)
		}
		return r, nil
	}
	admin := filepath.Join(job.Worktree.Repository, ".git", "worktrees", filepath.Base(job.Directory))
	// Never let a replacement .git marker select the repository for a Git
	// command. Read it through the pinned workspace and use the explicit admin.
	git := func(args ...string) *exec.Cmd {
		return gitCommand(ctx, job.Directory, append([]string{"--git-dir=" + admin}, args...)...)
	}
	bound := func() bool {
		opened, openErr := workspace.Stat()
		current, statErr := os.Lstat(job.Directory)
		if openErr != nil || statErr != nil || !os.SameFile(opened, current) {
			return false
		}
		marker, err := openCandidateFile(workspace, ".git")
		if err != nil {
			return false
		}
		defer marker.Close()
		data, err := io.ReadAll(io.LimitReader(marker, 4097))
		return err == nil && len(data) <= 4096 && strings.TrimSuffix(string(data), "\n") == "gitdir: "+admin &&
			gitValue(git, "rev-parse", "--path-format=absolute", "--git-common-dir") == filepath.Join(job.Worktree.Repository, ".git") &&
			gitValue(git, "symbolic-ref", "--quiet", "HEAD") == job.Worktree.branch()
	}
	if !bound() {
		return nil, errTestInput
	}
	head, tree, _, detail := candidateTreesWithObjects(ctx, nil, job.Directory, admin, root, gitAssignment{}, r.objects)
	currentHead := func() bool { return bound() && gitValue(git, "rev-parse", "--verify", "HEAD") == head }
	if detail != "" {
		return nil, fmt.Errorf("candidate export: %s", detail)
	}
	if len(head) != len(job.Worktree.Base) || len(tree) != len(head) || !currentHead() || stop() {
		return nil, fmt.Errorf("candidate tree unavailable or worktree changed: %w", errTestInput)
	}
	if git("merge-base", "--is-ancestor", job.Worktree.Base, head).Run() != nil {
		return nil, fmt.Errorf("bound base is unavailable or not an ancestor of candidate HEAD: %w", errTestInput)
	}
	r.observed = head + ":" + tree
	if job.ExpectedCandidate != "" && job.ExpectedCandidate != r.observed {
		return nil, fmt.Errorf("candidate differs from the bound HEAD:Tree: %w", errTestInput)
	}
	if r.git(ctx, job.Worktree.Repository, "diff-tree", "-r", "--quiet", job.Worktree.Base, tree, "--", exportedRoadmap).Run() != nil {
		return nil, fmt.Errorf("candidate changed the protected roadmap export or Git comparison failed: %w", errTestInput)
	}
	if err := r.export(ctx, job, head, tree, stop); err != nil {
		return nil, err
	}
	if !currentHead() || stop() {
		return nil, fmt.Errorf("worktree identity changed or REVIEW preparation was interrupted: %w", errTestInput)
	}
	return r, nil
}

// The private review root owns the export, scratch and supervisor state. A
// replacement service may reclaim only its own job after proof of interruption.
func cleanupReview(dir string) error {
	root := filepath.Join(dir, "review")
	if missing(root) {
		return nil
	}
	var expected fileIdentity
	current, ok := identity(root)
	if !ok || loadRecord(dir, "review-root.json", &expected) != nil || current != expected || !developmentMountsSafe([]string{dir}) {
		return errTestInput
	}
	return removeReviewTree(root)
}

// Only called with a result after the executor and descendants have ended,
// or when preparation failed before execution.
func finishReviewExport(dir string, result *jobResult, process *os.ProcessState) {
	if cleanupReview(dir) == nil {
		return
	}
	diagnostic := reviewDiagnostic{Source: "exports", Kind: "cleanup", Reason: "export_cleanup", Exit: 125}
	diagnostic.setProcessStatus(process)
	result.ReviewDiagnostics = appendReviewDiagnostic(result.ReviewDiagnostics, diagnostic)
	result.Result, result.ReviewCandidate, result.StrictReview, result.PackageCommands = "", "", nil, nil
	if result.ExitCode != nil {
		result.ExitCode = &diagnostic.Exit
		if result.Failure != nil && *result.Failure == "codex_protocol_error" {
			result.Failure = nil // The protocol failure is valid only with exit 0.
		}
	}
}

func recoverReviewExportCleanup(dir string) {
	if missing(filepath.Join(dir, "review")) {
		return
	}
	var result jobResult
	if loadRecord(dir, "result.json", &result) != nil {
		return
	}
	for _, diagnostic := range result.ReviewDiagnostics {
		if diagnostic.Reason == "export_cleanup" {
			// A terminal result with this receipt proves execution has ended.
			// Retain the receipt even if cleanup succeeds on recovery.
			if cleanupReview(dir) != nil {
				log.Print("Private REVIEW export cleanup remains unresolved")
			}
			return
		}
	}
}

func removeReviewTree(root string) error {
	if err := os.RemoveAll(root); err != nil {
		// Installer outputs may have read-only directories. Only restore directory
		// access after confirmed process exit. Never chmod a file or follow a link.
		err = filepath.WalkDir(root, func(path string, d os.DirEntry, err error) error {
			if err != nil || !d.IsDir() {
				return err
			}
			return os.Chmod(path, 0700)
		})
		if err != nil {
			return err
		}
		return os.RemoveAll(root)
	}
	return nil
}
func recordReviewPreparation(dir string) bool {
	var launch string
	if !missing(filepath.Join(dir, "review")) || loadRecord(dir, "launch.json", &launch) != nil {
		return false
	}
	p := executionProcess{BootID: bootID(), Launch: launch, StartedAt: stamp(), Supervisor: identifyProcess(os.Getpid()), Group: serviceGroup()}
	return p.supervisorValid(launch, p.StartedAt) && saveRecord(dir, "review-preparation.json", p) == nil
}
func recoverReviewPreparation(dir, launch, boot string, group *controlGroup) {
	var p executionProcess
	var order assignment
	if loadRecord(dir, "order.json", &order) != nil || !order.privateExport() || order.ID != filepath.Base(dir) ||
		loadRecord(dir, "review-preparation.json", &p) != nil || !p.supervisorValid(launch, p.StartedAt) || !uuidPattern.MatchString(boot) {
		return
	}
	if p.BootID == boot && (p.Group == nil || group == nil || p.Group.Path != group.Path || p.Group.Device != group.Device ||
		p.Group.Inode == 0 || p.Group.Inode == group.Inode || !p.Supervisor.gone()) {
		return
	}
	if !missing(filepath.Join(dir, "start.json")) || !missing(filepath.Join(dir, "result.json")) || cleanupReview(dir) != nil {
		return
	}
	if order.Test != nil && saveRecord(dir, "test-result.json", "execution_interrupted") != nil {
		return
	}
	result := jobFailure("sandbox_start_failed")
	zero := 0
	result.OutputCount = &zero
	_ = saveRecord(dir, "result.json", result)
}

// Observe original directories from before CLI preflight until every child
// has exited. A final digest alone misses temporary replacements and new tests.
type reviewWatch struct {
	fd      int
	outputs map[string]bool
	root    int
	paths   map[int]string
}

const reviewDirectoryEvents = syscall.IN_CREATE | syscall.IN_DELETE | syscall.IN_MOVED_FROM | syscall.IN_MOVED_TO | syscall.IN_DELETE_SELF | syscall.IN_MOVE_SELF | syscall.IN_ATTRIB | syscall.IN_MODIFY | syscall.IN_CLOSE_WRITE | syscall.IN_ONLYDIR | syscall.IN_DONT_FOLLOW

func newReviewWatch() (*reviewWatch, error) {
	fd, err := syscall.InotifyInit1(syscall.IN_NONBLOCK | syscall.IN_CLOEXEC)
	if err != nil {
		return nil, err
	}
	return &reviewWatch{fd: fd, paths: map[int]string{}, outputs: map[string]bool{}}, nil
}

func (w *reviewWatch) add(path, relative string, mask uint32) (int, error) {
	id, err := syscall.InotifyAddWatch(w.fd, path, mask)
	if err == nil {
		w.paths[id] = relative
	}
	return id, err
}

func (w *reviewWatch) addTree(root, prefix string) error {
	return filepath.WalkDir(root, func(path string, d os.DirEntry, err error) error {
		if err != nil || !d.IsDir() {
			return err
		}
		relative, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		id, err := w.add(path, filepath.Join(prefix, relative), reviewDirectoryEvents)
		if err != nil {
			return &os.PathError{Op: "inotify_add_watch", Path: path, Err: err}
		}
		if path == root {
			w.root = id
		}
		return nil
	})
}

func reviewWatchPath(root, fallback string, err error) string {
	var pathErr *os.PathError
	if errors.As(err, &pathErr) {
		if relative, relErr := filepath.Rel(root, pathErr.Path); relErr == nil {
			return safeReviewPath(relative)
		}
	}
	return safeReviewPath(fallback)
}

func (r *reviewCopy) watch() (*reviewWatch, error) {
	w, err := newReviewWatch()
	fail := func(reason, path string, err error) (*reviewWatch, error) {
		if w != nil {
			syscall.Close(w.fd)
		}
		r.recordDiagnostic(reviewDiagnostic{Source: "exports", Kind: "integrity", Reason: reason, Path: safeReviewPath(path), Exit: 125})
		return nil, err
	}
	if err != nil {
		return fail("monitor_setup", "", err)
	}
	exportRoot := filepath.Dir(r.source)
	if _, err := w.add(exportRoot, ".", reviewDirectoryEvents); err != nil {
		return fail("monitor_setup", ".", err)
	}
	if _, err := w.add(comparisonPath(r.source), "comparison.json", syscall.IN_DONT_FOLLOW|syscall.IN_MOVE_SELF|syscall.IN_DELETE_SELF|syscall.IN_ATTRIB|syscall.IN_MODIFY|syscall.IN_CLOSE_WRITE); err != nil {
		return fail("monitor_setup", "comparison.json", err)
	}
	for role := range r.exportTrees() {
		root := filepath.Join(exportRoot, role)
		if err := w.addTree(root, role); err != nil {
			return fail("monitor_setup", reviewWatchPath(exportRoot, role, err), err)
		}
	}
	if !r.validComparison() {
		return fail("export_binding", "", errTestInput)
	}
	return w, nil
}

func (w *reviewWatch) verify(log io.Writer) bool {
	issue := w.drain(log)
	if issue != nil {
		fmt.Fprintf(log, "REVIEW %s %s at %q.\n", issue.Reason, issue.Event, issue.Path)
	}
	return issue == nil
}

func (w *reviewWatch) drain(log io.Writer) *reviewDiagnostic {
	var first *reviewDiagnostic
	var buf [65536]byte
	// Bound a single drain even if writers can fill the queue faster than we read.
	for range 256 {
		n, err := syscall.Read(w.fd, buf[:])
		switch {
		case errors.Is(err, syscall.EAGAIN):
			return first
		case errors.Is(err, syscall.EINTR):
			continue
		case err != nil || n == 0:
			return &reviewDiagnostic{Kind: "integrity", Reason: "monitor_read"}
		}
		for data := buf[:n]; len(data) > 0; {
			if len(data) < syscall.SizeofInotifyEvent {
				return &reviewDiagnostic{Kind: "integrity", Reason: "monitor_read"}
			}
			id := int(int32(binary.NativeEndian.Uint32(data)))
			mask := binary.NativeEndian.Uint32(data[4:])
			length := binary.NativeEndian.Uint32(data[12:])
			if length > uint32(len(data)-syscall.SizeofInotifyEvent) {
				return &reviewDiagnostic{Kind: "integrity", Reason: "monitor_read"}
			}
			size := syscall.SizeofInotifyEvent + int(length)
			name := strings.TrimRight(string(data[syscall.SizeofInotifyEvent:size]), "\x00")
			data = data[size:]
			if mask&syscall.IN_Q_OVERFLOW != 0 {
				first = &reviewDiagnostic{Kind: "integrity", Reason: "monitor_overflow", Event: "IN_Q_OVERFLOW"}
				continue
			}
			dir, known := w.paths[id]
			if !known || mask&(syscall.IN_UNMOUNT|syscall.IN_IGNORED) != 0 {
				if first == nil {
					first = &reviewDiagnostic{Kind: "integrity", Reason: "monitor_lost", Path: safeReviewPath(dir), Event: reviewEvent(mask)}
				}
				continue
			}
			if id == w.root && mask&syscall.IN_ISDIR != 0 && w.outputs[name] {
				if log != nil {
					fmt.Fprintf(log, "REVIEW generated directory %q (%s).\n", name, reviewEvent(mask))
				}
				continue
			}
			if first == nil {
				first = &reviewDiagnostic{Kind: "integrity", Reason: "source_event",
					Path: safeReviewPath(filepath.Join(dir, name)), Event: reviewEvent(mask)}
			}
		}
	}
	return &reviewDiagnostic{Kind: "integrity", Reason: "monitor_read"}
}

func (r *reviewCopy) verifyExportWatch(watch *reviewWatch, process *os.ProcessState) bool {
	issue := watch.drain(nil)
	if issue == nil {
		return true
	}
	r.recordExportIntegrity(*issue, process)
	return false
}

func (r *reviewCopy) verifyExportBinding(watch *reviewWatch, process *os.ProcessState, stop func() bool) bool {
	if !r.verifyExportWatch(watch, process) {
		return false
	}
	if r.unchanged(stop) {
		return r.verifyExportWatch(watch, process)
	}
	if !r.testChanged {
		r.recordExportIntegrity(reviewDiagnostic{Kind: "integrity", Reason: "export_binding"}, process)
	}
	return false
}

func (r *reviewCopy) recordExportIntegrity(issue reviewDiagnostic, process *os.ProcessState) {
	issue.Source, issue.Exit = "exports", 125
	issue.setProcessStatus(process)
	r.recordDiagnostic(issue)
	r.testChanged = true
}
