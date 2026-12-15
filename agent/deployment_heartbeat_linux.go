package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"unsafe"
)

var invocationPattern = regexp.MustCompile(`^[a-f0-9]{32}$`)

type deploymentHeartbeat struct {
	Invocation string `json:"invocation_id"`
	PID        int    `json:"pid"`
	AgentID    string `json:"agent_id"`
	Version    string `json:"version"`
	StartedNS  int64  `json:"started_ns"`
}

func newDeploymentHeartbeat(s *spool, invocation string) *deploymentHeartbeat {
	if s == nil || !invocationPattern.MatchString(invocation) {
		return nil
	}
	return &deploymentHeartbeat{Invocation: invocation, PID: os.Getpid()}
}

func deploymentHeartbeatStart(proof *deploymentHeartbeat) int64 {
	if proof == nil {
		return 0
	}
	// Linux CLOCK_MONOTONIC is shared with the local installer. Record the
	// start of the pull so a request already in flight cannot satisfy a check.
	const clockMonotonic = 1
	var now syscall.Timespec
	_, _, errno := syscall.Syscall(syscall.SYS_CLOCK_GETTIME, clockMonotonic, uintptr(unsafe.Pointer(&now)), 0)
	if errno != 0 {
		return 0
	}
	return now.Nano()
}

func (proof *deploymentHeartbeat) confirm(s *spool, request heartbeat, started int64) error {
	proof.AgentID = strings.ToLower(request.ID)
	proof.Version = request.Version
	proof.StartedNS = started
	file, err := os.CreateTemp(s.path, ".heartbeat-")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	err = json.NewEncoder(file).Encode(proof)
	if err = errors.Join(err, file.Close()); err != nil {
		return err
	}
	// The proof is valid only for this process and a current deployment check.
	// Atomic replacement is sufficient. There is no need to sync it to disk.
	return os.Rename(file.Name(), filepath.Join(s.path, "deployment-heartbeat.json"))
}
