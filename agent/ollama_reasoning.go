package main

import (
	"encoding/json"
	"fmt"
	"slices"
)

type ollamaDefaultEffort string

// Only these Roadmapper effort names have an exact native mapping. "none"
// means off. An omitted setting leaves the model's default in effect.
var ollamaEffortNames = []string{"none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"}

func (e *ollamaDefaultEffort) UnmarshalJSON(data []byte) error {
	var value string
	if err := json.Unmarshal(data, &value); err != nil || !slices.Contains(ollamaEffortNames, value) {
		return fmt.Errorf("invalid Ollama default_reasoning_effort")
	}
	*e = ollamaDefaultEffort(value)
	return nil
}

type ollamaThinking struct {
	Values  []json.RawMessage `json:"values"`
	Default json.RawMessage   `json:"default"`
}

func ollamaEfforts(version string, thinking ollamaThinking) []string {
	// This release was verified to expose native thinking metadata and consume
	// the think extension on stateless Responses. Older APIs may ignore it.
	if version != "0.40.25" || !slices.ContainsFunc(thinking.Values, func(value json.RawMessage) bool {
		return string(value) == string(thinking.Default)
	}) {
		return nil
	}
	var efforts []string
	for _, effort := range ollamaEffortNames {
		// [false] is the descriptor for a model without thinking.
		if effort == "none" && len(thinking.Values) == 1 {
			continue
		}
		wire := ollamaThinkValue(effort)
		if slices.ContainsFunc(thinking.Values, func(value json.RawMessage) bool { return string(value) == string(wire) }) {
			efforts = append(efforts, effort)
		}
	}
	return efforts
}

func ollamaThinkValue(effort string) json.RawMessage {
	if effort == "none" {
		return json.RawMessage("false")
	}
	value, _ := json.Marshal(effort)
	return value
}

func ollamaSupportsEffort(efforts []string, selected string) bool {
	return selected == "" || slices.Contains(efforts, selected)
}
