package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

// This subcommand runs inside the controller namespace. It has no way to
// select a job, command line, destination socket or host filesystem path.
func claudeRelay() {
	conn, err := net.DialUnix("unix", nil, &net.UnixAddr{Name: "/bridge/mcp", Net: "unix"})
	if err != nil {
		os.Exit(1)
	}
	defer conn.Close()
	go func() { io.Copy(conn, os.Stdin); conn.CloseWrite() }()
	io.Copy(os.Stdout, conn)
}

type claudeWorkspace struct {
	root      *os.File
	directory string
	review    *reviewCopy
	job       assignment
	scratch   string          // M140.40 common test runner requests, CODE/HELPER only
	watch     *executionWatch // M10.70 activity and limit warning, may be nil
}

func (w claudeWorkspace) shell(stop func() bool) (*exec.Cmd, func()) {
	return isolateExecutorScratch(exec.Command("/bin/bash", "--noprofile", "--norc", "-s"), w.root, w.directory, w.review, w.scratch, w.job, stop)
}

func (w claudeWorkspace) execute(ctx context.Context, script string) (string, bool) {
	ctx, cancel := context.WithTimeout(ctx, 45*time.Minute)
	defer cancel()
	cmd, cleanup := w.shell(func() bool { return ctx.Err() != nil })
	if cmd == nil {
		return "Offline workspace sandbox unavailable.", true
	}
	defer cleanup()
	var data bytes.Buffer
	out := &limitedOutput{capture: func(b []byte) { data.Write(b) }}
	cmd.Stdout, cmd.Stderr = out, out
	cmd.Stdin = strings.NewReader(script)
	cmd.WaitDelay = time.Second
	if ctx.Err() != nil || cmd.Start() != nil {
		return "Offline workspace command could not start.", true
	}
	stop := context.AfterFunc(ctx, func() { cmd.Process.Kill() })
	err := cmd.Wait()
	stop()
	if ctx.Err() != nil || cmd.ProcessState == nil {
		return "Workspace command stopped or timed out.", true
	}
	if out.truncated {
		data.WriteString("\n[output truncated]")
	}
	return fmt.Sprintf("Exit %d\n%s", cmd.ProcessState.ExitCode(), data.String()), err != nil
}

// Probe the same mounts and offline filter before starting a model. Each
// subsequent call reopens and checks the pinned input, including after edits.
func (w claudeWorkspace) bridge(dir string, stream *claudeStream, stop func() bool, reviewRunner func(context.Context)) (func(context.Context), func()) {
	probe, cleanup := w.shell(stop)
	if probe == nil {
		return nil, nil
	}
	cleanup()
	path := filepath.Join(dir, "bridge")
	if os.Mkdir(path, 0700) != nil {
		return nil, nil
	}
	// Use a short Unix address even when the spool path contains long UUIDs.
	folder, err := os.Open(path)
	if err != nil {
		os.Remove(path)
		return nil, nil
	}
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: descriptorPath(folder) + "/mcp", Net: "unix"})
	if err != nil {
		folder.Close()
		os.Remove(path)
		return nil, nil
	}
	closeBridge := func() { listener.Close(); folder.Close(); os.Remove(path) }
	return func(ctx context.Context) {
		if reviewRunner != nil {
			done := make(chan struct{})
			go func() { defer close(done); reviewRunner(ctx) }()
			defer func() { <-done }()
		}
		closeListener := context.AfterFunc(ctx, func() { listener.Close() })
		defer closeListener()
		conn, err := listener.AcceptUnix()
		if err != nil {
			return
		}
		defer conn.Close()
		closeConn := context.AfterFunc(ctx, func() { conn.Close() })
		defer closeConn()
		serveClaudeTools(ctx, conn, func(ctx context.Context, script string) (string, bool) {
			if !stream.toolReady.Load() || stop() {
				return "Workspace unavailable for this session.", true
			}
			done := w.watch.begin() // a running tool call is activity
			defer done()
			output, failed := w.execute(ctx, script)
			return output + w.watch.toolNotice(), failed
		})
	}, closeBridge
}

// Narrow stdio MCP server. Only a script sent via stdin to the isolated shell
// is accepted. No environment, cwd, provider or shell options cross this API.
func serveClaudeTools(ctx context.Context, conn io.ReadWriter, run func(context.Context, string) (string, bool)) {
	scanner := bufio.NewScanner(conn)
	scanner.Buffer(nil, 1<<20)
	reply := json.NewEncoder(conn)
	initialized := false
	for scanner.Scan() {
		var req struct {
			ID              json.RawMessage
			JSONRPC, Method string
			Params          struct {
				ProtocolVersion, Name string
				Arguments             struct{ Script string }
			}
		}
		if json.Unmarshal(scanner.Bytes(), &req) != nil || req.JSONRPC != "2.0" {
			return
		}
		if len(req.ID) == 0 {
			continue
		}
		res := map[string]any{"jsonrpc": "2.0", "id": req.ID}
		switch {
		case req.Method == "initialize" && !initialized:
			initialized = true
			res["result"] = map[string]any{"protocolVersion": req.Params.ProtocolVersion, "capabilities": map[string]any{"tools": struct{}{}},
				"serverInfo": map[string]string{"name": "roadmapper", "version": version}}
		case req.Method == "ping":
			res["result"] = struct{}{}
		case initialized && req.Method == "tools/list":
			res["result"] = json.RawMessage(`{"tools":[{"name":"workspace","description":"Execute an offline Bash script in the assigned directory. No host network. Each call starts a fresh shell. Use heredocs for file edits when the role permits them.","inputSchema":{"type":"object","properties":{"script":{"type":"string","maxLength":131072}},"required":["script"],"additionalProperties":false}}]}`)
		case initialized && req.Method == "tools/call" && req.Params.Name == "workspace" && len(req.Params.Arguments.Script) > 0 && len(req.Params.Arguments.Script) <= 128<<10:
			text, failed := run(ctx, req.Params.Arguments.Script)
			res["result"] = map[string]any{"content": []map[string]string{{"type": "text", "text": text}}, "isError": failed}
		default:
			res["error"] = map[string]any{"code": -32601, "message": "Unsupported workspace request"}
		}
		if reply.Encode(res) != nil {
			return
		}
	}
}
