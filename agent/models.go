package main

import (
	"context"
	"encoding/json"
	"regexp"
	"strings"
)

type modelOption struct {
	Model   string   `json:"model"`
	Efforts []string `json:"efforts"`
}

var modelName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$`)
var sensitiveModel = regexp.MustCompile(`(?i)^(sk-|[a-f0-9]{64}$)`)
var effortName = regexp.MustCompile(`^[a-z][a-z0-9_-]{0,31}$`)

func validModelName(name string) bool {
	return modelName.MatchString(name) && !sensitiveModel.MatchString(name) && !strings.Contains(name, "://")
}

// A partial list cannot establish a unique default. Consume all pages in
// the same initialized CLI, with a bounded page count and transport budget.
func readModelCatalog[T any](enc *json.Encoder, dec *json.Decoder, firstID int, hidden bool, provider string, visit func(T) bool) bool {
	var cursor *string
	for id := firstID; id < firstID+16; id++ {
		params := map[string]any{"cursor": cursor, "limit": 64, "includeHidden": hidden}
		if provider != "" {
			params["modelProvider"] = provider
		}
		var page struct {
			Data       []T
			NextCursor *string
		}
		if enc.Encode(map[string]any{"method": "model/list", "id": id, "params": params}) != nil || !readAppReply(dec, id, &page) || page.Data == nil {
			return false
		}
		for _, m := range page.Data {
			if !visit(m) {
				return false
			}
		}
		cursor = page.NextCursor
		if cursor == nil {
			return true
		}
	}
	return false
}

// Query the service CLI, never project code or a job session. Discard all
// diagnostics and descriptive fields, including provider-specific metadata.
func discoverModels(parent context.Context, binary, home string) []modelOption {
	var models []modelOption
	ok := withAppServer(parent, binary, home, func(enc *json.Encoder, dec *json.Decoder) bool {
		type catalogModel struct {
			Model                     string
			Hidden                    bool
			SupportedReasoningEfforts []struct{ ReasoningEffort string }
		}
		return readModelCatalog(enc, dec, 2, false, "", func(m catalogModel) bool {
			if m.Hidden || !validModelName(m.Model) {
				return true
			}
			option := modelOption{m.Model, []string{}}
			for _, e := range m.SupportedReasoningEfforts {
				if effortName.MatchString(e.ReasoningEffort) {
					option.Efforts = append(option.Efforts, e.ReasoningEffort)
				}
			}
			if len(option.Efforts) > 32 || len(models) >= 256 {
				return false
			}
			models = append(models, option)
			return true
		})
	})
	if !ok {
		return nil
	}
	return models
}

func (a jobAgent) reportModels(ctx context.Context, sample codexSample) {
	var models []modelOption
	if sample.report.Status == "login_present" {
		binary, _ := findCodex()
		models = discoverModels(ctx, binary, sample.report.Home)
	}
	body, _ := json.Marshal(map[string]any{"event": "codex_models", "agent_id": a.id, "models": models})
	a.sendReport(ctx, body)
}
