package main

import (
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
)

const runnerContractPath = "/usr/local/lib/roadmapper-toolchain/runtime-v1.json"
const runnerToolBin = "/roadmapper-runtime/bin"

type runnerProblem string

func (p runnerProblem) Error() string { return string(p) }

func runnerProblemReason(err error) string {
	var problem runnerProblem
	if errors.As(err, &problem) {
		return string(problem)
	}
	return "runner_start"
}

type runnerTool struct {
	Path   string `json:"path"`
	Target string `json:"target"`
}

type runnerContract struct {
	Format int        `json:"format"`
	Bwrap  string     `json:"bwrap"`
	Node   runnerTool `json:"node"`
	NPM    runnerTool `json:"npm"`
}

type runnerPaths struct {
	bwrap, node, npm string
}

type runnerFS struct {
	root string
	uid  uint32
}

var runnerPathPattern = regexp.MustCompile(`^/[A-Za-z0-9._+/-]+$`)

func runtimeSystemPath(path string) bool {
	for _, root := range []string{"/usr/bin", "/usr/lib", "/usr/lib64", "/usr/share"} {
		if path != root && within(root, path) {
			return true
		}
	}
	return false
}

// Only standard system and installation directories are eligible. Resolve and
// check each intermediate component, including the owner of every symlink.
func (f runnerFS) resolve(path string, executable bool) (string, bool) {
	if !runnerPathPattern.MatchString(path) || filepath.Clean(path) != path {
		return "", false
	}
	pending := strings.Split(path[1:], "/")
	current := "/"
	links := 0
	for len(pending) > 0 {
		part := pending[0]
		pending = pending[1:]
		switch part {
		case "", ".":
			continue
		case "..":
			current = filepath.Dir(current)
			continue
		}
		entry := filepath.Join(current, part)
		if !runtimeSystemPath(entry) && !within("/usr/local/bin", entry) && !within("/usr/local/lib", entry) {
			switch entry {
			case "/bin", "/usr", "/usr/bin", "/usr/lib", "/usr/lib64", "/usr/share", "/usr/local":
			default:
				return "", false
			}
		}
		info, err := os.Lstat(filepath.Join(f.root, entry))
		if err != nil || info.Sys().(*syscall.Stat_t).Uid != f.uid {
			return "", false
		}
		if info.Mode()&os.ModeSymlink != 0 {
			target, err := os.Readlink(filepath.Join(f.root, entry))
			links++
			if err != nil || links > 40 || !runnerPathPattern.MatchString("/"+target) {
				return "", false
			}
			if filepath.IsAbs(target) {
				current = "/"
			}
			pending = append(strings.Split(target, "/"), pending...)
			continue
		}
		if info.Mode()&(os.ModeSetuid|os.ModeSetgid|os.ModeSticky|0022) != 0 {
			return "", false
		}
		if len(pending) == 0 {
			// A resolved target must be a regular file, never a directory.
			return entry, info.Mode().IsRegular() && (!executable || info.Mode().Perm()&0111 != 0)
		}
		if !info.IsDir() {
			return "", false
		}
		current = entry
	}
	return "", false
}

func (f runnerFS) load() (runnerPaths, error) {
	for _, tool := range []string{"/usr/bin/setpriv", "/usr/bin/prlimit"} {
		if target, ok := f.resolve(tool, true); !ok || !runtimeSystemPath(target) {
			return runnerPaths{}, runnerProblem("runner_util_linux")
		}
	}
	if _, err := os.Lstat(filepath.Join(f.root, runnerContractPath)); errors.Is(err, os.ErrNotExist) {
		bwrap, ok := f.resolve("/usr/bin/bwrap", true)
		if !ok || !runtimeSystemPath(bwrap) {
			return runnerPaths{}, runnerProblem("runner_bwrap_path")
		}
		return runnerPaths{bwrap: bwrap}, nil
	}
	if path, ok := f.resolve(runnerContractPath, false); !ok || path != runnerContractPath {
		return runnerPaths{}, runnerProblem("runner_toolchain_contract")
	}
	file, err := os.Open(filepath.Join(f.root, runnerContractPath))
	if err != nil {
		return runnerPaths{}, runnerProblem("runner_toolchain_contract")
	}
	defer file.Close()
	if info, err := file.Stat(); err != nil || info.Size() > 8192 {
		return runnerPaths{}, runnerProblem("runner_toolchain_contract")
	}
	decoder := json.NewDecoder(file)
	decoder.DisallowUnknownFields()
	var contract runnerContract
	if decoder.Decode(&contract) != nil || decoder.Decode(new(any)) != io.EOF || contract.Format != 1 {
		return runnerPaths{}, runnerProblem("runner_toolchain_contract")
	}
	for name, tool := range map[string]runnerTool{"node": contract.Node, "npm": contract.NPM} {
		if tool.Path != "/usr/bin/"+name && tool.Path != "/usr/local/bin/"+name && tool.Path != "/bin/"+name {
			return runnerPaths{}, runnerProblem("runner_toolchain_contract")
		}
		if target, ok := f.resolve(tool.Path, true); !ok || target != tool.Target {
			return runnerPaths{}, runnerProblem("runner_toolchain_contract")
		}
	}
	bwrap, ok := f.resolve(contract.Bwrap, true)
	if !ok || bwrap != contract.Bwrap || !strings.HasSuffix(bwrap, "/codex-resources/bwrap") {
		return runnerPaths{}, runnerProblem("runner_bwrap_path")
	}
	npm := contract.NPM.Target
	npmRoot := filepath.Dir(filepath.Dir(npm))
	if !strings.HasSuffix(npm, "/bin/npm-cli.js") ||
		filepath.Base(npmRoot) != "npm" {
		return runnerPaths{}, runnerProblem("runner_npm_path")
	}
	return runnerPaths{bwrap: bwrap, node: contract.Node.Target, npm: npm}, nil
}

// npm invokes Node via its shebang and resolves its own modules relative to the
// CLI script. Mount its package root and keep both entry points in a fixed,
// private PATH directory. The host's /usr/local/bin is never mounted.
func (f runnerFS) mountTools(p runnerPaths, args []string, basePath string) ([]string, error) {
	if p.node == "" {
		return append(args, "--setenv", "PATH", basePath), nil
	}
	npmRoot := filepath.Dir(filepath.Dir(p.npm))
	if !runtimeSystemPath(p.node) {
		args = append(args, "--ro-bind", p.node, p.node)
	}
	if !runtimeSystemPath(p.npm) {
		if !developmentMountsSafe([]string{filepath.Join(f.root, npmRoot)}) {
			return nil, runnerProblem("runner_npm_path")
		}
		if !f.trustedNPMTree(npmRoot) {
			return nil, runnerProblem("runner_npm_path")
		}
		args = append(args, "--ro-bind", npmRoot, npmRoot)
	}
	return append(args, "--dir", runnerToolBin, "--symlink", p.node, runnerToolBin+"/node",
		"--symlink", p.npm, runnerToolBin+"/npm", "--setenv", "PATH", runnerToolBin+":"+basePath,
		"--setenv", "ROADMAP_NODE", runnerToolBin+"/node", "--setenv", "ROADMAP_NPM", runnerToolBin+"/npm"), nil
}

func (f runnerFS) trustedNPMTree(root string) bool {
	hostRoot := filepath.Join(f.root, root)
	return filepath.WalkDir(hostRoot, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		info, err := entry.Info()
		if err != nil || info.Sys().(*syscall.Stat_t).Uid != f.uid {
			return fs.ErrPermission
		}
		if info.Mode()&os.ModeSymlink != 0 {
			logical := filepath.Join(root, strings.TrimPrefix(path, hostRoot))
			if target, ok := f.resolve(logical, false); !ok || !within(root, target) {
				return fs.ErrPermission
			}
		} else if info.Mode()&(os.ModeSetuid|os.ModeSetgid|os.ModeSticky|0022) != 0 ||
			(!info.IsDir() && !info.Mode().IsRegular()) {
			return fs.ErrPermission
		}
		return nil
	}) == nil
}

func installedRunnerPaths() (runnerPaths, error) {
	return (runnerFS{root: "/", uid: 0}).load()
}

func (p runnerPaths) mountTools(args []string, basePath string) ([]string, error) {
	return (runnerFS{root: "/", uid: 0}).mountTools(p, args, basePath)
}
