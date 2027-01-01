export type BatchEntry = {
  operation: string; revision: string; position: number; base: string | null; commit: string | null;
  review_gate?: ReviewGate | null;
  receipt: BatchReceipt | null; invalidated_at: string | null; acceptance_state: string | null; attempt: number | null;
};

import { type AggregateCoverage, type ReviewGate } from './milestone-review.js';
import type { MilestoneReviewTarget } from './milestone-review-policy.js';
import { isDeepStrictEqual } from 'node:util';
import type { Client } from 'pg';
import { ownReviewSession } from './code-jobs.js';
import { reviewResultBindingSql } from './review-binding.js';
import { ProjectError } from './projects.js';
import { approvedPersonalDeferral, reviewSnapshot } from './review.js';
import { criterionMarkers, strictEvidence, strictIdentitySql } from './strict-review.js';

export type Deferral = { checkpoint: string; criterion: string };
export type Criterion = { id: string; text: string };
export type BatchState = 'building' | 'review' | 'integration' | 'integrated' | 'discarded';
export type BatchReceipt = {
  acceptance: string; attempt: number; revision: string; hash: string;
  head: string; tree: string; target: string;
  review?: { job: string; attempt: number };
  criteria: { id: string; text: string; verdict: string; evidence: string; deferred_personal?: boolean }[];
};

export async function hasProvisionalDevelopment(client: Client) {
  return !!(await client.query('SELECT 1 FROM public.schema_migrations WHERE version=52')).rowCount;
}
export async function activeBatch(client: Client, project: string) {
  if (!await hasProvisionalDevelopment(client)) return false;
  return !!(await client.query(`SELECT 1 FROM public.development_runs WHERE project_id=$1
    AND batch_state IN ('building','review','integration')`, [project])).rowCount;
}

export async function requireNoPrivateBatch(client: Client, project: string) {
  if (await activeBatch(client, project)) {
    throw new ProjectError(409, 'Resolve the private batch in Development run first.');
  }
}

// A retained prefix no longer has live worktrees. Match its immutable REVIEW,
// inspected trees and original apply attempt before using it as a new basis.
export async function requireBatchEvidence(client: Client, run: string, entries: BatchEntry[],
  scope: { targets: { revision: string; checkpoint: string; milestone?: string; binding?: string; milestone_review?: MilestoneReviewTarget }[];
    deferrals?: Deferral[]; milestone_mode?: true },
  main: string | null | undefined, complete = false, applying?: string, superseded = false, aggregate?: AggregateCoverage, readOnly = false) {
  if (!entries.length) return;
  if (scope.milestone_mode) throw new ProjectError(409,'Historical private milestones are read-only.');
  const { rows } = await client.query(
    `SELECT o.operation_id, a.criterion_state, j.definition_snapshot->'review_snapshot' AS snapshot,
       r.acceptance_criteria, r.advisory_visual_review, j.review_binding->'strict_test' AS strict_test, ${strictIdentitySql()}
     FROM public.development_run_operations o JOIN public.development_runs b ON b.id=o.run_id
     JOIN public.git_operations g ON g.id=o.operation_id AND g.project_id=b.project_id AND g.status='succeeded'
     JOIN public.checkpoint_revisions r ON r.id=g.revision_id AND NOT r.batch_invalidated
     JOIN public.checkpoint_acceptances a ON a.git_operation_id=g.id AND a.base_commit=g.base_commit
     JOIN public.jobs j ON j.git_operation_id=g.id AND j.id::text=o.provisional_receipt->'review'->>'job'
       AND j.checkpoint_revision_id=r.id AND j.job_type='REVIEW' AND j.status='completed'
       AND j.assigned_agent_id=g.agent_id AND j.project_id=g.project_id AND j.workspace_id=g.workspace_id
     WHERE o.run_id=$1 AND o.invalidated_at IS NULL AND o.position < $2
       AND g.workspace_id::text=b.scope->>'workspace' AND ${ownReviewSession('j')} AND ${reviewResultBindingSql}
       AND j.review_binding->>'result_sha256'=encode(sha256(convert_to(j.result,'UTF8')),'hex')
       AND j.review_binding @> jsonb_build_object('id',a.id,'attempt',o.apply_attempt-1,
         'candidate',a.candidate_head || ':' || a.candidate_tree)
       AND j.definition_snapshot->>'review_base'=g.base_commit
       AND o.provisional_receipt @> jsonb_build_object('acceptance',a.id,'attempt',o.apply_attempt,
         'revision',g.revision_id,'head',a.candidate_head,'tree',a.candidate_tree,'target',a.target_tree)
       AND a.criterion_state->'review'=o.provisional_receipt->'review'
       AND a.criterion_state->'snapshot'=jsonb_build_object('revision',r.id,'hash',o.provisional_receipt->>'hash',
         'head',a.candidate_head,'tree',a.candidate_tree,'target',a.target_tree)`, [run, entries.length]);
  const proofs = new Map(rows.map(row => [row.operation_id, row]));
  for (const [index, entry] of entries.entries()) {
    const proof = proofs.get(entry.operation);
    const state = proof?.criterion_state;
    const receipt = entry.receipt;
    const target = scope.targets[index];
    const expected = reviewSnapshot(entry.revision, proof?.acceptance_criteria ?? '', proof?.advisory_visual_review);
    const integrating = complete && index === entries.length - 1 &&
      ['integration_blocked','integrating'].includes(entry.acceptance_state ?? '');
    const pending = entry.operation === applying && index === entries.length - 1;
    if (!receipt || !state || !main || entry.base !== main || (!pending && !entry.commit) || entry.position !== index ||
        entry.revision !== target?.revision || state.stopped || state.review_blocked ||
        (integrating ? entry.attempt! <= receipt.attempt :
          entry.acceptance_state !== (pending ? 'applying' : 'provisional') || entry.attempt !== receipt.attempt) ||
        state.verified !== receipt.attempt - 1 || receipt.review?.attempt !== state.verified ||
        !isDeepStrictEqual(expected, proof.snapshot) || receipt.hash !== expected.hash ||
        !receipt.criteria?.length || receipt.criteria.length !== expected.criteria.length ||
        expected.criteria.some((criterion, i) => {
          const item = receipt.criteria[i];
          const markers = criterionMarkers(criterion);
          if (markers.service && strictEvidence(markers, proof.strict_test, proof.strict_identity)?.state !== 'pass') return true;
          return item.id !== criterion.id || item.text !== criterion.text || state.verdicts?.[item.id] !== item.verdict ||
            !((item.verdict === 'PASS' && !markers.deferrable) || (approvedPersonalDeferral(item, target.checkpoint, scope.deferrals ?? []) &&
              (!complete || state.manual?.includes(item.id))));
        })) throw new ProjectError(409, 'Private checkpoint evidence is missing or no longer bound to the verified snapshot.');
    main = entry.commit;
  }
}
