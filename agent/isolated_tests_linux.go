package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"time"
)

const isolatedInstall = "/usr/local/lib/roadmapper-isolated/v1"

var testDigestPattern = regexp.MustCompile(`^[a-f0-9]{64}$`)
var testPathPattern = regexp.MustCompile(`^[A-Za-z0-9_-][A-Za-z0-9_.-]*(/[A-Za-z0-9_-][A-Za-z0-9_.-]*)*$`)

type isolatedPlan struct {
	Operation    string   `json:"operation"`
	Runner       string   `json:"runner_digest"`
	Cache        string   `json:"cache_digest"`
	Lock         string   `json:"lock_digest"`
	Entry        string   `json:"entry_digest"`
	Files        []string `json:"files"`
	Browser      bool     `json:"browser"`
	BrowserTools string   `json:"browser_tools_digest"`
}

type isolatedOrder struct {
	Workspace string          `json:"workspace_id"`
	Run       string          `json:"milestone_run_id,omitempty"`
	Revision  string          `json:"revision_id,omitempty"`
	Version   int             `json:"plan_version"`
	Plan      json.RawMessage `json:"plan"`
}

func (p isolatedPlan) valid() bool {
	if p.Operation != "node-offline-v1" || len(p.Files) < 3 || len(p.Files) > 2048 {
		return false
	}
	for _, digest := range []string{p.Runner, p.Cache, p.Lock, p.Entry} {
		if !testDigestPattern.MatchString(digest) {
			return false
		}
	}
	if (p.Browser && !testDigestPattern.MatchString(p.BrowserTools)) || (!p.Browser && p.BrowserTools != "") {
		return false
	}
	seen := make(map[string]bool)
	for _, name := range p.Files {
		if len(name) > 512 || !testPathPattern.MatchString(name) || seen[name] {
			return false
		}
		for part := range strings.SplitSeq(name, "/") {
			switch strings.ToLower(part) {
			case "node_modules", "credentials", "secrets":
				return false
			}
			switch strings.ToLower(filepath.Ext(part)) {
			case ".pem", ".key", ".p12", ".pfx":
				return false
			}
		}
		seen[name] = true
	}
	return seen["package.json"] && seen["package-lock.json"] && seen["roadmapper-test.cjs"]
}

type isolatedBinding struct {
	Export string `json:"export_digest"`
	Cache  string `json:"cache_digest"`
}

// Read each path component relative to its verified parent. Mount IDs
// also detect same-device bind mounts.
func testMount(f *os.File) string {
	data, _ := os.ReadFile(fmt.Sprintf("/proc/self/fdinfo/%d", f.Fd()))
	for line := range strings.SplitSeq(string(data), "\n") {
		if id, ok := strings.CutPrefix(line, "mnt_id:"); ok {
			return strings.TrimSpace(id)
		}
	}
	return ""
}

var errTestInput = errors.New("invalid isolated test input")

func openTestChild(parent *os.File, name, mount string, directory bool) (*os.File, error) {
	const oPath = 0x200000 // Linux O_PATH pins an inode without opening devices or FIFOs.
	fd, err := syscall.Openat(int(parent.Fd()), name, oPath|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	pinned := os.NewFile(uintptr(fd), name)
	defer pinned.Close()
	info, err := pinned.Stat()
	if err != nil || mount == "" || testMount(pinned) != mount ||
		(directory && !info.IsDir()) ||
		(!directory && (!info.Mode().IsRegular() || info.Sys().(*syscall.Stat_t).Nlink != 1)) {
		return nil, errTestInput
	}
	return os.Open(fmt.Sprintf("/proc/self/fd/%d", fd))
}

func openCandidateFile(root *os.File, path string) (*os.File, error) {
	mount := testMount(root)
	parent := root
	parts := strings.Split(path, "/")
	for i, part := range parts {
		next, err := openTestChild(parent, part, mount, i < len(parts)-1)
		if parent != root {
			parent.Close()
		}
		if err != nil {
			return nil, err
		}
		parent = next
	}
	return parent, nil
}

type testCopyBudget struct {
	bytes int64
	files int
	stop  func() bool
}

type testCopyReader struct {
	source io.Reader
	stop   func() bool
}

func (r testCopyReader) Read(p []byte) (int, error) {
	if r.stop() {
		return 0, errTestInput
	}
	return r.source.Read(p)
}

func (b *testCopyBudget) copyFile(input *os.File, destination string) error {
	if b.files == 0 || b.stop() {
		return errTestInput
	}
	b.files--
	if err := os.MkdirAll(filepath.Dir(destination), 0o700); err != nil {
		return err
	}
	out, err := os.OpenFile(destination, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o400)
	if err != nil {
		return err
	}
	n, err := io.Copy(out, io.LimitReader(testCopyReader{input, b.stop}, b.bytes+1))
	b.bytes -= n
	if b.bytes < 0 {
		err = errTestInput
	}
	return errors.Join(err, out.Sync(), out.Close())
}

func copyTestCache(root *os.File, mount, destination string, budget *testCopyBudget, depth int) error {
	if depth > 12 || budget.stop() || budget.files == 0 {
		return errTestInput
	}
	budget.files--
	if err := os.MkdirAll(destination, 0o700); err != nil {
		return err
	}
	for {
		entries, err := root.ReadDir(128)
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return err
		}
		for _, entry := range entries {
			name := entry.Name()
			if !testPathPattern.MatchString(name) || (!entry.IsDir() && !entry.Type().IsRegular()) {
				return errTestInput
			}
			child, err := openTestChild(root, name, mount, entry.IsDir())
			if err != nil {
				return err
			}
			target := filepath.Join(destination, name)
			if entry.IsDir() {
				err = copyTestCache(child, mount, target, budget, depth+1)
			} else {
				err = budget.copyFile(child, target)
			}
			child.Close()
			if err != nil {
				return err
			}
		}
	}
}

func testFileDigest(path string, stop func() bool) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	hash := sha256.New()
	if _, err := io.Copy(hash, testCopyReader{f, stop}); err != nil {
		return "", err
	}
	return hex.EncodeToString(hash.Sum(nil)), nil
}

// Canonical tree digest includes empty directories and all file bytes, with
// names sorted by WalkDir. The exported mode is fixed independently of source.
func testTreeDigest(root string, stop func() bool) (string, error) {
	hash := sha256.New()
	err := filepath.WalkDir(root, func(path string, entry fs.DirEntry, err error) error {
		if err != nil || stop() {
			return errTestInput
		}
		if path == root {
			return nil
		}
		name, _ := filepath.Rel(root, path)
		if strings.ContainsAny(name, "\r\n") {
			return errTestInput
		}
		if entry.IsDir() {
			fmt.Fprintf(hash, "d %s\n", name)
			return nil
		}
		if !entry.Type().IsRegular() {
			return errTestInput
		}
		digest, err := testFileDigest(path, stop)
		if err == nil {
			fmt.Fprintf(hash, "f %s %s\n", digest, name)
		}
		return err
	})
	return hex.EncodeToString(hash.Sum(nil)), err
}

func sealTestTree(root string) error {
	return filepath.WalkDir(root, func(path string, entry fs.DirEntry, err error) error {
		if err == nil && entry.IsDir() {
			err = os.Chmod(path, 0o500)
			if err == nil {
				err = syncDirectory(path)
			}
		}
		return err
	})
}

func prepareTestArtifacts(workspace *os.File, cacheRoot, dir string, plan isolatedPlan, stop func() bool) (isolatedBinding, string) {
	var binding isolatedBinding
	// The production descriptor is passed to the supervisor as fd 3. Use
	// the pinned path to check the worktree root mount as well as descendants.
	pinned, err := os.Readlink(fmt.Sprintf("/proc/self/fd/%d", workspace.Fd()))
	if err != nil || !filepath.IsAbs(pinned) {
		return binding, "invalid_export"
	}
	worktreeParent, err := os.Open(filepath.Dir(pinned))
	if err != nil {
		return binding, "invalid_export"
	}
	sameMount := testMount(workspace) != "" && testMount(workspace) == testMount(worktreeParent)
	worktreeParent.Close()
	if !sameMount {
		return binding, "invalid_export"
	}
	source := filepath.Join(dir, "test-source")
	export := testCopyBudget{64 << 20, 2048, stop}
	for _, name := range plan.Files {
		f, err := openCandidateFile(workspace, name)
		if err != nil {
			return binding, "invalid_export"
		}
		err = export.copyFile(f, filepath.Join(source, name))
		f.Close()
		if err != nil {
			return binding, "invalid_export"
		}
	}
	for name, expected := range map[string]string{"package-lock.json": plan.Lock, "roadmapper-test.cjs": plan.Entry} {
		digest, err := testFileDigest(filepath.Join(source, name), stop)
		if err != nil || digest != expected {
			return binding, "invalid_export"
		}
	}
	binding.Export, err = testTreeDigest(source, stop)
	if err != nil || sealTestTree(source) != nil {
		return binding, "invalid_export"
	}

	cache := filepath.Join(dir, "test-cache", "_cacache")
	// Inspect the parent boundary too. The digest covers exactly the subtree mounted by the runner.
	parent, err := os.Open(cacheRoot)
	if err != nil {
		return binding, "invalid_cache"
	}
	defer parent.Close()
	mount := testMount(parent)
	root, err := openTestChild(parent, "_cacache", mount, true)
	if err != nil {
		return binding, "invalid_cache"
	}
	defer root.Close()
	budget := testCopyBudget{512 << 20, 32768, stop}
	if copyTestCache(root, mount, cache, &budget, 0) != nil {
		return binding, "invalid_cache"
	}
	binding.Cache, err = testTreeDigest(cache, stop)
	if err != nil || binding.Cache != plan.Cache || sealTestTree(filepath.Dir(cache)) != nil || syncDirectory(dir) != nil {
		return binding, "invalid_cache"
	}
	return binding, ""
}

func trustedTestPath(path string, directory bool) bool {
	for {
		info, err := os.Lstat(path)
		if err != nil || info.Sys().(*syscall.Stat_t).Uid != 0 || info.Mode().Perm()&0o022 != 0 ||
			(directory && !info.IsDir()) || (!directory && (!info.Mode().IsRegular() ||
			info.Mode()&(os.ModeSetuid|os.ModeSetgid) != 0 || info.Sys().(*syscall.Stat_t).Nlink != 1)) {
			return false
		}
		if path == "/" {
			return true
		}
		path, directory = filepath.Dir(path), true
	}
}

func testRunnerAvailable(plan isolatedPlan, stop func() bool) bool {
	run := filepath.Join(isolatedInstall, "run")
	fixture := filepath.Join(isolatedInstall, "fixture.cjs")
	if !trustedTestPath(run, false) || !trustedTestPath(fixture, false) ||
		!trustedTestPath(filepath.Join(isolatedInstall, "caches", plan.Cache), true) {
		return false
	}
	if plan.Browser {
		browser := filepath.Join(isolatedInstall, "browser")
		if !trustedTestPath(browser, true) || filepath.WalkDir(browser, func(path string, entry fs.DirEntry, err error) error {
			if err != nil || stop() || !trustedTestPath(path, entry.IsDir()) {
				return errTestInput
			}
			return nil
		}) != nil {
			return false
		}
		actual, err := testTreeDigest(browser, stop)
		if err != nil || actual != plan.BrowserTools {
			return false
		}
	}
	runHash, runErr := testFileDigest(run, stop)
	fixtureHash, fixtureErr := testFileDigest(fixture, stop)
	combined := sha256.Sum256([]byte(runHash + "\n" + fixtureHash + "\n"))
	return runErr == nil && fixtureErr == nil && hex.EncodeToString(combined[:]) == plan.Runner
}

func awaitTestAuthorization(dir string, cancelled func() bool) string {
	deadline := time.Now().Add(25 * time.Second)
	for {
		if cancelled() {
			return "cancelled"
		}
		var status int
		if loadRecord(dir, "test-decision.json", &status) == nil {
			switch status {
			case 204:
				return ""
			case 410:
				return "cancelled"
			default:
				return "authorization_denied"
			}
		}
		if time.Now().After(deadline) {
			return "authorization_denied"
		}
		time.Sleep(processPoll)
	}
}

func runIsolatedTest(workspace *os.File, dir string, rawPlan json.RawMessage, launch string, cancelled func() bool) string {
	var plan isolatedPlan
	decoder := json.NewDecoder(bytes.NewReader(rawPlan))
	decoder.DisallowUnknownFields()
	deadline := time.Now().Add(60 * time.Second)
	stop := func() bool { return cancelled() || time.Now().After(deadline) }
	if decoder.Decode(&plan) != nil || !plan.valid() {
		return "invalid_plan"
	}
	if cancelled() {
		return "cancelled"
	}
	if !testRunnerAvailable(plan, stop) {
		return "runner_unavailable"
	}
	cache := filepath.Join(isolatedInstall, "caches", plan.Cache)
	binding, reason := prepareTestArtifacts(workspace, cache, dir, plan, stop)
	if cancelled() {
		return "cancelled"
	}
	if reason != "" {
		return reason
	}
	if saveRecord(dir, "test-ready.json", binding) != nil {
		return "invalid_export"
	}
	if reason := awaitTestAuthorization(dir, cancelled); reason != "" {
		return reason
	}

	// Recheck the sealed private copies rather than reopening the worktree.
	deadline = time.Now().Add(30 * time.Second)
	source := filepath.Join(dir, "test-source")
	cache = filepath.Join(dir, "test-cache")
	for _, artifact := range []struct{ path, digest, failure string }{
		{source, binding.Export, "invalid_export"},
		{filepath.Join(cache, "_cacache"), binding.Cache, "invalid_cache"},
	} {
		actual, err := testTreeDigest(artifact.path, stop)
		if cancelled() {
			return "cancelled"
		}
		if err != nil || actual != artifact.digest {
			return artifact.failure
		}
	}
	if !testRunnerAvailable(plan, stop) {
		return "runner_unavailable"
	}
	browser := "-"
	if plan.Browser {
		browser = filepath.Join(isolatedInstall, "browser")
	}
	cmd := exec.Command(filepath.Join(isolatedInstall, "run"), "managed", browser, source, cache)
	cmd.Dir = "/"
	cmd.Env = []string{"PATH=/usr/bin:/bin", "LANG=C.UTF-8"}
	cmd.SysProcAttr = &syscall.SysProcAttr{Pdeathsig: syscall.SIGKILL}
	deadline = time.Now().Add(250 * time.Second)
	// Record the cleanup boundary before spawning; a crash between Start
	// and recording the PID must never fall back to the earlier Codex PID.
	runner := executionProcess{
		BootID: bootID(), Launch: launch, StartedAt: stamp(),
		Supervisor: identifyProcess(os.Getpid()), Group: serviceGroup(),
	}
	if !runner.supervisorValid(launch, runner.StartedAt) || saveRecord(dir, "test-process.json", runner) != nil {
		return "runner_unavailable"
	}
	result := runProcess(cmd, stop, func(pid int) {
		runner.Executor = identifyProcess(pid)
		if runner.valid(launch, runner.StartedAt) {
			if err := saveRecord(dir, "test-process.json", runner); err != nil {
				// The pre-spawn record still permits recovery after a reboot.
				runner.Executor = linuxProcess{}
			}
		}
	})
	return isolatedProcessOutcome(result, cancelled(), time.Now().After(deadline))
}

func isolatedProcessOutcome(result processResult, cancelled, timedOut bool) string {
	switch {
	case !result.confirmed:
		return ""
	case cancelled:
		return "cancelled"
	case timedOut:
		return "timeout"
	case result.code == nil:
		return "runner_unavailable"
	}
	switch *result.code {
	case 0:
		return "passed"
	case 124, 137:
		return "timeout"
	case 43:
		return "test_failed"
	case 44:
		return "browser_unavailable"
	case 45:
		return "dependency_install_failed"
	default:
		return "isolation_unavailable"
	}
}
