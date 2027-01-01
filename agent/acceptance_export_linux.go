package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"maps"
	"reflect"
)

type exportReceipt struct {
	Operation  string `json:"operation"`
	Acceptance string `json:"acceptance"`
	Attempt    int    `json:"attempt"`
	Revision   string `json:"revision"`
	Base       string `json:"base"`
	Commit     string `json:"commit"`
	Tree       string `json:"tree"`
	BeforeTree string `json:"before_tree"`
	Document   string `json:"document_sha256"`
}

type exportStep struct {
	exportReceipt
	BaseTree string       `json:"base_tree"`
	Before   *reviewEntry `json:"before"`
	After    *reviewEntry `json:"after"`
}

type exportProof struct {
	Job       string       `json:"job"`
	Run       string       `json:"run"`
	Snapshot  string       `json:"snapshot_hash"`
	Candidate string       `json:"candidate"`
	Path      string       `json:"path"`
	Steps     []exportStep `json:"steps"`
}

// Verify raw objects, including the inspected tree before update-index. Compare
// all leaves: directory OIDs necessarily change when the export is replaced.
// Missing (e.g. pruned) objects never confer authorship.
func (b *reviewBatch) acceptanceProof(job assignment, manifest *reviewComparison) error {
	var def struct {
		Exports []exportReceipt `json:"acceptance_exports"`
		Order   struct {
			Hash string `json:"hash"`
		} `json:"milestone_review_order"`
		Snapshot struct {
			Hash string `json:"hash"`
		} `json:"review_snapshot"`
		Candidate struct {
			Chain []exportReceipt `json:"chain"`
		} `json:"milestone_review_candidate"`
	}
	order := job.MilestoneReview
	invalid := func(reason string) error {
		return fmt.Errorf("acceptance export provenance: %s: %w", reason, errTestInput)
	}
	if job.ExecutionID == "" && len(job.Definition) == 0 {
		return nil
	} // workspace probe, no review evidence
	if json.Unmarshal(job.Definition, &def) != nil {
		return invalid("invalid definition")
	}
	if len(def.Exports) == 0 && def.Order.Hash == "" && def.Snapshot.Hash == "" {
		return nil
	} // legacy orders carry no attestation
	if !testDigestPattern.MatchString(def.Order.Hash) || def.Order.Hash != def.Snapshot.Hash || len(def.Exports) != len(order.Chain) || len(def.Candidate.Chain) != len(order.Chain) {
		return invalid("missing receipt or snapshot mismatch")
	}
	proof := &exportProof{Job: job.ID, Run: order.Run, Snapshot: def.Order.Hash, Candidate: job.ExpectedCandidate, Path: exportedRoadmap}
	base, baseTree := order.MainBase, manifest.BaseTree
	b.metadata = comparisonLimit
	previous := map[string]*reviewEntry{}
	if err := b.walk(baseTree, "", previous); err != nil {
		return invalid("base unavailable")
	}
	for i, row := range def.Exports {
		entry, bound := order.Chain[i], def.Candidate.Chain[i]
		if row.Base != base || row.Revision != entry.Revision || row.Commit != entry.Commit || row.Tree != entry.Tree ||
			row.Operation != bound.Operation || row.Acceptance != bound.Acceptance || row.Attempt != bound.Attempt || row.Attempt < 1 ||
			!uuidPattern.MatchString(row.Operation) || !uuidPattern.MatchString(row.Acceptance) {
			return invalid("wrong transition or acceptance")
		}
		before, after := map[string]*reviewEntry{}, map[string]*reviewEntry{}
		if b.walk(row.BeforeTree, "", before) != nil || b.walk(row.Tree, "", after) != nil {
			return invalid("inspected or target tree unavailable for " + entry.Revision)
		}
		old, next := before[exportedRoadmap], after[exportedRoadmap]
		if !reflect.DeepEqual(old, previous[exportedRoadmap]) || next == nil || next.Mode != "100644" {
			return invalid("candidate changed the protected path or invalid export mode")
		}
		h := sha256.New()
		limit := int64(512 << 10)
		if b.read(next.OID, "blob", &limit, h) != nil || hex.EncodeToString(h.Sum(nil)) != row.Document {
			return invalid("document digest mismatch")
		}
		proof.Steps = append(proof.Steps, exportStep{row, baseTree, old, next})
		previous = map[string]*reviewEntry{exportedRoadmap: next}
		for _, tree := range []map[string]*reviewEntry{before, after} {
			maps.DeleteFunc(tree, func(name string, e *reviewEntry) bool { return e.Mode == "040000" || name == exportedRoadmap })
		}
		if !maps.EqualFunc(before, after, func(a, b *reviewEntry) bool { return *a == *b }) {
			return invalid("additional change during export")
		}
		base, baseTree = row.Commit, row.Tree
	}
	manifest.Exports = proof
	return nil
}
