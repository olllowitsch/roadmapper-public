package main

import (
	"context"
	"os"
	"path/filepath"
	"strings"
)

// The central database has the result and authorized cleanup. The local ACK
// proves that the spool is no longer needed for report replay.
func (a jobAgent) purgeAcknowledgedStdout(ctx context.Context, request cancellation) {
	dir := filepath.Join(a.spool.path, request.ID)
	if !missing(dir) {
		var acknowledged bool
		var job assignment
		var result jobResult
		if _, ok := identity(dir); !ok ||
			loadRecord(dir, "ack.json", &acknowledged) != nil || !acknowledged ||
			loadRecord(dir, "order.json", &job) != nil || job.ID != request.ID || job.ExecutionID != request.ExecutionID ||
			job.Executor != "codex" || loadRecord(dir, "result.json", &result) != nil || strings.TrimSpace(result.Result) == "" {
			return
		}
		if result.Stdout != nil {
			result.Stdout = nil
			if saveRecord(dir, "result.json", result) != nil {
				return
			}
		}
		if result.OutputCount != nil {
			for sequence := 1; sequence <= *result.OutputCount; sequence++ {
				name := blockName(sequence)
				if missing(filepath.Join(dir, name)) {
					continue
				}
				var block outputBlock
				if loadRecord(dir, name, &block) != nil || block.Sequence != sequence {
					return
				}
				if block.Stream == "stdout" && os.Remove(filepath.Join(dir, name)) != nil {
					return
				}
			}
		}
		if syncDirectory(dir) != nil {
			return
		}
	}
	a.report(ctx, event{a.id, request.ID, request.ExecutionID, "stdout_purged"})
}
