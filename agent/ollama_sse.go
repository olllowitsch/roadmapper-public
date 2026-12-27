package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"
)

var errOllamaSSEIdle = errors.New("Ollama Responses SSE idle timeout")

const ollamaMaxSSEFrame = 2 << 20

func (r *ollamaRun) relaySSE(ctx context.Context, cancel context.CancelCauseFunc, w http.ResponseWriter, body io.Reader) {
	idle := r.profile.inferenceSSEIdleTimeout()
	startTimer := func() *time.Timer {
		return time.AfterFunc(idle, func() { cancel(errOllamaSSEIdle) })
	}
	timer := startTimer()
	defer func() { timer.Stop() }()
	stopTimer := func() {
		if !timer.Stop() {
			<-ctx.Done()
		}
	}
	controller := http.NewResponseController(w)
	w.Header().Set("Content-Type", "text/event-stream")
	// Once upstream headers arrive, move Codex from its header wait into
	// the SSE phase immediately. No synthetic data or heartbeat is sent.
	if controller.Flush() != nil {
		return
	}

	lines := bufio.NewScanner(body)
	lines.Buffer(make([]byte, 32<<10), ollamaMaxSSEFrame)
	var frame, data bytes.Buffer
	for lines.Scan() {
		if ctx.Err() != nil {
			break
		}
		line := lines.Bytes()
		if frame.Len()+len(line)+1 > ollamaMaxSSEFrame {
			r.fail("invalid_response")
			return
		}
		frame.Write(line)
		frame.WriteByte('\n')
		if len(line) != 0 {
			if value, ok := bytes.CutPrefix(line, []byte("data:")); ok {
				data.Write(bytes.TrimPrefix(value, []byte(" ")))
				data.WriteByte('\n')
			}
			continue
		}

		var event struct {
			Type  string          `json:"type"`
			Error json.RawMessage `json:"error"`
		}
		valid := json.Unmarshal(data.Bytes(), &event) == nil
		if valid {
			if event.Type == "error" || event.Type == "response.failed" || len(event.Error) > 0 && string(event.Error) != "null" {
				r.fail(ollamaError(200, data.Bytes()))
				return
			}
			if strings.HasPrefix(event.Type, "response.") {
				stopTimer()
				if ctx.Err() != nil {
					break
				}
				r.events.Add(1)
				timer = startTimer()
			}
		}

		if _, err := w.Write(frame.Bytes()); err != nil || controller.Flush() != nil {
			return
		}
		if valid && event.Type == "response.completed" {
			return
		}
		frame.Reset()
		data.Reset()
	}
	stopTimer()
	switch {
	case errors.Is(context.Cause(ctx), errOllamaSSEIdle):
		r.fail("sse_idle_timeout")
	case ctx.Err() != nil:
		// Stop or client disconnect already cancelled inference.
	case errors.Is(lines.Err(), bufio.ErrTooLong):
		r.fail("invalid_response")
	case ollamaTimedOut(lines.Err()):
		r.fail("transport_timeout")
	case lines.Err() != nil:
		r.fail("endpoint_unavailable")
	default:
		r.fail("invalid_response")
	}
}
