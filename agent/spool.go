package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"syscall"
)

type spool struct {
	path string
	lock *os.File
	root *os.Root
}

func within(root, path string) bool {
	rel, err := filepath.Rel(root, path)
	return err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func openSpool(cfg config, configPath, endpoint string) (*spool, error) {
	if os.Geteuid() == 0 {
		return nil, errors.New("HELPER requires an unprivileged agent")
	}
	state, stateErr := filepath.EvalSymlinks(cfg.Spool)
	workspace, workspaceErr := filepath.EvalSymlinks(cfg.WorkspaceRoot)
	if stateErr != nil || workspaceErr != nil || workspace == "/" || state == "/" ||
		within(state, workspace) || within(workspace, state) {
		return nil, errors.New("configure separate HELPER state and workspace directories")
	}
	protected := []string{configPath, cfg.Token, cfg.CA, os.Getenv("CREDENTIALS_DIRECTORY"), "/run/credentials", "/etc", "/proc", "/sys", "/dev", "/usr"}
	for _, path := range protected {
		if path == "" {
			continue
		}
		canonical, err := filepath.EvalSymlinks(path)
		if errors.Is(err, os.ErrNotExist) {
			canonical = path
		} else if err != nil {
			return nil, errors.New("cannot verify HELPER directory isolation")
		}
		canonical, err = filepath.Abs(canonical)
		if err != nil || within(workspace, canonical) || within(canonical, workspace) {
			return nil, errors.New("HELPER workspace root overlaps a protected path")
		}
	}
	info, err := os.Stat(state)
	if err != nil || !info.IsDir() || info.Mode().Perm() != 0o700 ||
		info.Sys().(*syscall.Stat_t).Uid != uint32(os.Geteuid()) {
		return nil, errors.New("HELPER spool must be a private directory owned by the agent")
	}
	lock, err := os.OpenFile(filepath.Join(state, ".lock"), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, errors.New("cannot open HELPER spool lock")
	}
	if syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB) != nil {
		lock.Close()
		return nil, errors.New("HELPER spool already in use")
	}
	identity := strings.ToLower(cfg.AgentID) + " " + endpoint
	identityPath := filepath.Join(state, "identity.json")
	var stored string
	if _, err := os.Lstat(identityPath); errors.Is(err, os.ErrNotExist) {
		err = saveRecord(state, "identity.json", identity)
		if err == nil {
			stored = identity
		}
	} else {
		_ = loadRecord(state, "identity.json", &stored)
	}
	if identity != stored {
		lock.Close()
		return nil, errors.New("HELPER spool identity does not match the agent and server")
	}
	root, err := os.OpenRoot(workspace)
	if err != nil {
		lock.Close()
		return nil, errors.New("cannot open HELPER workspace root")
	}
	return &spool{path: state, lock: lock, root: root}, nil
}

func syncDirectory(path string) error {
	file, err := os.Open(path)
	if err != nil {
		return err
	}
	defer file.Close()
	return file.Sync()
}

func saveRecord(dir, name string, value any) error {
	file, err := os.CreateTemp(dir, ".write-")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	// The validated job is already bounded by the pull envelope. Re-encoding
	// can expand HTML characters and Unicode separators beyond maxCodeOrder.
	if order, ok := value.(json.RawMessage); ok && name == "order.json" {
		_, err = file.Write(order)
	} else {
		encoder := json.NewEncoder(file)
		switch result := value.(type) {
		case draftRequest, draftReply:
			encoder.SetEscapeHTML(false)
		case jobResult:
			encoder.SetEscapeHTML(len(result.PackageCommands) == 0)
		case *jobResult:
			encoder.SetEscapeHTML(result == nil || len(result.PackageCommands) == 0)
		}
		err = encoder.Encode(value)
	}
	if err == nil {
		err = file.Sync()
	}
	closeErr := file.Close()
	if err != nil || closeErr != nil {
		return errors.Join(err, closeErr)
	}
	if err = os.Rename(file.Name(), filepath.Join(dir, name)); err != nil {
		return err
	}
	return syncDirectory(dir)
}

// The pull loop is the only publisher and holds the spool lock. Recovery
// and supervisors only consume UUID directories, never staging directories.
const incomingPrefix = ".incoming-"

func (s *spool) publish(id, name string, value any, resumeEmpty bool) (string, error) {
	dir := filepath.Join(s.path, id)
	if !missing(dir) {
		// Pre-upgrade agents could leave the final directory empty or
		// containing only an interrupted write. Never replace a record.
		if resumeEmpty && onlySpoolRecords(dir) {
			if err := syncDirectory(s.path); err != nil {
				return "", err
			}
			return dir, saveRecord(dir, name, value)
		}
		return "", os.ErrExist
	}
	stage := filepath.Join(s.path, incomingPrefix+id)
	if err := os.Mkdir(stage, 0o700); err != nil {
		return "", err
	}
	defer os.RemoveAll(stage)
	if err := saveRecord(stage, name, value); err != nil {
		return "", err
	}
	if err := os.Rename(stage, dir); err != nil {
		return "", err
	}
	return dir, syncDirectory(s.path)
}

var spoolTemporary = regexp.MustCompile(`^\.write-[0-9]+$`)

// Unknown files, symlinks and any evidence of a possible spawn fail closed.
func onlySpoolRecords(dir string, allowed ...string) bool {
	info, err := os.Lstat(dir)
	if err != nil || !info.IsDir() || info.Mode().Perm() != 0o700 {
		return false
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return false
	}
	for _, entry := range entries {
		if !entry.Type().IsRegular() || (!slices.Contains(allowed, entry.Name()) && !spoolTemporary.MatchString(entry.Name())) {
			return false
		}
	}
	return true
}

func (s *spool) record(reply pullReply) (string, error) {
	if len(reply.Order) == 0 || len(reply.Order) > maxCodeOrder {
		return "", errors.New("invalid job order size")
	}
	return s.publish(reply.Job.ID, "order.json", reply.Order, reply.Job.codePackage() != nil || reply.Job.hasMilestonePlan())
}

func loadRecord(dir, name string, value any) error {
	limit := int64(1024 * 1024)
	if name == "draft.json" || name == "draft-reply.json" {
		limit = reviewOutputBytes + 1024
	} else if name == "order.json" {
		limit = maxCodeOrder
	}
	data, err := readFile(filepath.Join(dir, name), limit, func(mode os.FileMode) bool { return mode == 0o600 })
	if err != nil {
		return err
	}
	return json.Unmarshal(data, value)
}

var errWorkspaceOutsideRoot = errors.New("workspace must be below the configured root")
var errSymlinkDirectory = errors.New("workspace path traverses a symlink")
var errWorkspaceSpelling = errors.New("workspace path must be absolute and canonical")

const openPath = 0x200000 // Linux O_PATH does not open devices or FIFOs for I/O.

func descriptorPath(file *os.File) string {
	return fmt.Sprintf("/proc/self/fd/%d", file.Fd())
}

// Pin one name relative to an open directory without following a symlink.
func pinChild(parent *os.File, name string) (*os.File, error) {
	if name == "" || name == "." || name == ".." || strings.ContainsRune(name, filepath.Separator) {
		return nil, syscall.EINVAL
	}
	fd, err := syscall.Openat(int(parent.Fd()), name, openPath|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	return os.NewFile(uintptr(fd), name), nil
}

func openDirectoryChild(parent *os.File, name string) (*os.File, error) {
	file, err := pinChild(parent, name)
	if err != nil {
		return nil, err
	}
	info, err := file.Stat()
	if err == nil && info.IsDir() {
		return file, nil
	}
	file.Close()
	if err != nil {
		return nil, err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return nil, errSymlinkDirectory
	}
	return nil, syscall.ENOTDIR
}

func checkWorkspaceAccess(file *os.File) error {
	const readAndSearch = 4 | 1 // R_OK | X_OK
	return syscall.Faccessat(int(file.Fd()), ".", readAndSearch, 0)
}

func (s *spool) openWorkspace(path string) (*os.File, error) {
	if !filepath.IsAbs(path) || filepath.Clean(path) != path {
		return nil, errWorkspaceSpelling
	}
	rel, err := filepath.Rel(s.root.Name(), path)
	if err != nil || rel == "." || !within(s.root.Name(), path) {
		return nil, errWorkspaceOutsideRoot
	}
	parent, err := s.root.OpenFile(".", openPath|syscall.O_DIRECTORY, 0)
	if err != nil {
		return nil, err
	}
	for _, name := range strings.Split(rel, string(filepath.Separator)) {
		child, err := openDirectoryChild(parent, name)
		parent.Close()
		if err != nil {
			return nil, err
		}
		parent = child
	}
	if err := checkWorkspaceAccess(parent); err != nil {
		parent.Close()
		return nil, err
	}
	return parent, nil
}

func (s *spool) openHelperWorkspace(path string) (*os.File, error) {
	if !filepath.IsAbs(path) {
		return nil, errWorkspaceSpelling
	}
	for part := range strings.SplitSeq(path, string(filepath.Separator)) {
		if part == ".." {
			// Removing a parent component could silently erase a symlink or an absent directory.
			return nil, errWorkspaceSpelling
		}
	}
	return s.openWorkspace(filepath.Clean(path))
}
