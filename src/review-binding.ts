import type { Client } from 'pg';
import { isDeepStrictEqual } from 'node:util';
import type { Acceptance } from './acceptance.js';
import { codeWorktree } from './code-jobs.js';
import { reviewSnapshot } from './review.js';

type Worktree = NonNullable<Awaited<ReturnType<typeof codeWorktree>>>;

export function candidateIdentity(head: string | null, tree: string | null, base: string) {
  const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
  return head && tree && oid.test(head) && oid.test(tree) && head.length === base.length && tree.length === base.length
    ? head + ':' + tree : null;
}

export function reviewAssignment(check: Pick<Acceptance, 'id' | 'attempt'>, proof: Worktree,
  workspace: string, candidate: string | null) {
  return { version: 1, id: check.id, attempt: check.attempt, candidate, revision: proof.revision_id,
    operation: proof.id, workspace, agent: proof.agent_id, directory: proof.worktree, base: proof.base_commit };
}

export const reviewBindingUnavailable =
  'REVIEW candidate binding is missing or stale. Check the current candidate and start a fresh REVIEW.';

// The caller holds the project lock. At launch and finish the acceptance row
// must still be the same ready observation used to prepare the assignment.
export async function currentReviewBinding(client: Client, job: string) {
  const { rows: [row] } = await client.query(
    `SELECT j.project_id, j.checkpoint_revision_id, j.git_operation_id, j.workspace_id, j.assigned_agent_id,
       j.working_directory, j.definition_snapshot AS snapshot, j.review_binding->'assignment' AS assignment,
       a.id, a.attempt, a.base_commit, a.candidate_head, a.candidate_tree
     FROM public.jobs j JOIN public.checkpoint_acceptances a ON a.git_operation_id=j.git_operation_id
     WHERE j.id=$1 AND a.state='ready'`, [job]);
  if (!row?.assignment) return false;
  const proof = await codeWorktree(client, row.project_id, row.checkpoint_revision_id, row.workspace_id, true);
  if (!proof || proof.id !== row.git_operation_id || proof.worktree !== row.working_directory ||
      proof.agent_id !== row.assigned_agent_id || proof.base_commit !== row.base_commit) return false;
  const candidate = candidateIdentity(row.candidate_head, row.candidate_tree, proof.base_commit);
  return !!candidate && (!row.snapshot?.package_review_candidate || row.snapshot.package_review_candidate === candidate) &&
    row.snapshot?.review_binding_version === 1 && row.snapshot.review_environment === 1 && row.snapshot.review_base === proof.base_commit &&
    (row.snapshot.expected_candidate === candidate ||
      (row.snapshot.review_candidate_deferred === true && !('expected_candidate' in row.snapshot))) &&
    isDeepStrictEqual(row.snapshot.review_snapshot, reviewSnapshot(proof.revision_id, String(proof.definition_snapshot.acceptance_criteria),
      proof.definition_snapshot.advisory_visual_review)) &&
    isDeepStrictEqual(row.assignment, reviewAssignment(row, proof, row.workspace_id, candidate));
}

// Keep completed pre-upgrade evidence readable. New results must match both
// the pre-execution receipt and a later independent inspection of that candidate.
// A relocated import retains its original scope as historical evidence.
export const reviewResultBindingSql = `((NOT (j.definition_snapshot ? 'review_binding_version') AND NOT (j.review_binding ? 'assignment')) OR (
  j.definition_snapshot->'review_binding_version' = '1'::jsonb AND
  ((j.review_binding->'assignment') - ARRAY['agent','directory']) = jsonb_build_object(
    'version', 1, 'id', a.id, 'attempt', j.review_binding->'assignment'->'attempt',
    'candidate', j.review_binding->>'candidate', 'revision', j.checkpoint_revision_id,
    'operation', j.git_operation_id, 'workspace', j.workspace_id, 'base', j.definition_snapshot->>'review_base')
  AND (j.review_binding->'assignment' @> jsonb_build_object('agent', j.assigned_agent_id, 'directory', j.working_directory)
    OR (coalesce((to_jsonb(j)->>'imported_history')::boolean,false)
      AND j.review_binding->'inspection' = ((j.review_binding - ARRAY['inspection','package_regressions']) || jsonb_build_object('job', j.id))))
  AND j.review_binding->'assignment'->'attempt' = to_jsonb(
    CASE WHEN jsonb_typeof(j.review_binding->'attempt')='number' THEN
      (j.review_binding->>'attempt')::numeric - 1 END)
  AND (j.review_binding->>'candidate'=j.definition_snapshot->>'expected_candidate'
    OR (j.definition_snapshot->'review_candidate_deferred'='true'::jsonb
      AND NOT (j.definition_snapshot ? 'expected_candidate')))
  AND (NOT (j.definition_snapshot ? 'package_review_candidate')
    OR j.definition_snapshot->>'package_review_candidate'=j.review_binding->>'candidate')
  AND j.review_binding->>'reported_candidate'=j.review_binding->>'candidate'
  AND j.review_binding->>'result_sha256' IS NOT NULL AND j.review_binding->>'diagnostic' IS NULL
))`;
