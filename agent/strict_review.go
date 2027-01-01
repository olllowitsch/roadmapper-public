package main

import (
	"archive/tar"
	"bufio"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"syscall"
	"time"
)

const (
	strictRecordSize      = 10240
	strictWorkerPreflight = "worker-preflight-v2"
	strictWorkerReady     = "worker-ready-v2"
)

type strictReviewBinding struct {
	Version    int    `json:"version"`
	Agent      string `json:"agent"`
	Job        string `json:"job"`
	Execution  string `json:"execution"`
	Revision   string `json:"revision"`
	Definition string `json:"definition"`
	Candidate  string `json:"candidate"`
	Base       string `json:"base,omitempty"`
	Source     string `json:"source,omitempty"`
}

type strictReviewRequest struct {
	strictReviewBinding
	Operation string `json:"operation,omitempty"`
}

type strictReviewReport struct {
	State        string              `json:"state"`
	Detail       string              `json:"detail,omitempty"`
	Payload      string              `json:"payload,omitempty"`
	Signature    string              `json:"signature,omitempty"`
	Base         *strictReviewReport `json:"base,omitempty"`
	Candidate    *strictReviewReport `json:"candidate,omitempty"`
	Observation  string              `json:"observation,omitempty"`
	BaseIdentity string              `json:"base_identity,omitempty"`
}

func (job assignment) pairedStrictReview() bool {
	return len(job.requiredStrictReviewRoles()) == 2
}

// Match the prefix grammar in criterionMarkers, including list prefixes and
// repeated markers. A paired requirement takes precedence over candidate only.
const markerSpace = `[\s\p{Z}\x0b\x{feff}]`

var criterionMarker = regexp.MustCompile(`^` + markerSpace + `*(?:[-*+]|[0-9]+[.)]|\[` +
	markerSpace + `*(Deferrable` + markerSpace + `+personal|M60\.250|M60\.290)` + markerSpace + `*\])`)

func (job assignment) requiredStrictReviewRoles() []string {
	if job.StrictReview == "" {
		return nil
	}
	var definition struct {
		Snapshot struct{ Criteria []struct{ Text string } } `json:"review_snapshot"`
	}
	if json.Unmarshal(job.Definition, &definition) != nil {
		return nil
	}
	var candidate bool
	for _, criterion := range definition.Snapshot.Criteria {
		text := criterion.Text
		for {
			match := criterionMarker.FindStringSubmatch(text)
			if match == nil {
				break
			}
			switch match[1] {
			case "M60.290":
				return []string{"base", "candidate"}
			case "M60.250":
				candidate = true
			}
			text = text[len(match[0]):]
		}
	}
	if candidate {
		return []string{"candidate"}
	}
	return nil
}

func (r *reviewCopy) strictPair(job assignment, cancelled func() bool) (*strictReviewReport, bool) {
	pair := r.newStrictPair(job)
	pair.Base = r.strictSource(job, cancelled, 26*time.Minute, "base")
	// A signed infrastructure blocker or an unavailable service already
	// establishes that the required pair cannot complete.
	if !strictExecuted(pair.Base, r.strictBinding(job, os.Getenv("ROADMAP_STRICT_REVIEW_AGENT"), "base")) {
		pair.Candidate = &strictReviewReport{State: "unavailable"}
		return pair, false
	}
	pair.Candidate = r.strictSource(job, cancelled, 26*time.Minute, "candidate")
	return pair, strictExecuted(pair.Candidate, r.strictBinding(job, os.Getenv("ROADMAP_STRICT_REVIEW_AGENT"), "candidate"))
}

func (r *reviewCopy) newStrictPair(job assignment) *strictReviewReport {
	return &strictReviewReport{State: "paired", Observation: r.observed, BaseIdentity: job.Worktree.Base + ":" + r.baseTree,
		Base: &strictReviewReport{State: "unavailable"}, Candidate: &strictReviewReport{State: "unavailable"}}
}

// This only gates launching the model. The server independently checks
// the signature and the complete binding before interpreting any verdict.
func strictExecuted(report *strictReviewReport, expected strictReviewBinding) bool {
	if report.State != "reported" {
		return false
	}
	raw, err := base64.StdEncoding.DecodeString(report.Payload)
	var receipt struct {
		State   string
		Binding strictReviewBinding
		Stages  map[string]struct{ Exit *int }
	}
	if err != nil || json.Unmarshal(raw, &receipt) != nil || receipt.Binding != expected {
		return false
	}
	failed := false
	for name, stage := range receipt.Stages {
		if stage.Exit == nil {
			return false
		}
		code := *stage.Exit
		if receipt.State == "pass" && code != 0 {
			return false
		}
		if (name == "strict-go" || name == "strict-node" || name == "offline-install") &&
			code > 0 && code <= 255 && code != 124 && code != 125 {
			failed = true
		}
	}
	return receipt.State == "fail" && failed ||
		receipt.State == "pass" && receipt.Stages["strict-go"].Exit != nil && receipt.Stages["strict-node"].Exit != nil
}

func (r *reviewCopy) strictBinding(job assignment, host, source string) strictReviewBinding {
	binding := strictReviewBinding{Version: 1, Agent: host, Job: job.ID, Execution: job.ExecutionID,
		Revision: job.Worktree.Revision, Definition: job.StrictReview, Candidate: r.observed}
	if source != "" {
		binding.Version, binding.Source = 2, source
		binding.Base = job.Worktree.Base + ":" + r.baseTree
	}
	return binding
}

// Only the already verified REVIEW export is available here. The configured
// socket belongs to the local supervisor, outside the CLI environment.
func (r *reviewCopy) strictTest(job assignment, cancelled func() bool) *strictReviewReport {
	return r.strictTestWithin(job, cancelled, 26*time.Minute)
}

func (r *reviewCopy) strictTestWithin(job assignment, cancelled func() bool, duration time.Duration) *strictReviewReport {
	return r.strictSource(job, cancelled, duration, "")
}

func (r *reviewCopy) strictSource(job assignment, cancelled func() bool, duration time.Duration, source string) *strictReviewReport {
	return r.strictExchange(job, cancelled, duration, source, false)
}

func (r *reviewCopy) strictExchange(job assignment, cancelled func() bool, duration time.Duration, source string, probe bool) *strictReviewReport {
	path, host := os.Getenv("ROADMAP_STRICT_REVIEW_SOCKET"), os.Getenv("ROADMAP_STRICT_REVIEW_AGENT")
	if path == "" || !uuidPattern.MatchString(host) {
		if probe {
			return &strictReviewReport{State: "unavailable", Detail: "The agent has no configured strict REVIEW socket or service identity."}
		}
		return &strictReviewReport{State: "unavailable"}
	}
	if cancelled() {
		return &strictReviewReport{State: "cancelled"}
	}
	ctx, stop := jobStepContext(duration, cancelled)
	defer stop()
	transfer := func() (*strictReviewReport, bool, error) {
		dial := net.Dialer{Timeout: 5 * time.Second}
		conn, err := dial.DialContext(ctx, "unix", path)
		if err != nil {
			report := &strictReviewReport{State: "unavailable"}
			if probe && errors.Is(err, os.ErrPermission) {
				report.Detail = "The agent cannot access the configured strict REVIEW socket. Check the service submit group."
			}
			return report, true, err
		}
		defer conn.Close()
		defer context.AfterFunc(ctx, func() { _ = conn.Close() })()
		deadline, _ := ctx.Deadline()
		_ = conn.SetDeadline(deadline)
		binding := r.strictBinding(job, host, source)
		root, files := r.source, r.files
		if source == "base" {
			root, files = r.base, r.baseFiles
		}
		request := strictReviewRequest{strictReviewBinding: binding}
		if probe {
			request.Operation = strictWorkerPreflight
		}
		if err := json.NewEncoder(conn).Encode(request); err != nil {
			return nil, true, err
		}
		reader := bufio.NewReaderSize(conn, 64*1024)
		var confirmed *strictReviewBinding
		readResponse := func() (strictReviewReport, error) {
			var frame struct {
				strictReviewReport
				Binding *strictReviewBinding `json:"binding"`
			}
			line, err := reader.ReadSlice('\n')
			if err == nil {
				err = json.Unmarshal(line, &frame)
			}
			confirmed = frame.Binding
			return frame.strictReviewReport, err
		}
		response, err := readResponse()
		if err != nil {
			return nil, true, err
		}
		if probe && response.State == strictWorkerReady {
			if confirmed == nil || *confirmed != binding {
				return &strictReviewReport{State: "invalid", Detail: "Strict REVIEW worker readiness has an invalid source binding."}, false, nil
			}
			return &response, false, nil
		}
		if probe && (response.State == "ready" || response.State == "worker-ready") {
			return &strictReviewReport{State: "blocked", Detail: "The strict REVIEW broker did not confirm worker readiness with tool versions. Check the broker version."}, false, nil
		}
		uploaded := response.State == "ready"
		if uploaded {
			if cancelled() || ctx.Err() != nil {
				return nil, false, context.Canceled
			}
			err = writeStrictTree(conn, root, files)
			if err == nil {
				response, err = readResponse()
			}
		}
		if err != nil {
			return nil, false, err
		}
		if response.State != "reported" || response.Payload == "" || response.Signature == "" ||
			response.Base != nil || response.Candidate != nil || response.Observation != "" || response.BaseIdentity != "" {
			return nil, false, errors.New("invalid strict REVIEW response")
		}
		// A prerequisite blocker may arrive instead of ready. An execution
		// verdict is impossible before the export has been transferred.
		if !uploaded {
			raw, err := base64.StdEncoding.DecodeString(response.Payload)
			var receipt struct{ State string }
			if err != nil || json.Unmarshal(raw, &receipt) != nil ||
				(receipt.State != "blocked" && receipt.State != "timeout" && receipt.State != "cancelled") {
				return &strictReviewReport{State: "invalid", Detail: "Unexpected strict REVIEW receipt before export."}, false, nil
			}
		}
		return &response, false, nil
	}
	report, beforeReady, err := transfer()
	// Socket activation may race with teardown of the preceding unit. Only
	// replay the handshake. Once ready, the peer may own an execution even if
	// the final response is lost. All attempts share the original deadline.
	for attempt := 0; beforeReady && attempt < 4 && ctx.Err() == nil && !cancelled() &&
		(errors.Is(err, io.EOF) || errors.Is(err, syscall.ECONNRESET) ||
			errors.Is(err, syscall.ECONNREFUSED) || errors.Is(err, syscall.EPIPE)); attempt++ {
		select {
		case <-ctx.Done():
		case <-time.After(250 * time.Millisecond):
		}
		if ctx.Err() != nil || cancelled() {
			break
		}
		report, beforeReady, err = transfer()
	}
	switch {
	case cancelled():
		return &strictReviewReport{State: "cancelled"}
	case ctx.Err() == context.DeadlineExceeded:
		return &strictReviewReport{State: "timeout"}
	case report != nil:
		return report
	default:
		var timeout net.Error
		if errors.As(err, &timeout) && timeout.Timeout() {
			return &strictReviewReport{State: "timeout"}
		}
		if probe {
			return &strictReviewReport{State: "blocked", Detail: "The strict REVIEW broker did not complete the worker readiness check. Check the broker version and service logs."}
		}
		detail := "Strict REVIEW handshake did not finish. No export was sent."
		if !beforeReady {
			detail = "Strict REVIEW did not return a complete receipt. No automatic replay after upload."
		}
		return &strictReviewReport{State: "incomplete", Detail: detail}
	}
}

type strictArchiveWriter struct {
	writer io.Writer
	size   int
}

func (out *strictArchiveWriter) Write(data []byte) (int, error) {
	n, err := out.writer.Write(data)
	out.size += n
	return n, err
}

func (r *reviewCopy) writeStrictExport(w io.Writer) error {
	return writeStrictTree(w, r.source, r.files)
}

func writeStrictTree(w io.Writer, path string, files map[string]reviewFile) error {
	root, err := os.Open(path)
	if err != nil {
		return err
	}
	defer root.Close()
	names := make([]string, 0, len(files))
	for name := range files {
		names = append(names, name)
	}
	sort.Strings(names)
	out := &strictArchiveWriter{writer: w}
	archive := tar.NewWriter(out)
	for _, name := range names {
		f, err := openCandidateFile(root, name)
		if err != nil {
			return err
		}
		info, err := f.Stat()
		if err == nil {
			mode := int64(0644)
			if files[name].executable {
				mode = 0755
			}
			err = archive.WriteHeader(&tar.Header{Name: filepath.ToSlash(name), Size: info.Size(), Mode: mode, Format: tar.FormatPAX})
		}
		if err == nil {
			_, err = io.Copy(archive, f)
		}
		f.Close()
		if err != nil {
			return err
		}
	}
	if err := archive.Close(); err != nil {
		return err
	}
	// Match the receiver's streaming tar record size without half-closing
	// the socket, which is reserved for detecting a disconnected supervisor.
	_, err = w.Write(make([]byte, (strictRecordSize-out.size%strictRecordSize)%strictRecordSize))
	return err
}
