package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
)

// Only supervisor-generated enums and bounded relative names enter this receipt.
type reviewDiagnostic struct {
	Source      string `json:"source"`
	Kind        string `json:"kind"`
	Reason      string `json:"reason"`
	Path        string `json:"path,omitempty"`
	Event       string `json:"event,omitempty"`
	Exit        int    `json:"exit"`
	ProcessExit *int   `json:"process_exit,omitempty"`
	Signal      int    `json:"signal,omitempty"`
}

// Keep this predicate aligned with reviewDiagnosticsWithholdEvidence.
func (d reviewDiagnostic) withholdsEvidence() bool {
	return d.Kind == "integrity" || d.Kind == "cleanup" || d.Kind == "timeout" || d.Reason == "runner_interrupted"
}

func (d *reviewDiagnostic) setProcessStatus(process *os.ProcessState) {
	if process == nil {
		return
	}
	status := process.Sys().(syscall.WaitStatus)
	if status.Exited() {
		exit := status.ExitStatus()
		d.ProcessExit = &exit
	} else if status.Signaled() {
		d.Signal = int(status.Signal())
	}
}

var reviewDiagnosticPath = regexp.MustCompile(`^[A-Za-z0-9._ -]+(/[A-Za-z0-9._ -]+)*$`)

func safeReviewPath(path string) string {
	if len(path) > 180 || !reviewDiagnosticPath.MatchString(path) || filepath.Clean(path) != path {
		return ""
	}
	for part := range strings.SplitSeq(path, "/") {
		lower := strings.ToLower(part)
		if part == ".." || strings.Contains(lower, "credential") || strings.Contains(lower, "secret") ||
			strings.HasPrefix(lower, ".env") || strings.HasSuffix(lower, ".key") || strings.HasSuffix(lower, ".pem") {
			return ""
		}
	}
	return path
}

func reviewEvent(mask uint32) string {
	for _, event := range []struct {
		bit  uint32
		name string
	}{
		{syscall.IN_CREATE, "IN_CREATE"}, {syscall.IN_DELETE, "IN_DELETE"},
		{syscall.IN_MOVED_FROM, "IN_MOVED_FROM"}, {syscall.IN_MOVED_TO, "IN_MOVED_TO"},
		{syscall.IN_ATTRIB, "IN_ATTRIB"}, {syscall.IN_MODIFY, "IN_MODIFY"},
		{syscall.IN_CLOSE_WRITE, "IN_CLOSE_WRITE"}, {syscall.IN_DELETE_SELF, "IN_DELETE_SELF"},
		{syscall.IN_MOVE_SELF, "IN_MOVE_SELF"}, {syscall.IN_UNMOUNT, "IN_UNMOUNT"},
		{syscall.IN_IGNORED, "IN_IGNORED"},
	} {
		if mask&event.bit != 0 {
			return event.name
		}
	}
	return fmt.Sprintf("0x%x", mask)
}

func (r *reviewCopy) recordDiagnostic(d reviewDiagnostic) {
	r.diagnostics = appendReviewDiagnostic(r.diagnostics, d)
}

func appendReviewDiagnostic(diagnostics []reviewDiagnostic, d reviewDiagnostic) []reviewDiagnostic {
	const limit = 32
	if len(diagnostics) < limit {
		return append(diagnostics, d)
	}
	if d.Reason != "prior_integrity_failure" && d.withholdsEvidence() {
		// Preserve the reason for withholding evidence even after many tests.
		diagnostics[limit-1] = d
	}
	return diagnostics
}

func (d reviewDiagnostic) line() []byte {
	data, _ := json.Marshal(d)
	return fmt.Appendf(nil, "ROADMAP_REVIEW_DIAGNOSTIC %s\n", data)
}
