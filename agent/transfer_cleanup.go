package main

import (
	"fmt"
	"os"
	"path/filepath"
)

type transferReceipt struct {
	AgentID       string `json:"agent_id"`
	JobID         string `json:"job_id"`
	ExecutionID   string `json:"execution_id"`
	FinishedAt    string `json:"finished_at"`
	FinalSequence int    `json:"final_sequence"`
}

// Only the duplicate live transfer blocks of Shell jobs are removed here.
// The committed central result and individual sequence records remain intact.
func (a jobAgent) clearTransferredShellBlocks(dir string) {
	var receipt transferReceipt
	var acknowledged bool
	var job assignment
	var result jobResult
	if _, ok := identity(dir); !ok ||
		loadRecord(dir, "ack.json", &acknowledged) != nil || !acknowledged ||
		loadRecord(dir, "transfer-ack.json", &receipt) != nil || receipt.AgentID != a.id ||
		loadRecord(dir, "order.json", &job) != nil || !job.valid() || job.Executor != "shell" ||
		job.ID != filepath.Base(dir) || receipt.JobID != job.ID || receipt.ExecutionID != job.ExecutionID ||
		loadRecord(dir, "result.json", &result) != nil || result.OutputCount == nil ||
		receipt.FinalSequence != *result.OutputCount || receipt.FinalSequence < 1 ||
		receipt.FinishedAt != result.FinishedAt || result.FinishedAt == "" ||
		syncDirectory(dir) != nil {
		return
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	// Enumerate existing files, so an untrusted sequence count cannot cause an unbounded loop.
	var checked []string
	for _, entry := range entries {
		name := entry.Name()
		var sequence int
		if n, _ := fmt.Sscanf(name, "output-%d.json", &sequence); n != 1 ||
			sequence < 1 || sequence > receipt.FinalSequence || blockName(sequence) != name {
			continue
		}
		var block outputBlock
		if loadRecord(dir, name, &block) != nil || block.Sequence != sequence ||
			(block.Stream != "stdout" && block.Stream != "stderr") || len(block.Content) == 0 {
			return
		}
		checked = append(checked, name)
	}
	for _, name := range checked {
		if err := os.Remove(filepath.Join(dir, name)); err != nil && !os.IsNotExist(err) {
			break
		}
	}
	_ = syncDirectory(dir)
}
