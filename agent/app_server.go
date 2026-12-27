package main

import (
	"context"
	"encoding/json"
	"io"
	"os/exec"
	"syscall"
	"time"
)

// The CLI owns its authentication. Keep its diagnostics and RPC envelopes local.
func withAppServer(parent context.Context, binary, home string, run func(*json.Encoder, *json.Decoder) bool) bool {
	if !validCodexHome(home) || binary == "" {
		return false
	}
	return withJobAppServer(parent, binary, home, codexEnv(home), nil, run)
}

func withJobAppServer(parent context.Context, binary, directory string, env, policy []string, run func(*json.Encoder, *json.Decoder) bool) bool {
	ctx, cancel := context.WithTimeout(parent, 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, binary, append(append([]string{"app-server"}, policy...), "--stdio")...)
	cmd.Dir, cmd.Env = directory, env
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
	in, err := cmd.StdinPipe()
	if err != nil {
		return false
	}
	out, err := cmd.StdoutPipe()
	if err != nil || cmd.Start() != nil {
		return false
	}
	defer func() { cancel(); in.Close(); cmd.Wait() }()
	enc := json.NewEncoder(in)
	dec := json.NewDecoder(io.LimitReader(out, 2<<20))
	if enc.Encode(map[string]any{"method": "initialize", "id": 1, "params": map[string]any{"clientInfo": map[string]string{"name": "roadmapper", "version": "1"}}}) != nil || !readAppReply(dec, 1, &struct{}{}) {
		return false
	}
	if enc.Encode(map[string]string{"method": "initialized"}) != nil {
		return false
	}
	return run(enc, dec)
}

func readAppReply(dec *json.Decoder, id int, result any) bool {
	for {
		var r struct {
			ID     *int
			Error  json.RawMessage
			Result json.RawMessage
		}
		if dec.Decode(&r) != nil {
			return false
		}
		if r.ID == nil {
			continue
		}
		return *r.ID == id && r.Error == nil && len(r.Result) > 0 && string(r.Result) != "null" && json.Unmarshal(r.Result, result) == nil
	}
}
