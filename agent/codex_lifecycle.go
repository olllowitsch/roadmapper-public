package main

import "strings"

// Lifecycle state belongs to the exec process and is independent of the
// optional turn observer. Only an unambiguous thread.started confirms a session.
type codexLifecycle struct {
	onSession func(string)
	bindingID string
	session   string
	pending   bool
	invalid   bool
	completed bool
	failed    bool
}

func (state *codexLifecycle) confirmedSession() string {
	if state.pending || state.invalid {
		return ""
	}
	return state.session
}

// All declarations on the record are evaluated before admitting its terminal
// boundary. A rejected terminal cannot contribute counters or establish success.
func (state *codexLifecycle) validateLifecycle(event codexEvent) bool {
	if event.threadStarted {
		state.validateThreadStart(event)
	}
	if event.terminal == "" {
		return false
	}
	if event.seenThread && (event.threadConflict || !state.matchThread(event.thread)) {
		state.invalid = true
	}
	validEnvelope := event.complete && !event.badType
	state.failed = state.failed || event.terminal == "turn.failed" || !validEnvelope
	if !validEnvelope || state.invalid {
		return false
	}
	state.completed = state.completed || event.terminal == "turn.completed"
	return true
}

func (state *codexLifecycle) validateThreadStart(event codexEvent) {
	// The accepted decoder used the last ID. Keep its rejection of a
	// foreign or malformed last ID. Conflicting fields also require a new
	// unambiguous confirmation before the binding can be used again.
	if (event.complete || event.seenThread) && !state.matchThread(event.thread) {
		state.invalid = true
	}
	if state.invalid {
		return
	}
	state.pending = !event.complete || event.badType || event.threadConflict
	if !state.pending {
		state.session = strings.ToLower(event.thread)
		if state.onSession != nil {
			state.onSession(state.session)
		}
	}
}

func (state *codexLifecycle) matchThread(id string) bool {
	if id == "" || (state.bindingID != "" && !strings.EqualFold(state.bindingID, id)) {
		return false
	}
	state.bindingID = id
	return true
}
