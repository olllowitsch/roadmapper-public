package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
)

// M160.60 F1: the server binds the frozen assignment by the SHA-256 of its
// UTF-8 bytes (assignment_sha256, src/assignment-delivery.ts). The supervisor
// verifies the received or spooled text before it composes stdin. Older
// servers send no fingerprint, and Shell scripts are not AI assignments.
func (job assignment) deliveredAssignment() string {
	if job.AssignmentText != "" {
		return job.AssignmentText
	}
	return "Selected project context (JSON document array):\n" + string(job.Context) + "\n\nTask:\n" + job.Prompt
}

func (job assignment) assignmentIntact() bool {
	if job.AssignmentSHA256 == "" {
		return true
	}
	if job.Executor == "shell" || !testDigestPattern.MatchString(job.AssignmentSHA256) {
		return false
	}
	sum := sha256.Sum256([]byte(job.deliveredAssignment()))
	return hex.EncodeToString(sum[:]) == job.AssignmentSHA256
}

// M160.60 F3: the Responses relay carries the CLI input as a JSON string.
// Count the supervisor instructions and assignment in that encoding, plus the
// existing reserve, before the CLI is spawned. The relay keeps its own check
// of the complete request, including the CLI's framing, after spawn.
const ollamaInputReserve = 4096

func ollamaRelayBytes(input string) int {
	var encoded bytes.Buffer
	encoder := json.NewEncoder(&encoded)
	encoder.SetEscapeHTML(false)
	if encoder.Encode(input) != nil {
		return -1
	}
	return encoded.Len() - 1 // Encode appends a newline.
}

// ollamaBudget returns a diagnostic with the measured size and applicable
// limit when the input cannot fit, otherwise "".
func ollamaBudget(input string, limit int) string {
	size := ollamaRelayBytes(input)
	if size >= 0 && size <= limit-ollamaInputReserve {
		return ""
	}
	return fmt.Sprintf("Ollama input has %d bytes as JSON-encoded relay text (supervisor instructions and assignment). "+
		"With the reserve of %d it exceeds the verified num_ctx of %d. The CLI was not started. Nothing was shortened or split.",
		size, ollamaInputReserve, limit)
}
