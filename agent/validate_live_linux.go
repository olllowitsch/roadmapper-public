package main

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"time"
)

// Only the supervisor can send prepare and record. The private command
// always wraps model input in a draft operation, including nested objects.
func (r *reviewCopy) validationCall(ctx context.Context, operation any, out io.Writer) (string, int) {
	b := r.drafts
	var reading contextReading
	if b == nil || !b.postgres || ctx.Err() != nil || !r.limitWatch.inModelTurn() || r.testChanged ||
		loadRecord(b.dir, "context.json", &reading) != nil || !uuidPattern.MatchString(reading.Session) {
		return "", 125
	}
	data, err := agentJSON(operation)
	if err != nil {
		return "", 125
	}
	request := draftRequest{ID: rand.Text(), Payload: draftPayload{
		Session: reading.Session, Candidate: r.observed, Operation: data,
	}}
	if saveRecord(b.dir, "draft.json", request) != nil {
		return "", 125
	}
	defer os.Remove(filepath.Join(b.dir, "draft.json"))
	defer os.Remove(filepath.Join(b.dir, "draft-reply.json"))
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	ticker := time.NewTicker(processPoll)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return "", 125
		case <-ticker.C:
			var reply draftReply
			if loadRecord(b.dir, "draft-reply.json", &reply) != nil || reply.ID != request.ID {
				continue
			}
			var response validationReply
			if ctx.Err() != nil || !r.limitWatch.inModelTurn() || json.Unmarshal(reply.Body, &response) != nil || response.Valid == nil {
				return "", 125
			}
			if *response.Valid && response.Completion != nil && response.Form.Session == reading.Session {
				r.finalValidation = &response
			}
			fmt.Fprintln(out, string(reply.Body))
			if !*response.Valid {
				return "", 1
			}
			return response.Stamp, 0
		}
	}
}
