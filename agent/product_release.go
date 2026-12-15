package main

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

var releaseTagPattern = regexp.MustCompile(`^release/[1-9][0-9]{0,9}-[A-Za-z0-9-]{1,100}$`)
var releaseTimestampPattern = regexp.MustCompile(`^[1-9][0-9]{0,11}$`)

type releasePlan struct {
	Repository fileIdentity
	TagRef     string
	Target     string
	TagObject  string
}

func runProductRelease(git repositoryGit, order gitAssignment, journal, mainTip string, lock *os.File) gitResult {
	blocked := func(detail string) gitResult { return gitFailure("blocked", detail, &order.Base) }
	if mainTip != order.Base {
		return blocked("The main branch does not match the consolidated release target.")
	}
	metadata := filepath.Join(order.Repository, ".git")
	repository, found := identity(metadata)
	if !found || containsMount(metadata) || journal == "" || lock == nil {
		return blocked("The release repository or persistent Git journal could not be verified.")
	}
	for _, directory := range order.Helpers {
		resolved, err := filepath.EvalSymlinks(directory)
		if err != nil || within(resolved, order.Repository) || within(order.Repository, resolved) {
			return blocked("A reserved Codex HELPER may be using the release repository.")
		}
	}

	const planFile = "tag-plan.json"
	const verifiedFile = "tag-verified.json"
	tagRef := "refs/tags/" + order.ReleaseTag
	if !exitIs(git("symbolic-ref", "--quiet", tagRef).Run(), 1) {
		return blocked("The release tag must be a direct ref.")
	}
	refErr := git("show-ref", "--exists", tagRef).Run()
	absent := exitIs(refErr, 2)
	if refErr != nil && !absent {
		return blocked("The release tag could not be inspected.")
	}

	// The operation UUID distinguishes our tag object from a pre-existing tag
	// at the same commit, including a lightweight tag or another release.
	if missing(filepath.Join(journal, planFile)) && !absent {
		return blocked("The release tag already exists and has no matching operation journal.")
	}
	tag := git("hash-object", "-t", "tag", "-w", "--stdin")
	tag.Stdin = strings.NewReader(fmt.Sprintf("object %s\ntype commit\ntag %s\ntagger Roadmapper <roadmapper@localhost> %s +0000\n\nRoadmapper release %s\n",
		order.Base, order.ReleaseTag, order.ReleaseTimestamp, order.ID))
	out, err := tag.Output()
	tagObject := strings.TrimSpace(string(out))
	if err != nil || !commitPattern.MatchString(tagObject) {
		return blocked("Git could not record the annotated release tag object.")
	}
	plan := releasePlan{repository, tagRef, order.Base, tagObject}
	if missing(filepath.Join(journal, planFile)) {
		if saveRecord(journal, planFile, plan) != nil {
			return blocked("The release plan could not be recorded before updating Git.")
		}
	} else {
		var stored releasePlan
		if loadRecord(journal, planFile, &stored) != nil || stored != plan {
			return blocked("The repository or tag conflicts with the saved release plan.")
		}
	}

	if absent && !missing(filepath.Join(journal, verifiedFile)) {
		return blocked("The release tag disappeared after a previously verified Git transaction.")
	}
	tagAction := "verify"
	if absent {
		tagAction = "create"
	}
	// Take both ref locks. The create fails even if a concurrent writer
	// installs a tag for the same commit after the initial absence check.
	transaction := git("update-ref", "--stdin")
	transaction.Stdin = strings.NewReader(fmt.Sprintf("start\noption no-deref\nverify refs/heads/%s %s\noption no-deref\n%s %s %s\nprepare\ncommit\n",
		order.Main, order.Base, tagAction, tagRef, tagObject))
	transaction.ExtraFiles = []*os.File{lock}
	if transaction.Run() != nil {
		return blocked("The main ref or release tag conflicts with the release, or Git could not lock the refs.")
	}
	if !exitIs(git("symbolic-ref", "--quiet", tagRef).Run(), 1) ||
		!exitIs(git("symbolic-ref", "--quiet", "refs/heads/"+order.Main).Run(), 1) {
		return blocked("Git could not verify direct release refs.")
	}
	if saveRecord(journal, verifiedFile, tagObject) != nil {
		return blocked("The Git release result could not be recorded locally.")
	}
	return gitResult{Status: "published", Base: &order.Base}
}
