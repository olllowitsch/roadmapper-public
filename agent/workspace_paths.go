package main

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf8"
)

type workspacePathCheck struct {
	ID         string  `json:"check_id"`
	Operation  string  `json:"operation"`
	Directory  string  `json:"working_directory"`
	Repository *string `json:"repository_path"`
}

func canonicalWorkspacePath(path string) bool {
	return len(path) <= 1024 && utf8.ValidString(path) && !strings.ContainsFunc(path, func(r rune) bool {
		return r < 32 || r == 127
	}) && filepath.IsAbs(path) && path != "/" && filepath.Clean(path) == path
}

func (check workspacePathCheck) valid() bool {
	return uuidPattern.MatchString(check.ID) &&
		(check.Operation == "create" || check.Operation == "update") &&
		canonicalWorkspacePath(check.Directory) &&
		(check.Repository == nil || (canonicalWorkspacePath(*check.Repository) && filepath.Dir(*check.Repository) == check.Directory))
}

func workspaceDirectoryProblem(err error) string {
	switch {
	case errors.Is(err, errWorkspaceOutsideRoot):
		return "outside_root"
	case errors.Is(err, errSymlinkDirectory):
		return "not_canonical"
	default:
		return "unavailable"
	}
}

func (s *spool) workspaceRootCurrent() bool {
	pinned, err := s.root.Stat(".")
	canonical, canonicalErr := filepath.EvalSymlinks(s.root.Name())
	current, currentErr := os.Stat(s.root.Name())
	return err == nil && canonicalErr == nil && canonical == s.root.Name() &&
		currentErr == nil && os.SameFile(pinned, current)
}

func sameDirectory(first, second *os.File) bool {
	before, beforeErr := first.Stat()
	after, afterErr := second.Stat()
	return beforeErr == nil && afterErr == nil && os.SameFile(before, after)
}

func (s *spool) checkWorkspacePaths(ctx context.Context, check workspacePathCheck) string {
	if !check.valid() || ctx.Err() != nil {
		return "check_failed"
	}
	if !s.workspaceRootCurrent() {
		return "working_directory_unavailable"
	}
	directory, err := s.openWorkspace(check.Directory)
	if err != nil {
		return "working_directory_" + workspaceDirectoryProblem(err)
	}
	defer directory.Close()
	if check.Repository != nil {
		name := filepath.Base(*check.Repository)
		checkout, err := openDirectoryChild(directory, name)
		if err != nil {
			return "repository_path_" + workspaceDirectoryProblem(err)
		}
		defer checkout.Close()
		if checkWorkspaceAccess(checkout) != nil {
			return "repository_path_unavailable"
		}
		metadata, err := openDirectoryChild(checkout, ".git")
		if err != nil {
			return "repository_path_not_git"
		}
		defer metadata.Close()
		if status := verifyWorkspaceGit(ctx, checkout, metadata); status != "" {
			return status
		}
		current, err := openDirectoryChild(directory, name)
		if err != nil {
			return "check_failed"
		}
		defer current.Close()
		if !sameDirectory(checkout, current) {
			return "check_failed"
		}
	}
	current, err := s.openWorkspace(check.Directory)
	if err != nil {
		return "check_failed"
	}
	defer current.Close()
	if ctx.Err() != nil || !sameDirectory(directory, current) || !s.workspaceRootCurrent() {
		return "check_failed"
	}
	return "ok"
}

func (a *jobAgent) reportWorkspacePathCheck(ctx context.Context, check workspacePathCheck) {
	probe, cancel := context.WithTimeout(ctx, 3*time.Second)
	status := a.spool.checkWorkspacePaths(probe, check)
	if probe.Err() != nil {
		status = "check_failed"
	}
	cancel()
	payload, _ := json.Marshal(struct {
		workspacePathCheck
		Agent  string `json:"agent_id"`
		Event  string `json:"event"`
		Status string `json:"status"`
	}{check, a.id, "workspace_path_checked", status})
	a.sendReport(ctx, payload)
}
