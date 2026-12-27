package main

import (
	"encoding/json"
	"regexp"
	"strings"
)

// This observer only receives bounded fields of terminal records. Missing
// fields are gaps and never feed execution, session recovery or accounting.
const (
	turnEvidenceLineLimit = 32 * 1024
	turnEvidenceSamples   = 32
)

var privateTurnModel = regexp.MustCompile(`(?i)(^|[/:])(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|akia[0-9a-z]{16}$|eyJ[a-z0-9_-]+\.)`)

type turnIdentity struct {
	Turn      int    `json:"turn"`
	Model     string `json:"model,omitempty"`
	Reasoning string `json:"reasoning_effort,omitempty"`
}

type turnEvidence struct {
	Version    int            `json:"version"`
	Turns      int            `json:"turns"`
	Incomplete bool           `json:"incomplete"`
	Samples    []turnIdentity `json:"samples"`
}

func (e *turnEvidence) observe(fields map[string]json.RawMessage, thread, kind string) {
	if e.Turns == maxSequence {
		e.Incomplete = true
		return
	}
	e.Turns++
	if len(fields) == 0 || thread == "" {
		e.Incomplete = true
		return
	}
	sample := decodeTurnIdentity(fields, thread, kind)
	if sample.Model == "" || sample.Reasoning == "" {
		e.Incomplete = true
	}
	if sample.Model != "" || sample.Reasoning != "" {
		sample.Turn = e.Turns
		e.retain(sample)
	}
}

func (e *turnEvidence) retain(sample turnIdentity) {
	if len(e.Samples) < turnEvidenceSamples {
		e.Samples = append(e.Samples, sample)
		return
	}
	e.Incomplete = true
	models := map[string]int{sample.Model: 1}
	reasoning := map[string]int{sample.Reasoning: 1}
	for _, existing := range e.Samples {
		models[existing.Model]++
		reasoning[existing.Reasoning]++
	}

	// Prefer a redundant observation over the sole witness to a model or
	// effort. Keep the first sample and the latest valid observation.
	last := len(e.Samples) - 1
	drop := last
	for i := last; i > 0; i-- {
		item := e.Samples[i]
		if (item.Model == "" || models[item.Model] > 1) &&
			(item.Reasoning == "" || reasoning[item.Reasoning] > 1) {
			drop = i
			break
		}
	}
	copy(e.Samples[drop:], e.Samples[drop+1:])
	e.Samples[last] = sample
}

// The shared projection marks duplicate optional fields unavailable.
func decodeTurnIdentity(fields map[string]json.RawMessage, thread, kind string) turnIdentity {
	value := func(key string) string {
		var text string
		if json.Unmarshal(fields[key], &text) != nil {
			return ""
		}
		return text
	}
	if _, present := fields["thread_id"]; value("type") != kind || (present && !strings.EqualFold(value("thread_id"), thread)) {
		return turnIdentity{}
	}
	var sample turnIdentity
	if model := value("model"); validModelName(model) && !privateTurnModel.MatchString(model) {
		sample.Model = model
	}
	if effort := value("reasoning_effort"); knownEffort.MatchString(effort) {
		sample.Reasoning = effort
	}
	return sample
}

func (e *turnEvidence) report() *turnEvidence {
	e.Version = 1
	if e.Samples == nil {
		e.Samples = []turnIdentity{}
	}
	return e
}
