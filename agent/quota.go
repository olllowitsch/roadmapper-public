package main

import (
	"context"
	"encoding/json"
	"path/filepath"
	"sync/atomic"
	"time"
)

type quotaWindow struct {
	Slot    string  `json:"slot"`
	Minutes int     `json:"minutes"`
	Used    float64 `json:"used_percent"`
	Reset   *int64  `json:"resets_at"`
}

type rpcWindow struct {
	WindowDurationMins *int
	UsedPercent        *float64
	ResetsAt           *int64
}

type rpcBucket struct {
	LimitId            *string
	Primary, Secondary *rpcWindow
}

func readQuota(ctx context.Context, binary, home string) ([]quotaWindow, bool) {
	windows := []quotaWindow{}
	ok := withAppServer(ctx, binary, home, func(enc *json.Encoder, dec *json.Decoder) bool {
		if enc.Encode(map[string]any{"id": 2, "method": "account/rateLimits/read", "params": map[string]bool{"excludeResetCreditDetails": true}}) != nil {
			return false
		}
		var result struct {
			RateLimits          *rpcBucket
			RateLimitsByLimitId map[string]json.RawMessage
		}
		if !readAppReply(dec, 2, &result) {
			return false
		}
		bucket := result.RateLimits
		if result.RateLimitsByLimitId != nil {
			bucket = nil
			if raw, present := result.RateLimitsByLimitId["codex"]; present && json.Unmarshal(raw, &bucket) != nil {
				return false
			}
		}
		if bucket == nil || (bucket.LimitId != nil && *bucket.LimitId != "codex") {
			return true
		}
		for _, slot := range []struct {
			name string
			w    *rpcWindow
		}{{"primary", bucket.Primary}, {"secondary", bucket.Secondary}} {
			w := slot.w
			if w == nil || w.WindowDurationMins == nil || w.UsedPercent == nil {
				continue
			}
			if *w.WindowDurationMins <= 0 || *w.WindowDurationMins > 2147483647 || *w.UsedPercent < 0 || *w.UsedPercent > 100 || (w.ResetsAt != nil && (*w.ResetsAt <= 0 || *w.ResetsAt > 253402300799)) {
				return false
			}
			windows = append(windows, quotaWindow{slot.name, *w.WindowDurationMins, *w.UsedPercent, w.ResetsAt})
		}
		return true
	})
	if !ok {
		return nil, false
	}
	return windows, true
}

type quotaObservation struct {
	At      string        `json:"queried_at"`
	Status  string        `json:"status"`
	Windows []quotaWindow `json:"windows"`
}

type quotaKey struct{ executor, provider string }
type quotaReadings = atomic.Pointer[map[quotaKey]*quotaObservation]

func (a jobAgent) monitorQuota(ctx context.Context) {
	ticker := time.NewTicker(5 * time.Minute)
	defer ticker.Stop()
	for ctx.Err() == nil {
		samples := make(map[quotaKey]*quotaObservation)
		for _, adapter := range adapters {
			c := adapter.Discover()
			if c.Quota != "windows" {
				continue
			}
			at := time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
			windows, ok := adapter.Quota(ctx, filepath.Join(a.spool.path, c.Executor))
			if windows == nil {
				windows = []quotaWindow{}
			}
			status := "ok"
			if !ok {
				status, windows = "error", []quotaWindow{}
			}
			samples[quotaKey{c.Executor, stringValue(c.Provider)}] = &quotaObservation{at, status, windows}
			// Only the original Codex service may feed the existing weekly reserve.
			if c.Executor == "codex" && c.Provider == nil {
				body, _ := json.Marshal(map[string]any{"event": "codex_quota", "agent_id": a.id, "queried_at": at, "status": status, "bucket": "codex", "windows": windows})
				a.sendReport(ctx, body)
			}
		}
		if a.quotas != nil {
			a.quotas.Store(&samples)
		}
		// Failed RPCs and rejected reports wait for the next regular sample.
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}
