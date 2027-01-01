package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"time"
)

// Only the supervisor can fetch these instructions. No job process, shell,
// data socket or model is started for an accepted deployment or restoration.
type reconciliationOrder struct {
	Access environmentAccess    `json:"access"`
	Step   candidateInstruction `json:"step"`
}

func (o *reconciliationOrder) valid(agent string) bool {
	a, s := o.Access, o.Step
	if a.Agent != agent || a.Context != "development" || (a.Role != "CODE" && a.Role != "VALIDATE") ||
		!uuidPattern.MatchString(a.Job) || !uuidPattern.MatchString(a.Execution) || !gatewayName.MatchString(a.Access) ||
		len(a.Paths) != 1 || !gatewayPath.MatchString(a.Paths[0]) || !uuidPattern.MatchString(s.Request) ||
		s.Sequence < 1 || s.Fence == "" || len(a.Deployment) != 4 {
		return false
	}
	seen := map[string]bool{a.Paths[0]: true}
	for _, action := range []string{"plan", "restore", "migrate", "deploy"} {
		path := a.Deployment[action]
		if !gatewayPath.MatchString(path) || seen[path] {
			return false
		}
		seen[path] = true
	}
	return s.Action == "identity" || a.Deployment[s.Action] != ""
}

func (a jobAgent) reconciliationStep(ctx context.Context, request string, response map[string]json.RawMessage) *reconciliationOrder {
	payload := map[string]any{"agent_id": a.id, "event": "environment_reconcile"}
	if request != "" {
		payload["request"] = request
		payload["response"] = response
	}
	body, err := agentJSON(payload)
	if err != nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	res, err := post(ctx, a.client, strings.TrimSuffix(a.endpoint, pullPath)+reportPath, a.token, body)
	if err != nil {
		return nil
	}
	defer res.Body.Close()
	var order reconciliationOrder
	if res.StatusCode != http.StatusOK || json.NewDecoder(io.LimitReader(res.Body, 8192)).Decode(&order) != nil || !order.valid(a.id) {
		return nil
	}
	return &order
}

func (a jobAgent) monitorReconciliation(ctx context.Context) {
	ticker := time.NewTicker(heartbeatInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		if !developmentAvailable() || !trustedTestPath(gatewayDirectory, true) {
			continue
		}
		cancelled := func() bool { return ctx.Err() != nil || !developmentAvailable() }
		for order := a.reconciliationStep(ctx, "", nil); order != nil && !cancelled(); {
			var response map[string]json.RawMessage
			transport, err := order.Access.gatewayTransport()
			if err == nil {
				session := environmentSession{access: &order.Access, upstream: transport, cancelled: cancelled}
				response = session.call(order.Step)
				transport.CloseIdleConnections()
			}
			order = a.reconciliationStep(ctx, order.Step.Request, response)
		}
	}
}
