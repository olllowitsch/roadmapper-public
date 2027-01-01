package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha1"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"hash"
	"io"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"unicode"
	"unicode/utf8"
)

const (
	comparisonLimit = 32 << 20
	reviewBlobLimit = 2 << 30 // per exported tree and per private test copy
)

func comparisonPath(source string) string {
	return filepath.Join(filepath.Dir(source), "comparison.json")
}

type reviewEntry struct {
	Mode string `json:"mode"`
	OID  string `json:"oid"`
}
type reviewChange struct {
	Path      string       `json:"path"`
	Status    string       `json:"status"`
	Base      *reviewEntry `json:"base"`
	Candidate *reviewEntry `json:"candidate"`
	BaseBytes *[]byte      `json:"base_base64,omitempty"`
}
type reviewComparison struct {
	Exports  *exportProof   `json:"acceptance_exports,omitempty"`
	Version  int            `json:"version"`
	Run      string         `json:"milestone_run_id,omitempty"`
	Revision string         `json:"revision,omitempty"`
	Base     string         `json:"base_commit"`
	BaseTree string         `json:"base_tree"`
	Head     string         `json:"candidate_head"`
	Tree     string         `json:"candidate_tree"`
	Paths    []reviewChange `json:"paths"`
}

// One synchronous request at a time. Verify even commit and directory bytes
// before trusting an edge in the graph. Never request parents or resolve refs.
type reviewBatch struct {
	in       io.Writer
	out      *bufio.Reader
	stop     func() bool
	width    int
	metadata int64
}

func (b *reviewBatch) read(oid, kind string, budget *int64, dest io.Writer) error {
	if b.stop() || len(oid) != b.width || !commitPattern.MatchString(oid) {
		return errTestInput
	}
	if _, err := io.WriteString(b.in, oid+"\n"); err != nil {
		return err
	}
	line, err := b.out.ReadSlice('\n')
	sizeText, ok := strings.CutPrefix(strings.TrimSuffix(string(line), "\n"), oid+" "+kind+" ")
	size, parse := strconv.ParseInt(sizeText, 10, 64)
	if err != nil || !ok || parse != nil || size < 0 {
		return fmt.Errorf("unavailable or invalid Git %s object: %w", kind, errTestInput)
	}
	if size > *budget {
		return fmt.Errorf("Git %s byte budget exceeded: %w", kind, errTestInput)
	}
	*budget -= size
	var h hash.Hash = sha1.New()
	if b.width == 64 {
		h = sha256.New()
	}
	fmt.Fprintf(h, "%s %d\x00", kind, size)
	if _, err = io.CopyN(io.MultiWriter(dest, h), testCopyReader{b.out, b.stop}, size); err != nil {
		return err
	}
	sep, err := b.out.ReadByte()
	if err != nil || sep != '\n' || hex.EncodeToString(h.Sum(nil)) != oid {
		return fmt.Errorf("Git %s object integrity check failed: %w", kind, errTestInput)
	}
	return nil
}

func (b *reviewBatch) commitTree(oid string) (string, error) {
	var data bytes.Buffer
	limit := int64(4 << 20)
	if err := b.read(oid, "commit", &limit, &data); err != nil {
		return "", err
	}
	line, _, ok := strings.Cut(data.String(), "\n")
	tree := strings.TrimPrefix(line, "tree ")
	if !ok || tree == line || len(tree) != b.width || !commitPattern.MatchString(tree) {
		return "", errTestInput
	}
	return tree, nil
}

func unsafeReviewName(name string) bool {
	switch strings.ToLower(name) {
	case "", ".", "..", ".git", ".netrc", ".npmrc", ".git-credentials", ".gitconfig", ".pgpass":
		return true
	}
	return !utf8.ValidString(name) || strings.ContainsAny(name, "/\\") || strings.IndexFunc(name, unicode.IsControl) >= 0
}

func (b *reviewBatch) walk(tree, prefix string, entries map[string]*reviewEntry) error {
	var raw bytes.Buffer
	if err := b.read(tree, "tree", &b.metadata, &raw); err != nil {
		return err
	}
	if prefix != "" && raw.Len() == 0 {
		return errTestInput
	}
	previous := ""
	for raw.Len() > 0 {
		mode, err := raw.ReadString(' ')
		if err != nil {
			return errTestInput
		}
		mode = strings.TrimSuffix(mode, " ")
		name, err := raw.ReadString(0)
		if err != nil || raw.Len() < b.width/2 {
			return errTestInput
		}
		name = strings.TrimSuffix(name, "\x00")
		path := prefix + name
		oid := hex.EncodeToString(raw.Next(b.width / 2))
		dir := mode == "40000"
		// Git sorts a tree as though its name ended in a slash.
		key := name
		if dir {
			key += "/"
		}
		if key <= previous {
			return errTestInput
		}
		previous = key
		b.metadata -= int64(len(path))
		if b.metadata < 0 || len(entries) >= 100000 || len(path) > 4095 || len(name) > 255 || strings.Count(path, "/") > 128 {
			return fmt.Errorf("Git tree metadata, path or entry limit exceeded: %w", errTestInput)
		}
		if unsafeReviewName(name) || strings.EqualFold(path, "comparison.json") ||
			entries[path] != nil || (!dir && mode != "100644" && mode != "100755") ||
			protectedCandidatePath(path, func() bool { return !dir }) {
			return fmt.Errorf("unsupported Git tree entry %q (mode %q): %w", path, mode, errTestInput)
		}
		if dir {
			mode = "040000"
		}
		entries[path] = &reviewEntry{mode, oid}
		if dir {
			if err := b.walk(oid, path+"/", entries); err != nil {
				return err
			}
		}
	}
	return nil
}

func changeStatus(old, next *reviewEntry) string {
	switch {
	case old == nil:
		return "added"
	case next == nil:
		return "deleted"
	case (old.Mode == "040000") != (next.Mode == "040000"):
		return "type"
	case old.Mode != next.Mode && old.OID != next.OID:
		return "modified+mode"
	case old.Mode != next.Mode:
		return "mode"
	case old.OID != next.OID:
		return "modified"
	default:
		return "unchanged"
	}
}

func (r *reviewCopy) withGitObjects(ctx context.Context, job assignment, tree string, stop func() bool, read func(*reviewBatch) error) error {
	cmd := r.git(ctx, job.Worktree.Repository, "cat-file", "--batch")
	in, err := cmd.StdinPipe()
	if err != nil {
		return err
	}
	out, err := cmd.StdoutPipe()
	if err != nil || cmd.Start() != nil {
		return errTestInput
	}
	defer func() {
		if cmd.ProcessState == nil {
			cmd.Process.Kill()
			cmd.Wait()
		}
	}()
	b := reviewBatch{in, bufio.NewReader(out), stop, len(tree), comparisonLimit}
	if err := read(&b); err != nil {
		return err
	}
	if in.Close() != nil || cmd.Wait() != nil || stop() {
		return errTestInput
	}
	return nil
}

// Export only the private index tree. In particular do not use git archive
// (export-ignore / export-subst) or a checkout with smudge filters.
func (r *reviewCopy) exportCode(ctx context.Context, job assignment, tree string, root *os.File) error {
	return r.withGitObjects(ctx, job, tree, func() bool { return ctx.Err() != nil }, func(b *reviewBatch) error {
		entries := map[string]*reviewEntry{}
		if err := b.walk(tree, "", entries); err != nil {
			return err
		}
		budget := int64(reviewBlobLimit)
		for path, entry := range entries {
			if path == "node_modules" {
				return errTestInput
			}
			if entry.Mode != "040000" {
				if _, err := b.exportBlob(root, path, entry, &budget, nil); err != nil {
					return err
				}
			}
		}
		return nil
	})
}

func (r *reviewCopy) export(ctx context.Context, job assignment, head, tree string, stop func() bool) error {
	var manifest reviewComparison
	err := r.withGitObjects(ctx, job, tree, stop, func(b *reviewBatch) error {
		if err := r.exportComparison(job, head, tree, b, &manifest); err != nil {
			return err
		}
		if order := job.MilestoneReview; order != nil {
			if err := b.acceptanceProof(job, &manifest); err != nil {
				return err
			}
			return r.exportCheckpoints(b, order.Chain[:len(order.Chain)-1])
		}
		return nil
	})
	if err != nil {
		return err
	}
	data, err := json.Marshal(manifest)
	if err != nil || len(data) > comparisonLimit {
		return errTestInput
	}
	file, err := os.OpenFile(comparisonPath(r.source), os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0400)
	if err != nil {
		return err
	}
	_, err = file.Write(data)
	if file.Close() != nil || err != nil {
		return errTestInput
	}
	r.acceptanceVerified = manifest.Exports != nil
	r.comparisonHash = fmt.Sprintf("%x", sha256.Sum256(data))
	if !r.validComparison() || stop() {
		return errTestInput
	}
	return nil
}

// All intermediate trees share one additional blob, metadata and entry
// budget. Reuse the same verified cat-file stream and raw blob exporter.
func (r *reviewCopy) exportCheckpoints(b *reviewBatch, chain []batchCommit) error {
	b.metadata = comparisonLimit
	budget, remaining := int64(reviewBlobLimit), 100000
	r.checkpoints = make(map[string]map[string]reviewFile, len(chain))
	for i, entry := range chain {
		tree, err := b.commitTree(entry.Commit)
		if err != nil || tree != entry.Tree {
			return errTestInput
		}
		entries := map[string]*reviewEntry{}
		if err = b.walk(tree, "", entries); err != nil {
			return err
		}
		remaining -= len(entries)
		if remaining < 0 {
			return fmt.Errorf("milestone export entry limit exceeded: %w", errTestInput)
		}
		role := checkpointRole(i)
		path := filepath.Join(filepath.Dir(r.source), role)
		if err = os.Mkdir(path, 0700); err != nil {
			return err
		}
		root, err := os.Open(path)
		if err != nil {
			return err
		}
		files := map[string]reviewFile{}
		for name, item := range entries {
			if item.Mode == "040000" {
				continue
			}
			files[name], err = b.exportBlob(root, name, item, &budget, nil)
			if err != nil {
				break
			}
		}
		if root.Close() != nil || err != nil {
			return fmt.Errorf("milestone export %s failed: %w", role, errTestInput)
		}
		r.checkpoints[role] = files
	}
	return nil
}

func (r *reviewCopy) exportComparison(job assignment, head, tree string, b *reviewBatch, manifest *reviewComparison) error {
	base := job.Worktree.Base
	baseTree, err := b.commitTree(base)
	if err != nil {
		return fmt.Errorf("base commit: %w", err)
	}
	r.baseTree = baseTree
	if head != base {
		if actual, err := b.commitTree(head); err != nil || job.sealedCandidate() != nil && actual != tree {
			return errTestInput
		}
	}
	old, next := map[string]*reviewEntry{}, map[string]*reviewEntry{}
	if err = b.walk(baseTree, "", old); err != nil {
		return fmt.Errorf("base tree: %w", err)
	}
	if err = b.walk(tree, "", next); err != nil {
		return fmt.Errorf("candidate tree: %w", err)
	}
	paths := maps.Clone(old)
	maps.Copy(paths, next)
	*manifest = reviewComparison{Version: 1, Run: job.Worktree.Run, Revision: job.Worktree.Revision, Base: base, BaseTree: baseTree, Head: head, Tree: tree, Paths: []reviewChange{}}
	header, err := json.Marshal(manifest)
	if err != nil {
		return err
	}
	remaining := comparisonLimit - len(header)
	root, err := os.Open(r.source)
	if err != nil {
		return err
	}
	defer root.Close()
	baseRoot, err := os.Open(r.base)
	if err != nil {
		return err
	}
	defer baseRoot.Close()
	r.files, r.baseFiles = map[string]reviewFile{}, map[string]reviewFile{}
	candidateBudget, baseBudget := int64(reviewBlobLimit), int64(reviewBlobLimit)
	previewBudget := 2 << 20
	for _, path := range slices.Sorted(maps.Keys(paths)) {
		a, c := old[path], next[path]
		change := reviewChange{path, changeStatus(a, c), a, c, nil}
		if c != nil && c.Mode != "040000" {
			r.files[path], err = b.exportBlob(root, path, c, &candidateBudget, nil)
			if err != nil {
				return fmt.Errorf("candidate export at %q: %w", path, err)
			}
		}
		if a != nil && a.Mode != "040000" {
			var preview bytes.Buffer
			var writer io.Writer
			if c == nil || c.OID != a.OID {
				writer = &limitedPreview{&preview}
			}
			before := baseBudget
			r.baseFiles[path], err = b.exportBlob(baseRoot, path, a, &baseBudget, writer)
			if err != nil {
				return fmt.Errorf("base export at %q: %w", path, err)
			}
			if writer != nil && before-baseBudget == int64(preview.Len()) && preview.Len() <= previewBudget {
				data := append([]byte{}, preview.Bytes()...)
				change.BaseBytes = &data
				previewBudget -= len(data)
			}
		}
		if job.Session != nil && job.Session.Extended && change.Status != "unchanged" &&
			((c != nil && c.Mode != "040000") || (a != nil && a.Mode != "040000")) {
			r.changed = append(r.changed, path)
		}
		if err := manifest.appendChange(change, &remaining); err != nil {
			return fmt.Errorf("comparison JSON byte budget exceeded: %w", err)
		}
	}
	return nil
}

func (b *reviewBatch) exportBlob(root *os.File, name string, entry *reviewEntry, budget *int64, preview io.Writer) (reviewFile, error) {
	executable := entry.Mode == "100755"
	err := writeReviewFile(root.Name(), name, executable, func(file io.Writer) error {
		if preview != nil {
			file = io.MultiWriter(file, preview)
		}
		return b.read(entry.OID, "blob", budget, file)
	})
	if err != nil {
		return reviewFile{}, err
	}
	got, err := inspectReviewFile(root, name, entry.OID, b.stop)
	if err != nil || got.oid != entry.OID || got.executable != executable {
		return reviewFile{}, fmt.Errorf("materialized blob integrity check failed: %w", errTestInput)
	}
	return got, nil
}

func writeReviewFile(root, name string, executable bool, write func(io.Writer) error) error {
	dest := filepath.Join(root, name)
	if err := os.MkdirAll(filepath.Dir(dest), 0700); err != nil {
		return err
	}
	mode := os.FileMode(0600)
	if executable {
		mode = 0700
	}
	file, err := os.OpenFile(dest, os.O_CREATE|os.O_EXCL|os.O_WRONLY, mode)
	if err != nil {
		return err
	}
	err = write(file)
	closeErr := file.Close()
	if err != nil {
		return err
	}
	return closeErr
}

// Account for JSON escaping and base64 expansion before retaining a row.
func (m *reviewComparison) appendChange(change reviewChange, remaining *int) error {
	data, err := json.Marshal(change)
	if len(m.Paths) > 0 {
		*remaining -= 1
	}
	if err != nil || len(data) > *remaining {
		return errTestInput
	}
	*remaining -= len(data)
	m.Paths = append(m.Paths, change)
	return nil
}

type limitedPreview struct{ buf *bytes.Buffer }

func (p *limitedPreview) Write(data []byte) (int, error) {
	p.buf.Write(data[:min(len(data), 65536-p.buf.Len())])
	return len(data), nil
}

func (r *reviewCopy) validComparison() bool {
	private, err := os.Open(r.root)
	if err != nil {
		return false
	}
	defer private.Close()
	root, err := openTestChild(private, "export", testMount(private), true)
	if err != nil {
		return false
	}
	defer root.Close()
	trees := r.exportTrees()
	names, err := root.Readdirnames(len(trees) + 2)
	if err != nil || len(names) != len(trees)+1 || !slices.Contains(names, "comparison.json") {
		return false
	}
	for name := range trees {
		source, err := openTestChild(root, name, testMount(root), true)
		if err != nil {
			return false
		}
		source.Close()
	}
	f, err := openCandidateFile(root, "comparison.json")
	if err != nil {
		return false
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || info.Mode() != 0400 || info.Size() > comparisonLimit {
		return false
	}
	h := sha256.New()
	n, err := io.Copy(h, io.LimitReader(f, comparisonLimit+1))
	return err == nil && n == info.Size() && hex.EncodeToString(h.Sum(nil)) == r.comparisonHash
}

// Compare the working leaves with the private index, not with the old index
// layout. Only cached entries may disappear or become directories.
type reviewWorkingFile struct {
	mode    string
	inode   uint64
	changed syscall.Timespec
}

type reviewWorkingSet struct {
	files       map[string]reviewWorkingFile
	directories map[string]reviewWorkingFile
}

func reviewWorkingFiles(path string, paths []byte, index string) *reviewWorkingSet {
	fd, err := syscall.Open(path, openPath|syscall.O_NOFOLLOW|syscall.O_DIRECTORY|syscall.O_CLOEXEC, 0)
	if err != nil {
		return nil
	}
	root := os.NewFile(uintptr(fd), path)
	defer root.Close()
	mount := testMount(root)
	info, err := root.Stat()
	if err != nil || mount == "" {
		return nil
	}
	stat := info.Sys().(*syscall.Stat_t)
	dirs := map[string]reviewWorkingFile{"": {"040000", stat.Ino, stat.Ctim}}
	cached := make(map[string]bool)
	for entry := range strings.SplitSeq(index, "\x00") {
		if _, name, ok := strings.Cut(entry, "\t"); ok {
			cached[name] = true
		}
	}
	files := make(map[string]reviewWorkingFile)
	replacements := make(map[string]bool)
	for name := range strings.SplitSeq(string(paths), "\x00") {
		if name == "" {
			continue
		}
		if len(name) > 4095 || strings.Count(name, "/") > 128 || protectedCandidatePath(name, func() bool { return true }) {
			return nil
		}
		parent := root
		parts := strings.Split(name, "/")
		if slices.ContainsFunc(parts, unsafeReviewName) || strings.EqualFold(parts[0], "comparison.json") {
			return nil
		}
		for i, part := range parts {
			fd, err := syscall.Openat(int(parent.Fd()), part, openPath|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
			if parent != root {
				parent.Close()
			}
			if err == syscall.ENOENT && cached[name] {
				break
			}
			if err != nil {
				return nil
			}
			child := os.NewFile(uintptr(fd), part)
			info, err := child.Stat()
			prefix := strings.Join(parts[:i+1], "/")
			if err != nil || testMount(child) != mount || protectedCandidatePath(prefix, info.Mode().IsRegular) {
				child.Close()
				return nil
			}
			last := i == len(parts)-1
			stat := info.Sys().(*syscall.Stat_t)
			if info.IsDir() {
				dir := reviewWorkingFile{"040000", stat.Ino, stat.Ctim}
				if previous, ok := dirs[prefix]; ok && previous != dir {
					child.Close()
					return nil
				}
				dirs[prefix] = dir
				if !last {
					parent = child
					continue
				}
				child.Close()
				if !cached[name] {
					return nil
				}
				break
			}
			child.Close()
			if !info.Mode().IsRegular() || stat.Nlink != 1 {
				return nil
			}
			if !last {
				// Never follow a non-directory ancestor. Its own entry must
				// independently appear in the new candidate.
				if !cached[name] {
					return nil
				}
				replacements[prefix] = true
				break
			}
			mode := "100644"
			if info.Mode()&0100 != 0 {
				mode = "100755"
			}
			files[name] = reviewWorkingFile{mode, stat.Ino, stat.Ctim}
		}
	}
	for name := range replacements {
		if _, ok := files[name]; !ok {
			return nil
		}
	}
	return &reviewWorkingSet{files, dirs}
}

func (before *reviewWorkingSet) matches(after *reviewWorkingSet) bool {
	return after != nil && maps.Equal(before.files, after.files) && maps.Equal(before.directories, after.directories)
}
