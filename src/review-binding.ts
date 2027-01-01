import { reviewPrefix } from './code-packages.js';
import { isDeepStrictEqual } from 'node:util';
import type { Acceptance } from './acceptance.js';
import { codeWorktree } from './code-jobs.js';
import { originalReviewSnapshot, reviewSnapshot } from './review.js';
import { definitionHeader, intactAssignment } from './assignment-delivery.js';
import type { CheckpointPlan } from './checkpoint-plans.js';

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

// The frozen first JSON record is common to manual, focused and coherent
// assignments. It distinguishes the two contracts even if all criteria are
// shared. The old prompt contained the full plan but assigned prefix tests.
export function boundPackageSnapshot(full: ReturnType<typeof reviewSnapshot>, plan: CheckpointPlan,
  count: number, saved: Record<string, unknown>, text: string) {
  const snapshot = originalReviewSnapshot(full, plan, count, saved.review_snapshot);
  if (!snapshot || saved.id !== full.revision || saved.review_binding_version !== 1 || saved.review_environment !== 1 ||
      !Number.isSafeInteger(count) || count < 1 || count > plan.work_packages.length ||
      !intactAssignment(text, saved.assignment_sha256) || !text.startsWith(definitionHeader)) return;
  let order;
  try { order = JSON.parse(text.slice(definitionHeader.length).split('\n', 1)[0]); } catch { return; }
  const orderedPlan = snapshot.hash === full.hash ? plan : reviewPrefix(plan, count);
  if (!order || !isDeepStrictEqual(order.development_plan, orderedPlan) ||
      !['id','review_base','review_environment','review_binding_version','review_snapshot','package_review','review_tests',
        'plan_release','expected_candidate','package_review_candidate'].every(key => isDeepStrictEqual(order[key], saved[key]))) return;
  return snapshot;
}

// The caller holds the project lock. At launch and finish the acceptance row
// must still be the same ready observation used to prepare the assignment.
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
