package main

import (
	"context"
	"os"
	"path/filepath"
)

type batchNonCommit struct {
	MainBase string `json:"main_base"`
	Revision string `json:"revision"`
}

func brokenBatchRef(git repositoryGit, batch *privateBatchOrder, chain []batchCommit) string {
	parent := batch.MainBase
	for _, entry := range chain {
		tip, direct := directRevisionRef(git, batch.ref(entry.Revision))
		if !direct || tip != entry.Commit ||
			gitValue(git, "rev-list", "--parents", "-n", "1", entry.Commit) != entry.Commit+" "+parent ||
			gitValue(git, "rev-parse", entry.Commit+"^{tree}") != entry.Tree {
			return entry.Revision
		}
		parent = entry.Commit
	}
	return ""
}

func batchBasisMatches(git repositoryGit, order gitAssignment, mainTip string) bool {
	if mainTip != order.Batch.MainBase {
		return false
	}
	if order.Batch.Predecessor == "" {
		return order.Base == mainTip
	}
	return brokenBatchRef(git, order.Batch, order.Batch.Prefix) == ""
}

func verifyConsolidation(ctx context.Context, git repositoryGit, order gitAssignment, plan acceptancePlan) string {
	if order.Batch == nil {
		return verifyAcceptedCheckout(ctx, git, order, plan)
	}
	tip, direct := directRevisionRef(git, order.Batch.ref(order.Revision))
	main, mainDirect := directRevisionRef(git, "refs/heads/"+order.Main)
	if !direct || tip != plan.Commit || !mainDirect || !batchBasisMatches(git, order, main) {
		return "The private checkpoint ref, predecessor or main base could not be verified."
	}
	return ""
}

func integrateBatch(ctx context.Context, git repositoryGit, order gitAssignment, journal, mainTip string, lock *os.File, recheck bool) gitResult {
	reportOrder := order
	fail := func(detail string) gitResult { return acceptanceFailure(reportOrder, detail) }
	if journal == "" || lock == nil || containsMount(filepath.Join(order.Repository, ".git")) {
		return fail("The private integration journal or repository could not be verified.")
	}
	for _, directory := range order.Helpers {
		resolved, err := filepath.EvalSymlinks(directory)
		if err != nil || within(resolved, order.Repository) || within(order.Repository, resolved) {
			return fail("A reserved Codex HELPER may be using the main checkout.")
		}
	}
	batch := order.Batch
	target := order.Acceptance.TargetCommit
	record := "integrate-" + batch.Run + "-" + target + ".json"
	if revision := brokenBatchRef(git, batch, batch.Chain); revision != "" {
		result := fail("The private refs no longer match the approved checkpoint chain.")
		// This journal is durable before advanceMain can touch the checkout
		// or commit a transaction. An unreadable record is not an absent one.
		if main, direct := directRevisionRef(git, "refs/heads/"+order.Main); direct &&
			main == batch.MainBase && mainTip == main && missing(filepath.Join(journal, record)) {
			result.Acceptance.Uncommitted = &batchNonCommit{MainBase: main, Revision: revision}
		}
		return result
	}
	var saved string
	recorded := loadRecord(journal, record, &saved) == nil && saved == batch.MainBase
	order.Base = batch.MainBase
	plan := acceptancePlan{Commit: target}
	switch {
	case mainTip == target && recorded:
		// The ref may have moved before the database received the result.
	case mainTip == batch.MainBase && !recheck:
		entries, err := listWorktrees(git)
		if err != nil || (!recorded && saveRecord(journal, record, batch.MainBase) != nil) {
			return fail("The approved integration could not be recorded.")
		}
		if detail := advanceMain(ctx, git, entries, order, plan, journal, lock); detail != "" {
			return fail(detail)
		}
	default:
		return fail("Main does not match the approved private batch base or its recorded integration.")
	}
	detail := verifyAcceptedCheckout(ctx, git, order, plan)
	result := fail(detail)
	if detail == "" {
		result.Status, result.Detail = "completed", nil
	}
	return result
}
