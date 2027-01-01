package main

import (
	"bytes"
	"encoding/json"
	"io"
	"maps"
	"regexp"
)

const codexResultLimit = 128 * 1024

// Parse control events independently of the live stdout capture limit.
type codexOutput struct {
	limitedOutput
	codexLifecycle
	line         []byte
	large        *largeCodexLine
	usage        []usageEvent
	turns        int
	usageBytes   int
	usageLost    bool
	evidence     *turnEvidence
	packageTrace *packageTrace
	watch        *executionWatch
}

type largeCodexLine struct {
	input  *io.PipeWriter
	result <-chan codexEvent
}

func (line *largeCodexLine) finish() codexEvent {
	_ = line.input.Close()
	return <-line.result
}

func (out *codexOutput) startLargeLine() {
	reader, writer := io.Pipe()
	result := make(chan codexEvent, 1)
	go func() {
		defer reader.Close()
		result <- readCodexEvent(reader)
	}()
	out.large = &largeCodexLine{writer, result}
	_, _ = writer.Write(out.line)
	out.line = nil
}

func (out *codexOutput) finishLine() {
	oversized := out.large != nil
	var event codexEvent
	if oversized {
		event = out.large.finish()
		out.large = nil
	} else {
		event = readCodexEvent(bytes.NewReader(out.line))
	}
	allowSample := len(out.line) <= turnEvidenceLineLimit
	admittedTerminal := out.validateLifecycle(event)
	if admittedTerminal {
		out.watch.modelEvent(event.terminal)
	} else if event.complete && !event.badType && event.kind == "turn.started" {
		out.completed = false
		out.watch.modelEvent(event.kind)
	}
	// Use complete model events even beyond the capture limit. Raw chunks
	// can be fragments of heartbeats, status updates or diagnostics.
	if event.complete && !event.badType && !out.invalid && !out.pending && event.handledControl() {
		out.watch.touch()
	}
	if out.packageTrace != nil && event.complete && !event.badType && event.kind == "item.completed" &&
		!out.invalid && !out.pending && out.session != "" {
		out.packageTrace.observe(out.line)
	}
	out.line = out.line[:0]
	if event.threadStarted && (out.invalid || out.pending) && out.evidence != nil {
		out.evidence.Incomplete = true
	}

	if admittedTerminal {
		if out.pending {
			// Preserve the boundary without assigning counters from a gap.
			out.observeUsage(event.terminal, nil)
		} else if event.lostUsage {
			out.loseUsage("limit.line")
		} else {
			out.observeUsage(event.terminal, event.usage)
		}
	}
	// Keep the pre-existing loss boundary for unhandled large records.
	if oversized && !out.invalid && !event.handledControl() {
		out.loseUsage("limit.line")
		if out.evidence != nil {
			out.evidence.Incomplete = true
		}
	}
	if event.terminal != "" {
		var identity map[string]json.RawMessage
		if admittedTerminal && !out.pending && allowSample {
			identity = event.identity
		}
		out.observeIdentity(identity, event.terminal)
	}
}

func (out *codexOutput) observeIdentity(identity map[string]json.RawMessage, kind string) {
	if out.evidence != nil {
		out.evidence.observe(identity, out.session, kind)
	}
}

func (out *codexOutput) Write(p []byte) (int, error) {
	out.limitedOutput.Write(p)
	size := len(p)
	for len(p) > 0 {
		part, rest, newline := bytes.Cut(p, []byte{'\n'})
		if out.large == nil && len(out.line)+len(part) > codexLineLimit {
			out.startLargeLine()
		}
		if out.large == nil {
			out.line = append(out.line, part...)
		} else {
			_, _ = out.large.input.Write(part)
		}
		if newline {
			out.finishLine()
		}
		p = rest
	}
	return size, nil
}

var tokenName = regexp.MustCompile(`^[a-z][a-z0-9_]*_tokens$`)
var tokenInteger = regexp.MustCompile(`^[0-9]+$`)

// Reserve room for a sixfold escaped 128 KiB result, report metadata
// and one loss marker in both the journal and the 1 MiB HTTP envelope.
const (
	codexLineLimit = 1 << 20
	usageByteLimit = 240 << 10
	usageRunLimit  = 2048
	maxSequence    = 9007199254740991
)

type usageEvent struct {
	Sequence int              `json:"sequence"`
	Type     string           `json:"type"`
	Usage    map[string]int64 `json:"usage"`
	End      int              `json:"end_sequence,omitempty"`
}

// Only the contiguous prefix is safe to replay. A marker is never a
// measured boundary, even when it is the only item in the report.
func (out *codexOutput) loseUsage(reason string) {
	if !out.usageLost {
		out.usageLost = true
		out.usage = append(out.usage, usageEvent{out.turns + 1, reason, map[string]int64{}, 0})
	}
}

// A turn with missing counters is still a boundary. Never fill it from
// another turn, even when both were emitted by the same exec process.
func (out *codexOutput) observeUsage(kind string, raw json.RawMessage) {
	if out.usageLost {
		return
	}
	if out.turns >= maxSequence-1 {
		out.loseUsage("limit.sequence")
		return
	}
	var fields map[string]json.RawMessage
	values := make(map[string]int64)
	if json.Unmarshal(raw, &fields) == nil {
		for name, value := range fields {
			var n int64
			if !tokenName.MatchString(name) || !tokenInteger.Match(value) {
				continue
			}
			if len(name) > 48+len("_tokens") || json.Unmarshal(value, &n) != nil || n > maxSequence || len(values) == 64 {
				out.loseUsage("limit.fields")
				return
			}
			values[name] = n
		}
	}
	// Run lengths are lossless, including empty turns. Reserve the largest
	// sequence and end_sequence up front so repeats never displace a run.
	n := len(out.usage)
	if n > 0 {
		last := &out.usage[n-1]
		if last.Type == kind && maps.Equal(last.Usage, values) {
			out.turns++
			last.End = out.turns
			return
		}
	}
	encoded, _ := json.Marshal(usageEvent{maxSequence, kind, values, maxSequence})
	if n >= usageRunLimit || out.usageBytes+len(encoded)+1 > usageByteLimit {
		out.loseUsage("limit.history")
		return
	}
	out.usageBytes += len(encoded) + 1
	out.turns++
	out.usage = append(out.usage, usageEvent{out.turns, kind, values, 0})
}

// Allow space for the transport envelope and a loss marker in the 1 MiB
// journal. A paired receipt and a heavily escaped result can otherwise make
// the complete job unreadable on restart. Keep the longest usage prefix.
func (result *jobResult) fitUsageHistory() {
	if len(result.UsageEvents) == 0 || (result.StrictReview == nil && len(result.PackageCommands) == 0) {
		return
	}
	encode := json.Marshal
	if len(result.PackageCommands) != 0 {
		encode = agentJSON
	}
	encoded, err := encode(result)
	if err != nil {
		return
	}
	excess := len(encoded) - (1<<20 - 2048)
	if excess <= 0 {
		return
	}
	n := len(result.UsageEvents)
	for n > 0 && excess > 0 {
		n--
		entry, _ := json.Marshal(result.UsageEvents[n])
		excess -= len(entry) + 1
	}
	result.UsageEvents[n] = usageEvent{Sequence: result.UsageEvents[n].Sequence, Type: "limit.history", Usage: map[string]int64{}}
	result.UsageEvents = result.UsageEvents[:n+1]
}
