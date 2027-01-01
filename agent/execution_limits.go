package main

import (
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
//     while the executor is active. Disabled unless explicitly configured.
//   - inactivity: time without executor work. Work is a model event, a running or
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
	defaultInactivityMinutes = 15
	maxInactivityMinutes     = int((1<<63 - 1) / time.Minute)
	minTotalMinutes          = 10
	maxTotalMinutes          = 720
	turnExitLimit            = 30 * time.Second
	executionWarningLead     = 5 * time.Minute
	executionGrace           = 30 * time.Second
	executionLimitsEnv       = "ROADMAP_EXECUTION_LIMITS"
)

type executionLimits struct {
	total, inactivity, warning, grace time.Duration
}

func defaultExecutionLimits() executionLimits {
	return executionLimits{inactivity: defaultInactivityMinutes * time.Minute, grace: executionGrace}
}

// Limits of this supervisor process. Set once from the agent configuration
// before any job runs; tests replace it with scaled values.
var activeLimits = defaultExecutionLimits()

// resolve validates the operator configuration. Missing values use the
// defaults. A positive total must outlast the inactivity limit.
func (c *executionLimitsConfig) resolve() (executionLimits, error) {
	limits := defaultExecutionLimits()
	if c == nil {
		return limits, nil
	}
	total, inactivity := c.TotalMinutes, c.InactivityMinutes
	if total != 0 && (total < minTotalMinutes || total > maxTotalMinutes) {
		return limits, fmt.Errorf("execution_limits.total_minutes must be 0 or between %d and %d", minTotalMinutes, maxTotalMinutes)
	}
	if inactivity == 0 {
		inactivity = defaultInactivityMinutes
		if total > 0 {
			inactivity = min(inactivity, total-1)
		}
	}
	if inactivity < 1 || inactivity > maxInactivityMinutes {
		return limits, fmt.Errorf("execution_limits.inactivity_minutes must be between 1 and %d", maxInactivityMinutes)
	}
	if total > 0 {
		if inactivity >= total {
			return limits, errors.New("execution_limits.inactivity_minutes must be below total_minutes")
		}
		limits.total = time.Duration(total) * time.Minute
		limits.warning = executionWarningLead
	}
	limits.inactivity = time.Duration(inactivity) * time.Minute
	return limits, nil
}

// The agent hands the validated limits to each job supervisor.
func (l executionLimits) environment() string {
	if l == (executionLimits{}) {
		l = defaultExecutionLimits()
	}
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
	case "turn_exit":
		return fmt.Sprintf("Model turn ended but the executor did not finish within %s. Process and runner completion were required.", min(turnExitLimit, l.inactivity))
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
	terminal  time.Time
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

// A terminal model event is neither a process exit nor a runner receipt.
// Only a subsequent turn start may resume work. Noise on either pipe cannot
// extend the exit deadline, and a repeated terminal cannot reset it.
func (w *executionWatch) modelEvent(kind string) {
	if w == nil {
		return
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	switch kind {
	case "turn.started":
		w.terminal = time.Time{}
	case "turn.completed", "turn.failed":
		if w.terminal.IsZero() {
			w.terminal = time.Now()
		}
	}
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
	case w.limits.total > 0 && now.Sub(w.start) >= w.limits.total:
		w.fired = "total"
	case !w.terminal.IsZero() && now.Sub(w.terminal) >= min(turnExitLimit, w.limits.inactivity):
		w.fired = "turn_exit"
	case w.busy.Load() == 0 && now.Sub(time.Unix(0, w.last.Load())) >= w.limits.inactivity:
		w.fired = "inactivity"
	}
	return w.fired
}

// warning reports (and journals once) the final minutes before the total limit.
func (w *executionWatch) warning() bool {
	if w == nil || w.limits.total <= 0 || w.limits.warning <= 0 || w.limits.warning >= w.limits.total ||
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
