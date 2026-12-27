package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"syscall"
	"time"
)

// A replaceable observation, independent of billable usage and process results.
type contextReading struct {
	Session     string   `json:"session"`
	Sequence    int      `json:"sequence"`
	At          string   `json:"at"`
	Last        *int64   `json:"last"`
	Window      *int64   `json:"window"`
	Peak        *int64   `json:"peak"`
	Total       *int64   `json:"total"`
	Compactions int      `json:"compactions"`
	Times       []string `json:"times"`
}

func counter(n *int64) *int64 {
	if n == nil || *n < 0 || *n > maxSequence {
		return nil
	}
	return n
}

func (r *contextReading) observe(line []byte) {
	var envelope struct {
		Timestamp time.Time
		Type      string
		Payload   json.RawMessage
	}
	if json.Unmarshal(line, &envelope) != nil || envelope.Timestamp.IsZero() {
		return
	}
	at := envelope.Timestamp.UTC().Format("2006-01-02T15:04:05.000Z")
	switch envelope.Type {
	case "compacted":
		r.compacted(at)
	case "event_msg":
		var payload struct {
			Type string
			Info *struct {
				Last struct {
					Tokens *int64 `json:"total_tokens"`
				} `json:"last_token_usage"`
				Total struct {
					Tokens *int64 `json:"total_tokens"`
				} `json:"total_token_usage"`
				Window *int64 `json:"model_context_window"`
			}
		}
		if json.Unmarshal(envelope.Payload, &payload) != nil || payload.Type != "token_count" || payload.Info == nil {
			return
		}
		info := payload.Info
		r.Last, r.Total, r.Window = counter(info.Last.Tokens), counter(info.Total.Tokens), counter(info.Window)
		if r.Window != nil && *r.Window == 0 {
			r.Window = nil
		}
		if r.Last != nil && (r.Peak == nil || *r.Last > *r.Peak) {
			r.Peak = r.Last
		}
	default:
		return
	}
	r.Sequence++
	r.At = at
}

func (r *contextReading) compacted(at string) {
	r.Compactions++
	if len(r.Times) == 128 {
		r.Times = r.Times[1:]
	}
	r.Times = append(r.Times, at)
	r.Last, r.Window = nil, nil
}

// Large compactions can contain an entire replacement history. Codex writes
// timestamp and record type before payload. Read only those outer fields.
func (r *contextReading) oversized(prefix []byte) {
	decoder := json.NewDecoder(bytes.NewReader(prefix))
	expect := func(want any) bool { token, err := decoder.Token(); return err == nil && token == want }
	var at time.Time
	var kind string
	if expect(json.Delim('{')) && expect("timestamp") && decoder.Decode(&at) == nil && !at.IsZero() &&
		expect("type") && decoder.Decode(&kind) == nil && kind == "compacted" && expect("payload") && expect(json.Delim('{')) {
		r.At = at.UTC().Format("2006-01-02T15:04:05.000Z")
		r.compacted(r.At)
		r.Sequence++
	}
}

func openRollout(home, id string) *os.File {
	if !uuidPattern.MatchString(id) {
		return nil
	}
	root, err := os.OpenRoot(filepath.Join(home, "sessions"))
	if err != nil {
		return nil
	}
	defer root.Close()
	matches, err := fs.Glob(root.FS(), "????/??/??/rollout-*-"+id+".jsonl")
	if err != nil || len(matches) != 1 {
		return nil
	}
	f, err := root.OpenFile(matches[0], os.O_RDONLY|syscall.O_NONBLOCK|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return nil
	}
	st, err := f.Stat()
	if err != nil || !st.Mode().IsRegular() {
		f.Close()
		return nil
	}
	return f
}

// Pin the old file and its EOF before resume. Never attribute old records
// to the new job. Read complete lines, skipping oversized non-metadata items.
type rolloutCursor struct {
	file    *os.File
	partial []byte
	discard bool
	reading contextReading
	saved   int
}

func (c *rolloutCursor) read(dir string) {
	reader := bufio.NewReader(c.file)
	for {
		part, err := reader.ReadSlice('\n')
		if len(part)+len(c.partial) > codexLineLimit {
			c.discard = true
		}
		if !c.discard {
			c.partial = append(c.partial, part...)
		}
		if bytes.HasSuffix(part, []byte{'\n'}) {
			if !c.discard {
				c.reading.observe(c.partial)
			} else {
				c.reading.oversized(c.partial)
			}
			c.partial = c.partial[:0]
			c.discard = false
		}
		if err != nil && err != bufio.ErrBufferFull {
			break
		}
	}
	if c.saved != c.reading.Sequence && saveRecord(dir, "context.json", c.reading) == nil {
		c.saved = c.reading.Sequence
	}
}

func monitorRollout(home, dir, resume string, stdout *codexOutput) func() {
	cursor := rolloutCursor{}
	if resume != "" {
		cursor.file = openRollout(home, resume)
		if cursor.file == nil {
			return func() {}
		}
		if _, err := cursor.file.Seek(0, io.SeekEnd); err != nil {
			cursor.file.Close()
			return func() {}
		}
	}
	session := make(chan string, 1)
	stdout.onSession = func(id string) {
		select {
		case session <- id:
		default:
		}
	}
	done, joined := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(joined)
		defer func() {
			if cursor.file != nil {
				cursor.file.Close()
			}
		}()
		ticker := time.NewTicker(time.Second)
		defer ticker.Stop()
		update := func() {
			select {
			case id := <-session:
				cursor.reading.Session = id
			default:
			}
			id := cursor.reading.Session
			if id == "" || (resume != "" && resume != id) {
				return
			}
			if cursor.file == nil {
				cursor.file = openRollout(home, id)
			}
			if cursor.file != nil {
				cursor.read(dir)
			}
		}
		for {
			select {
			case <-done:
				update()
				return
			case <-ticker.C:
				update()
			}
		}
	}()
	return func() { close(done); <-joined }
}
