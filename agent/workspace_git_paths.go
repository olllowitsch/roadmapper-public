package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"syscall"
)

func sameGitEntry(expected, actual os.FileInfo) bool {
	return os.SameFile(expected, actual) && expected.Mode() == actual.Mode() &&
		expected.Size() == actual.Size() && expected.ModTime().Equal(actual.ModTime()) &&
		expected.Sys().(*syscall.Stat_t).Ctim == actual.Sys().(*syscall.Stat_t).Ctim
}

func gitEntryMatches(parent *os.File, name string, expected os.FileInfo) bool {
	file, err := pinChild(parent, name)
	if err != nil {
		return false
	}
	defer file.Close()
	info, err := file.Stat()
	return err == nil && sameGitEntry(expected, info)
}

func readPinnedGitFile(pinned *os.File, expected os.FileInfo, limit int64) ([]byte, bool) {
	if !expected.Mode().IsRegular() || expected.Size() > limit {
		return nil, false
	}
	// Reopen the pinned inode for I/O, never a name from the checkout.
	file, err := os.Open(descriptorPath(pinned))
	if err != nil {
		return nil, false
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, limit+1))
	info, statErr := file.Stat()
	return data, err == nil && statErr == nil && int64(len(data)) == expected.Size() &&
		sameGitEntry(expected, info) && !bytes.ContainsRune(data, 0)
}

const (
	workspaceGitEntryLimit = 200_000
	workspaceGitDepthLimit = 64
	workspaceGitReadBatch  = 128
)

// Timestamps can coincide even after an in-place rewrite and Chtimes.
// Stream only the pinned regular file, bounded by its scanned size and the
// workspace check deadline. Binary Git objects must be compared byte-for-byte.
func gitFileDigest(ctx context.Context, pinned *os.File, expected os.FileInfo) ([sha256.Size]byte, bool) {
	var digest [sha256.Size]byte
	file, err := os.Open(descriptorPath(pinned))
	if err != nil {
		return digest, false
	}
	defer file.Close()
	hash := sha256.New()
	var buf [32768]byte
	for remaining := expected.Size(); remaining > 0; {
		if ctx.Err() != nil {
			return digest, false
		}
		n, err := file.Read(buf[:min(remaining, int64(len(buf)))])
		if err != nil || n == 0 {
			return digest, false
		}
		hash.Write(buf[:n])
		remaining -= int64(n)
	}
	info, err := file.Stat()
	hash.Sum(digest[:0])
	return digest, err == nil && sameGitEntry(expected, info) && ctx.Err() == nil
}

type workspaceGitTreeEntry struct {
	digest   [sha256.Size]byte
	name     string
	info     os.FileInfo
	children []workspaceGitTreeEntry
}

func readWorkspaceGitNames(ctx context.Context, directory *os.File, limit int) ([]string, bool) {
	reader, err := os.Open(descriptorPath(directory))
	if err != nil {
		return nil, false
	}
	defer reader.Close()
	var names []string
	for {
		if ctx.Err() != nil {
			return nil, false
		}
		batch, err := reader.Readdirnames(min(workspaceGitReadBatch, limit-len(names)+1))
		if len(names)+len(batch) > limit {
			return nil, false
		}
		names = append(names, batch...)
		if errors.Is(err, io.EOF) {
			sort.Strings(names)
			return names, ctx.Err() == nil
		}
		if err != nil {
			return nil, false
		}
	}
}

func readWorkspaceGitDirectory(ctx context.Context, directory *os.File, expected os.FileInfo, relative string, depth int, remaining *int) ([]workspaceGitTreeEntry, bool) {
	if ctx.Err() != nil || depth > workspaceGitDepthLimit {
		return nil, false
	}
	names, ok := readWorkspaceGitNames(ctx, directory, *remaining)
	if !ok {
		return nil, false
	}
	*remaining -= len(names)
	entries := make([]workspaceGitTreeEntry, 0, len(names))
	for _, name := range names {
		if ctx.Err() != nil {
			return nil, false
		}
		path := filepath.Join(relative, name)
		switch path {
		case "commondir", "gitdir", "config.worktree", "objects/info/alternates", "objects/info/http-alternates", "reftable":
			return nil, false
		}
		child, err := pinChild(directory, name)
		if err != nil {
			return nil, false
		}
		info, err := child.Stat()
		entry := workspaceGitTreeEntry{name: name, info: info}
		safe := err == nil && info.Mode().IsRegular()
		if safe {
			entry.digest, safe = gitFileDigest(ctx, child, info)
		} else if err == nil && info.IsDir() {
			entry.children, safe = readWorkspaceGitDirectory(ctx, child, info, path, depth+1, remaining)
		}
		child.Close()
		if !safe {
			return nil, false
		}
		entries = append(entries, entry)
	}
	current, err := directory.Stat()
	return entries, err == nil && sameGitEntry(expected, current)
}

// Keep stamps for the entire tree and reopen children relative to verified
// parents during revalidation. Only descriptors on the current path stay open.
func (entry workspaceGitTreeEntry) matches(ctx context.Context, file *os.File) bool {
	if ctx.Err() != nil {
		return false
	}
	info, err := file.Stat()
	if err != nil || !sameGitEntry(entry.info, info) {
		return false
	}
	if !entry.info.IsDir() {
		digest, ok := gitFileDigest(ctx, file, entry.info)
		return ok && digest == entry.digest
	}
	// Compare the names as well as the stamps, so even a new entry with
	// indistinguishable directory timestamps invalidates the first scan.
	names, ok := readWorkspaceGitNames(ctx, file, len(entry.children))
	if !ok || len(names) != len(entry.children) {
		return false
	}
	for i, expected := range entry.children {
		if names[i] != expected.name {
			return false
		}
		child, err := pinChild(file, expected.name)
		if err != nil {
			return false
		}
		matches := expected.matches(ctx, child)
		child.Close()
		if !matches {
			return false
		}
	}
	// Catch changes to this directory while verifying its children.
	info, err = file.Stat()
	return err == nil && sameGitEntry(entry.info, info)
}

// Git parses bounded bytes from stdin with repository discovery and includes
// disabled. It receives no checkout paths or descriptors.
func workspaceGitHashLength(ctx context.Context, config []byte) int {
	args := []string{"--git-dir=/dev/null", "config", "--file", "-", "--no-includes"}
	command := gitCommand(ctx, "/", append(args, "--null", "--list")...)
	command.Stdin = bytes.NewReader(config)
	output, err := command.Output()
	if err != nil {
		return 0
	}
	var version, format string
	var bareOptions int
	for record := range strings.SplitSeq(string(output), "\x00") {
		key, value, explicit := strings.Cut(record, "\n")
		switch key {
		case "core.bare":
			bareOptions++
		case "core.repositoryformatversion":
			if version != "" || !explicit || (value != "0" && value != "1") {
				return 0
			}
			version = value
		case "extensions.objectformat":
			if format != "" || !explicit || (value != "sha1" && value != "sha256") {
				return 0
			}
			format = value
		default:
			if key == "core.worktree" || strings.HasPrefix(key, "extensions.") || strings.HasPrefix(key, "include.") ||
				strings.HasPrefix(key, "includeif.") || strings.HasPrefix(key, "filter.") || strings.HasSuffix(key, ".promisor") {
				return 0
			}
		}
	}
	if bareOptions > 0 {
		// In Git, an explicit empty assignment is false and an implicit
		// assignment is true. Ask Git to canonicalize every occurrence.
		bare := gitCommand(ctx, "/", append(args, "--type=bool", "--get-all", "core.bare")...)
		bare.Stdin = bytes.NewReader(config)
		values, err := bare.Output()
		if err != nil || !bytes.Equal(values, bytes.Repeat([]byte("false\n"), bareOptions)) {
			return 0
		}
	}
	if format != "" && version != "1" {
		return 0
	}
	if format == "sha256" {
		return 64
	}
	return 40
}

func validWorkspaceGitHead(ctx context.Context, content []byte, hashLength int) bool {
	head := strings.TrimSuffix(string(content), "\n")
	if ref, ok := strings.CutPrefix(head, "ref: "); ok {
		return strings.HasPrefix(ref, "refs/") &&
			gitCommand(ctx, "/", "--git-dir=/dev/null", "check-ref-format", ref).Run() == nil
	}
	return len(head) == hashLength && commitPattern.MatchString(head) && strings.Trim(head, "0") != ""
}

type workspaceGitEntry struct {
	name  string
	limit int64 // Zero identifies a directory.
	info  os.FileInfo
	data  []byte
}

func verifyWorkspaceGit(ctx context.Context, checkout, metadata *os.File) string {
	metadataInfo, err := metadata.Stat()
	if err != nil {
		return "check_failed"
	}
	path, err := os.Readlink(descriptorPath(metadata))
	if err != nil || !filepath.IsAbs(path) || containsMount(path) {
		return "repository_path_not_git"
	}
	config := workspaceGitEntry{name: "config", limit: 1024 * 1024}
	head := workspaceGitEntry{name: "HEAD", limit: 1024}
	objects := workspaceGitEntry{name: "objects"}
	refs := workspaceGitEntry{name: "refs"}
	entries := []*workspaceGitEntry{&config, &head, &objects, &refs}
	for _, entry := range entries {
		file, err := pinChild(metadata, entry.name)
		if err != nil {
			return "repository_path_not_git"
		}
		defer file.Close()
		entry.info, err = file.Stat()
		if err != nil {
			return "check_failed"
		}
		if entry.limit == 0 {
			if !entry.info.IsDir() || checkWorkspaceAccess(file) != nil {
				return "repository_path_not_git"
			}
		} else {
			var read bool
			entry.data, read = readPinnedGitFile(file, entry.info, entry.limit)
			if !read {
				return "repository_path_not_git"
			}
		}
	}
	hashLength := workspaceGitHashLength(ctx, config.data)
	if hashLength == 0 || !validWorkspaceGitHead(ctx, head.data, hashLength) {
		return "repository_path_not_git"
	}
	remaining := workspaceGitEntryLimit
	children, safe := readWorkspaceGitDirectory(ctx, metadata, metadataInfo, "", 0, &remaining)
	if !safe {
		return "repository_path_not_git"
	}
	tree := workspaceGitTreeEntry{info: metadataInfo, children: children}
	if !tree.matches(ctx, metadata) {
		return "check_failed"
	}
	// The parsed bytes predate the tree scan. Recheck them at the final
	// identity check even when a rewrite left all timestamps unchanged.
	for _, entry := range entries {
		if entry.limit > 0 {
			file, err := pinChild(metadata, entry.name)
			if err != nil {
				return "check_failed"
			}
			data, ok := readPinnedGitFile(file, entry.info, entry.limit)
			file.Close()
			if !ok || !bytes.Equal(data, entry.data) {
				return "check_failed"
			}
		} else if !gitEntryMatches(metadata, entry.name, entry.info) {
			return "check_failed"
		}
	}
	if !gitEntryMatches(checkout, ".git", metadataInfo) {
		return "check_failed"
	}
	return ""
}
