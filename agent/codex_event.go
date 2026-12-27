package main

import (
	"bufio"
	"encoding/json"
	"io"
	"strings"
)

// Carry only the fields needed by the existing control and evidence handlers.
// The reader validates the entire JSON object, including skipped values. In
// particular, quoted tool output cannot masquerade as a top-level event.
type codexEvent struct {
	kind           string
	terminal       string
	threadStarted  bool
	complete       bool
	usage          json.RawMessage
	lostUsage      bool
	thread         string
	threadConflict bool
	identity       map[string]json.RawMessage
	seenType       bool
	badType        bool
	seenThread     bool
}

// A recognizable thread declaration is handled by the binding validator
// even when truncated. It carries no usage boundary of its own.
func (event codexEvent) handledControl() bool {
	if event.terminal == "" && event.threadStarted {
		return true
	}
	if !event.complete || event.badType {
		return false
	}
	switch event.kind {
	case "item.started", "item.updated", "item.completed", "turn.started", "turn.completed", "turn.failed":
		return true
	}
	return false
}

type codexEventReader struct {
	input *bufio.Reader
	raw   []byte
	left  int
}

func readCodexEvent(input io.Reader) codexEvent {
	r := codexEventReader{input: bufio.NewReader(input)}
	var event codexEvent
	r.space()
	if r.take('{') && r.collection('}', 1, &event) {
		r.space()
		_, err := r.input.ReadByte()
		event.complete = err == io.EOF
	}
	return event
}

func (r *codexEventReader) peek() byte {
	data, _ := r.input.Peek(1)
	if len(data) == 0 {
		return 0
	}
	return data[0]
}

func (r *codexEventReader) read() byte {
	b, err := r.input.ReadByte()
	if err == nil && r.left > 0 {
		r.left--
		r.raw = append(r.raw, b)
	} else if err == nil && r.left == 0 {
		// Once the bound is exceeded the field contributes no bytes.
		r.raw, r.left = nil, -1
	}
	return b
}

func (r *codexEventReader) take(b byte) bool {
	if r.peek() != b {
		return false
	}
	r.read()
	return true
}

func (r *codexEventReader) space() {
	for {
		switch r.peek() {
		case ' ', '\t', '\r', '\n':
			r.read()
		default:
			return
		}
	}
}

// A zero limit starts a skipped value. Other values retain at most limit
// bytes while the same grammar continues validating the rest of the value.
func (r *codexEventReader) capture(limit int) {
	r.raw, r.left = nil, limit
}

func (r *codexEventReader) string() bool {
	if !r.take('"') {
		return false
	}
	for {
		switch b := r.read(); {
		case b == '"':
			return true
		case b < 0x20:
			return false
		case b == '\\':
			escape := r.read()
			if escape == 'u' {
				for range 4 {
					h := r.read()
					if !((h >= '0' && h <= '9') || (h >= 'a' && h <= 'f') || (h >= 'A' && h <= 'F')) {
						return false
					}
				}
			} else if !strings.ContainsRune(`"\/bfnrt`, rune(escape)) {
				return false
			}
		}
	}
}

func (r *codexEventReader) digits() bool {
	first := r.peek()
	for b := first; b >= '0' && b <= '9'; b = r.peek() {
		r.read()
	}
	return first >= '0' && first <= '9'
}

func (r *codexEventReader) number() bool {
	r.take('-')
	if !r.take('0') && !r.digits() {
		return false
	}
	if r.take('.') && !r.digits() {
		return false
	}
	if r.take('e') || r.take('E') {
		if !r.take('+') {
			r.take('-')
		}
		return r.digits()
	}
	return true
}

func (r *codexEventReader) value(depth int) bool {
	switch first := r.peek(); first {
	case '{', '[':
		if depth > 10000 { // encoding/json's existing nesting limit
			return false
		}
		r.read()
		close := byte('}')
		if first == '[' {
			close = ']'
		}
		return r.collection(close, depth, nil)
	case '"':
		return r.string()
	case 't':
		return r.literal("true")
	case 'f':
		return r.literal("false")
	case 'n':
		return r.literal("null")
	default:
		return r.number()
	}
}

func (r *codexEventReader) literal(literal string) bool {
	for i := range len(literal) {
		if !r.take(literal[i]) {
			return false
		}
	}
	return true
}

func (r *codexEventReader) collection(close byte, depth int, event *codexEvent) bool {
	r.space()
	if r.take(close) {
		return true
	}
	for {
		var name string
		if close == '}' {
			if event != nil {
				r.capture(6*128 + 2)
			}
			if !r.string() {
				return false
			}
			if event != nil {
				_ = json.Unmarshal(r.raw, &name)
				r.capture(0)
			}
			r.space()
			if !r.take(':') {
				return false
			}
			r.space()
		}
		if event == nil {
			if !r.value(depth + 1) {
				return false
			}
		} else if !r.field(event, name, depth+1) {
			return false
		}
		r.space()
		if r.take(close) {
			return true
		}
		if !r.take(',') {
			return false
		}
		r.space()
	}
}

func (r *codexEventReader) field(event *codexEvent, name string, depth int) bool {
	lower := strings.ToLower(name)
	switch {
	case lower == "usage":
		r.capture(codexLineLimit)
	case lower == "type", lower == "thread_id", name == "model", name == "reasoning_effort":
		r.capture(6*128 + 2)
	default:
		r.capture(0)
	}
	if !r.value(depth) {
		// At EOF an otherwise complete lifecycle type may lack its final
		// quote. The envelope remains invalid even if the type is known.
		if lower == "type" && len(r.raw) > 0 && r.raw[0] == '"' {
			if _, err := r.input.Peek(1); err == io.EOF {
				event.noteType(append(r.raw, '"'))
			}
		}
		if lower == "thread_id" {
			event.noteThread(nil)
		}
		return false
	}
	raw := json.RawMessage(r.raw)
	r.capture(0)
	switch lower {
	case "type":
		event.noteType(raw)
		name = lower
	case "thread_id":
		event.noteThread(raw)
		name = lower
	case "usage":
		event.usage, event.lostUsage = raw, len(raw) == 0
	}
	switch name {
	case "type", "thread_id", "model", "reasoning_effort":
		if event.identity == nil {
			event.identity = make(map[string]json.RawMessage)
		}
		if _, seen := event.identity[name]; seen || len(raw) == 0 {
			raw = json.RawMessage("null")
		}
		event.identity[name] = raw
	}
	return true
}

// Read through conflicting type fields so their order cannot hide a terminal
// declaration. Identical repetitions still describe a single control event.
func (event *codexEvent) noteType(raw json.RawMessage) {
	var kind string
	if json.Unmarshal(raw, &kind) != nil || kind == "" {
		event.badType = true
		return
	}
	if event.seenType && event.kind != kind {
		event.badType = true
	}
	event.kind, event.seenType = kind, true
	switch kind {
	case "turn.failed":
		event.terminal = kind
	case "turn.completed":
		if event.terminal == "" {
			event.terminal = kind
		}
	case "thread.started":
		event.threadStarted = true
	}
}

// Retain the last declaration for the legacy binding constraint and preserve
// conflicts for records that require an unambiguous thread.
func (event *codexEvent) noteThread(raw json.RawMessage) {
	var id string
	if json.Unmarshal(raw, &id) != nil || !uuidPattern.MatchString(id) {
		id = ""
	}
	if event.seenThread && !strings.EqualFold(event.thread, id) {
		event.threadConflict = true
	}
	event.thread, event.seenThread = id, true
}
