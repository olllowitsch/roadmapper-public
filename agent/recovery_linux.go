package main

import (
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

type linuxProcess struct {
	PID   int    `json:"pid"`
	Ticks uint64 `json:"start_ticks"`
}

type controlGroup struct {
	Path   string `json:"path"`
	Device uint64 `json:"device"`
	Inode  uint64 `json:"inode"`
}

type executionProcess struct {
	BootID     string        `json:"boot_id"`
	Launch     string        `json:"launch_id"`
	StartedAt  string        `json:"started_at"`
	Supervisor linuxProcess  `json:"supervisor"`
	Executor   linuxProcess  `json:"executor"`
	Group      *controlGroup `json:"control_group,omitempty"`
}

func (p executionProcess) supervisorValid(launch, started string) bool {
	_, err := time.Parse(time.RFC3339Nano, started)
	return err == nil && launch != "" && p.Launch == launch && p.StartedAt == started &&
		uuidPattern.MatchString(p.BootID) && p.Supervisor.PID > 1 && p.Supervisor.Ticks > 0
}

func (p executionProcess) valid(launch, started string) bool {
	return p.supervisorValid(launch, started) && p.Executor.PID > 1 &&
		p.Supervisor.PID != p.Executor.PID && p.Executor.Ticks >= p.Supervisor.Ticks
}

func bootID() string {
	data, _ := os.ReadFile("/proc/sys/kernel/random/boot_id")
	return strings.TrimSpace(string(data))
}

func processStat(pid int) ([]string, error) {
	data, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
	if err != nil {
		return nil, err
	}
	// The command name may contain spaces and closing parentheses. The
	// remaining fields begin at field 3; field 22 is the start time.
	fields := strings.Fields(string(data[strings.LastIndexByte(string(data), ')')+1:]))
	if len(fields) <= 19 {
		return nil, errors.New("incomplete Linux process identity")
	}
	return fields, nil
}

func identifyProcess(pid int) linuxProcess {
	process := linuxProcess{PID: pid}
	if fields, err := processStat(pid); err == nil {
		process.Ticks, _ = strconv.ParseUint(fields[19], 10, 64)
	}
	return process
}

func (p linuxProcess) gone() bool {
	fields, err := processStat(p.PID)
	if err != nil {
		return errors.Is(err, os.ErrNotExist)
	}
	ticks, err := strconv.ParseUint(fields[19], 10, 64)
	return err == nil && ticks > 0 && (ticks != p.Ticks || fields[0] == "Z" || fields[0] == "X")
}

// Only the installer-supported, non-delegated services on unified cgroup v2 are used
// as evidence. setsid does not move children out of this control group.
func serviceGroup() *controlGroup {
	data, err := os.ReadFile("/proc/self/cgroup")
	path, unified := strings.CutPrefix(strings.TrimSpace(string(data)), "0::")
	unit := filepath.Base(path)
	if err != nil || !unified || !filepath.IsAbs(path) || filepath.Clean(path) != path ||
		(unit != "roadmapper-agent.service" && unit != "roadmapper-local-agent.service") {
		return nil
	}
	info, err := os.Stat(filepath.Join("/sys/fs/cgroup", path))
	if err != nil {
		return nil
	}
	stat := info.Sys().(*syscall.Stat_t)
	return &controlGroup{path, stat.Dev, stat.Ino}
}

func (p executionProcess) interrupted(currentBoot string, currentGroup *controlGroup) bool {
	if !uuidPattern.MatchString(currentBoot) {
		return false
	}
	if p.BootID != currentBoot {
		return true
	}
	// Losing the supervisor and executor on the same boot does not
	// establish that their descendants ended. Require a replaced cgroup
	// at the same path on the same filesystem as additional evidence.
	old := p.Group
	return p.valid(p.Launch, p.StartedAt) && old != nil && currentGroup != nil && old.Path == currentGroup.Path &&
		old.Device == currentGroup.Device && old.Inode > 0 && old.Inode != currentGroup.Inode &&
		p.Supervisor.gone() && p.Executor.gone()
}

func recoverInterruption(dir, launch string) {
	recoverExecution(dir, launch, bootID(), serviceGroup())
}

func recoverExecution(dir, launch, boot string, group *controlGroup) {
	var result jobResult
	if !errors.Is(loadRecord(dir, "result.json", &result), os.ErrNotExist) {
		return
	}
	var started string
	var process executionProcess
	var spawn bool
	if loadRecord(dir, "spawn.json", &spawn) != nil || !spawn ||
		loadRecord(dir, "start.json", &started) != nil {
		recoverReviewPreparation(dir, launch, boot, group)
		return
	}
	var runner executionProcess
	runnerErr := loadRecord(dir, "test-process.json", &runner)
	switch {
	case runnerErr == nil:
		if !runner.supervisorValid(launch, runner.StartedAt) || runner.StartedAt < started || !runner.interrupted(boot, group) {
			return
		}
	case !errors.Is(runnerErr, os.ErrNotExist):
		return
	default:
		if loadRecord(dir, "process.json", &process) != nil || !process.valid(launch, started) || !process.interrupted(boot, group) {
			return
		}
	}
	// Recheck after the process-tree evidence: a supervisor may have
	// saved a final report just before its service group disappeared.
	if !errors.Is(loadRecord(dir, "result.json", &result), os.ErrNotExist) {
		return
	}
	var order assignment
	if loadRecord(dir, "order.json", &order) == nil && order.ReviewEnvironment && cleanupReview(dir) != nil {
		return
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	count := 0
	for _, entry := range entries {
		if !strings.HasPrefix(entry.Name(), "output-") {
			continue
		}
		count++
		var block outputBlock
		if entry.Name() != blockName(count) || loadRecord(dir, entry.Name(), &block) != nil ||
			block.Sequence != count || len(block.Content) == 0 || len(block.Content) > 32*1024 ||
			(block.Stream != "stdout" && block.Stream != "stderr") {
			return
		}
	}
	final := jobFailure("execution_interrupted")
	var job assignment
	if loadRecord(dir, "order.json", &job) == nil && job.Test != nil {
		var reason string
		switch err := loadRecord(dir, "test-result.json", &reason); {
		case errors.Is(err, os.ErrNotExist):
			if saveRecord(dir, "test-result.json", "execution_interrupted") != nil {
				return
			}
		case err != nil:
			return
		}
		var codex jobResult
		if loadRecord(dir, "codex-result.json", &codex) == nil && codex.CodexFinishedAt != "" {
			final = &codex
		}
	}
	final.FinishedAt = max(started, final.FinishedAt, stamp())
	final.OutputCount = &count
	if saveRecord(dir, "result.json", final) != nil {
		log.Print("Interrupted Job result could not be recorded")
	}
}
