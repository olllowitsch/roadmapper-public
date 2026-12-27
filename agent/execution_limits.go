package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// M10.70: separate, configurable limits for one executor run.
//
//   - total: absolute runtime from the model launch preparation. Applies even
//     while the executor is active. Default 120 minutes.
//   - inactivity: time without executor work. Work is a model event (Claude
//     assistant/user/result, any non-heartbeat executor output), a running or
//     finished workspace tool call and a running or finished bound runner
//     request (common runner, REVIEW runner). Heartbeat or keep-alive events
//     alone never count; a running bound test keeps the run active for its own
//     bounded duration. Default 15 minutes.
//
// Five minutes before the total limit the supervisor journals a warning and
// adds it to every following Claude workspace tool result. On either limit
// the executor process group receives SIGTERM and, after a bounded grace
// period, SIGKILL; remaining children are always killed (no orphans). The
// run reports exit 124 with a diagnostic that names the limit. An operator
// cancel stays an immediate kill and is reported as cancelled. Worktree,
// spool output, session ID and partial results are kept; nothing is retried
// or accepted automatically.
type executionLimitsConfig struct {
	TotalMinutes      int `json:"total_minutes,omitempty"`
	InactivityMinutes int `json:"inactivity_minutes,omitempty"`
}

const (
	defaultTotalMinutes      = 120
	defaultInactivityMinutes = 15
	minTotalMinutes          = 10
	maxTotalMinutes          = 720
	executionWarningLead     = 5 * time.Minute
	executionGrace           = 30 * time.Second
	executionLimitsEnv       = "ROADMAP_EXECUTION_LIMITS"
)

type executionLimits struct {
	total, inactivity, warning, grace time.Duration
}

func defaultExecutionLimits() executionLimits {
	return executionLimits{defaultTotalMinutes * time.Minute, defaultInactivityMinutes * time.Minute, executionWarningLead, executionGrace}
}

// Limits of this supervisor process. Set once from the agent configuration
// before any job runs; tests replace it with scaled values.
var activeLimits = defaultExecutionLimits()

// resolve validates the operator configuration. Missing values use the
// defaults; the inactivity limit must stay below the total limit.
func (c *executionLimitsConfig) resolve() (executionLimits, error) {
	limits := defaultExecutionLimits()
	if c == nil {
		return limits, nil
	}
	total, inactivity := c.TotalMinutes, c.InactivityMinutes
	if total == 0 {
		total = defaultTotalMinutes
	}
	if inactivity == 0 {
		inactivity = min(defaultInactivityMinutes, total-1)
	}
	if total < minTotalMinutes || total > maxTotalMinutes {
		return limits, fmt.Errorf("execution_limits.total_minutes must be between %d and %d", minTotalMinutes, maxTotalMinutes)
	}
	if inactivity < 1 || inactivity >= total {
		return limits, errors.New("execution_limits.inactivity_minutes must be at least 1 and below total_minutes")
	}
	limits.total, limits.inactivity = time.Duration(total)*time.Minute, time.Duration(inactivity)*time.Minute
	return limits, nil
}

// The agent hands the validated limits to each job supervisor.
func (l executionLimits) environment() string {
	return fmt.Sprintf("%s=%d,%d", executionLimitsEnv, int(l.total/time.Minute), int(l.inactivity/time.Minute))
}

func parseExecutionLimits(value string) (executionLimits, error) {
	if value == "" {
		return defaultExecutionLimits(), nil
	}
	total, inactivity, ok := strings.Cut(value, ",")
	t, err1 := strconv.Atoi(total)
	i, err2 := strconv.Atoi(inactivity)
	if !ok || err1 != nil || err2 != nil {
		return defaultExecutionLimits(), errors.New("invalid execution limits")
	}
	return (&executionLimitsConfig{t, i}).resolve()
}

func (l executionLimits) describe(reason string) string {
	switch reason {
	case "total":
		return fmt.Sprintf("Development execution timed out: total runtime limit of %s reached.", minutes(l.total))
	case "inactivity":
		return fmt.Sprintf("Development execution timed out: no executor activity for %s (inactivity limit).", minutes(l.inactivity))
	}
	return ""
}

func minutes(d time.Duration) string {
	if d%time.Minute == 0 {
		return fmt.Sprintf("%d min", int(d/time.Minute))
	}
	return d.String()
}

// executionWatch decides whether a running executor has to stop. All methods
// are safe for concurrent use; a nil watch never stops and records nothing.
type executionWatch struct {
	limits    executionLimits
	start     time.Time
	cancelled func() bool
	notify    func(string)
	last      atomic.Int64 // UnixNano of the last real activity
	busy      atomic.Int32 // running workspace tool calls and bound runner requests
	warned    atomic.Bool
	mu        sync.Mutex
	fired     string
}

func newExecutionWatch(limits executionLimits, cancelled func() bool, notify func(string)) *executionWatch {
	w := &executionWatch{limits: limits, start: time.Now(), cancelled: cancelled, notify: notify}
	w.last.Store(w.start.UnixNano())
	return w
}

func (w *executionWatch) touch() {
	if w != nil {
		w.last.Store(time.Now().UnixNano())
	}
}

// begin marks a running tool call or bound test. The returned function ends it.
func (w *executionWatch) begin() func() {
	if w == nil {
		return func() {}
	}
	w.touch()
	w.busy.Add(1)
	var once sync.Once
	return func() { once.Do(func() { w.touch(); w.busy.Add(-1) }) }
}

// observe counts executor output as activity unless it consists only of
// heartbeat or keep-alive events.
func (w *executionWatch) observe(p []byte) {
	if w != nil && !heartbeatOnly(p) {
		w.touch()
	}
}

func heartbeatOnly(p []byte) bool {
	for line := range bytes.SplitSeq(p, []byte{'\n'}) {
		line = bytes.TrimSpace(line)
		if len(line) == 0 {
			continue
		}
		var event struct{ Type, Subtype string }
		if json.Unmarshal(line, &event) != nil {
			return false
		}
		kind, sub := strings.ToLower(event.Type), strings.ToLower(event.Subtype)
		switch {
		case kind == "heartbeat" || kind == "keepalive" || kind == "keep_alive" || kind == "ping":
		case kind == "system" && (sub == "heartbeat" || sub == "keepalive" || sub == "keep_alive" || sub == "ping"):
		default:
			return false
		}
	}
	return true
}

// reason returns the limit that stopped the run, if any. It is sticky:
// renewed activity after a limit was reached does not resume the run.
func (w *executionWatch) reason() string {
	if w == nil {
		return ""
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.fired != "" {
		return w.fired
	}
	now := time.Now()
	switch {
	case now.Sub(w.start) >= w.limits.total:
		w.fired = "total"
	case w.busy.Load() == 0 && now.Sub(time.Unix(0, w.last.Load())) >= w.limits.inactivity:
		w.fired = "inactivity"
	}
	return w.fired
}

// warning reports (and journals once) the final minutes before the total limit.
func (w *executionWatch) warning() bool {
	if w == nil || w.limits.warning <= 0 || w.limits.warning >= w.limits.total ||
		time.Since(w.start) < w.limits.total-w.limits.warning {
		return false
	}
	if w.warned.CompareAndSwap(false, true) && w.notify != nil {
		w.notify(fmt.Sprintf("Execution limit warning: %s remain of the %s total runtime. Finish, keep the worktree consistent and report partial results.\n",
			minutes(w.limits.warning), minutes(w.limits.total)))
	}
	return true
}

func (w *executionWatch) stop() bool {
	if w.cancelled() {
		return true
	}
	w.warning()
	return w.reason() != ""
}

// grace is the TERM period before SIGKILL: only for a reached limit, never
// for an operator cancel.
func (w *executionWatch) grace() time.Duration {
	if w == nil || w.cancelled() || w.reason() == "" {
		return 0
	}
	return w.limits.grace
}

// The final notice appended to Claude workspace tool results.
func (w *executionWatch) toolNotice() string {
	if !w.warning() {
		return ""
	}
	return fmt.Sprintf("\n[Roadmapper] Less than %s remain before the %s total runtime limit. Finish now: keep the worktree consistent and report results and open checks.",
		minutes(w.limits.warning), minutes(w.limits.total))
}

// activityWriter forwards executor output and records it as activity.
type activityWriter struct {
	out interface{ Write([]byte) (int, error) }
	w   *executionWatch
}

func (a activityWriter) Write(p []byte) (int, error) {
	a.w.observe(p)
	return a.out.Write(p)
}
