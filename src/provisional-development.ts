import { checkFixesGitEvidence, checkAggregateGitEvidence } from './development-runs.js';
import { requireMilestoneReceipt, type AggregateCoverage, type ReviewGate } from './milestone-review.js';
import type { MilestoneReviewTarget } from './milestone-review-policy.js';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Client } from 'pg';
import { ownReviewSession } from './code-jobs.js';
import { reviewResultBindingSql } from './review-binding.js';
import type { Acceptance } from './acceptance.js';
import type { verifyCriteria } from './criteria.js';
import { ProjectError } from './projects.js';
import { approvedPersonalDeferral, isDeferrablePersonal, reviewSnapshot } from './review.js';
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

export function deferralSnapshot(revision: string, source: string, advisory: string | null) {
  const { hash, criteria } = reviewSnapshot(revision, source, advisory);
  return { hash, criteria: criteria.filter(isDeferrablePersonal) };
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

// The REVIEW and inspected candidate must already have passed the regular verifier.
// A personal decision is tracked separately from the original criterion verdict.
export function provisionalReceipt(checked: Acceptance, verified: Awaited<ReturnType<typeof verifyCriteria>>,
  approved: Deferral[], checkpoint: string, candidates: Criterion[]): BatchReceipt | undefined {
  const { review, state } = verified ?? {};
  if (!review || !state?.snapshot || !state.review || state.stopped || state.review_blocked ||
      state.verified !== checked.attempt || !review.criteria.length) return;
  if (!review.criteria.every(item => item.verdict === 'PASS' && !isDeferrablePersonal(item) ||
      approvedPersonalDeferral(item, checkpoint, approved) && candidates.some(candidate => candidate.id === item.id))) return;
  return { acceptance: checked.id, attempt: checked.attempt + 1, ...state.snapshot, review: state.review,
    criteria: review.criteria };
}

export async function privateGitOrder(client: Client, operation: string, integrate = false) {
  if (!await hasProvisionalDevelopment(client)) return;
  const { rows: [entry] } = await client.query(
    `SELECT r.id AS run, r.main_base, r.scope, o.position, a.state='applying' AS applying,
       prior.revision_id AS predecessor
     FROM public.development_run_operations o JOIN public.development_runs r ON r.id=o.run_id
     LEFT JOIN public.checkpoint_acceptances a ON a.git_operation_id=o.operation_id
     LEFT JOIN public.development_run_operations p ON p.run_id=r.id AND p.position=o.position-1 AND p.invalidated_at IS NULL
     LEFT JOIN public.git_operations prior ON prior.id=p.operation_id
     WHERE o.operation_id=$1 AND o.invalidated_at IS NULL AND r.batch_state IS NOT NULL`, [operation]);
  if (!entry) return;
  const basis = { run: entry.run, main_base: entry.main_base ?? '', predecessor: entry.predecessor ?? '' };
  if (!integrate && !entry.applying && !entry.position) return basis;
  const entries = await batchEntries(client, entry.run);
  const rows = entries.filter(row => integrate || row.position < entry.position);
  if (rows.length !== entry.position + Number(integrate) || rows.some((row, i) => row.position !== i || !row.commit || !row.receipt))
    throw new ProjectError(409, 'Private Git history is incomplete.');
  const fixes = await checkFixesGitEvidence(client, operation, integrate, entry.applying) ||
    integrate && await checkAggregateGitEvidence(client, operation);
  // A queued private commit or integration can predate the current verifier.
  if (!fixes) await requireBatchEvidence(client, entry.run, entry.applying ? entries : rows, entry.scope, entry.main_base,
    integrate, entry.applying ? operation : undefined);
  const chain = rows.map(row => ({ revision: row.revision, commit: row.commit, tree: row.receipt!.target }));
  return integrate ? { ...basis, chain } : { ...basis, prefix: chain };
}

export type BatchEntry = {
  operation: string; revision: string; position: number; base: string | null; commit: string | null;
  review_gate?: ReviewGate | null;
  receipt: BatchReceipt | null; invalidated_at: string | null; acceptance_state: string | null; attempt: number | null;
};

export async function batchEntries(client: Client, run: string, history = false) {
  const { rows } = await client.query<BatchEntry>(
    `SELECT o.operation_id AS operation, o.position, o.invalidated_at, g.revision_id AS revision,
       g.base_commit AS base, a.target_commit AS commit, to_jsonb(o)->'review_gate' AS review_gate, o.provisional_receipt AS receipt, a.state AS acceptance_state, a.attempt
     FROM public.development_run_operations o JOIN public.git_operations g ON g.id=o.operation_id
     LEFT JOIN public.checkpoint_acceptances a ON a.git_operation_id=g.id
     WHERE o.run_id=$1 AND ($2 OR o.invalidated_at IS NULL) ORDER BY o.position,g.requested_at,g.id`, [run, history]);
  return rows;
}

export type BatchItem = { operation: string; criterion: string; binding: string };
export type BatchNonCommit = { main_base: string; revision: string };
export type BatchEvent = {
  personal_finding?: import('./finding-observation.js').PersonalEvidence;
  repeat_deferrals?: { finding: string; reason: string }[];
  fixes?: import('./fixes-consolidation.js').FixesApproval;
  action: string; session?: string; at?: string; items?: BatchItem[]; from?: number;
  revisions?: string[]; fingerprint?: string; reason?: string;
  recovery_order?: string; review_job?: string; review_snapshot?: string; review_candidate?: string; review_result?: string;
  cancelled?: { operation: string; revision: string; finished_at: string; recovered: boolean };
  uncommitted?: BatchNonCommit & { operation: string; attempt: number; target: string };
  previous?: string; deferrals?: Deferral[]; generation?: number; main_base?: string | null;
  prepare_retry?: { operation: string; attempt: number; base: string;
    previous: { attempt: number; status: string; detail: string | null; base_commit: string | null } };
  correction?: { source_job: string; job: string; package: string };
  scope?: { version: string; workspace: string; start: string; end: string; policy: string; milestone_mode?: true };
  bindings?: { revision: string; binding: string; previous?: string; checkpoint?: string; snapshot?: string; criteria?: Criterion[]; milestone_review?: MilestoneReviewTarget }[];
};

// A retained prefix no longer has live worktrees. Match its immutable REVIEW,
// inspected trees and original apply attempt before using it as a new basis.
export async function requireBatchEvidence(client: Client, run: string, entries: BatchEntry[],
  scope: { targets: { revision: string; checkpoint: string; milestone?: string; binding?: string; milestone_review?: MilestoneReviewTarget }[];
    deferrals?: Deferral[]; milestone_mode?: true },
  main: string | null | undefined, complete = false, applying?: string, superseded = false, aggregate?: AggregateCoverage) {
  if (!entries.length) return;
  if (scope.milestone_mode) {
    const checkpointFindings = [];
    for (const [index, entry] of entries.entries()) {
      const target = scope.targets[index];
      const receipt = entry.receipt;
      const pending = entry.operation === applying && index === entries.length - 1;
      const integrating = complete && index === entries.length - 1 &&
        ['integration_blocked','integrating'].includes(entry.acceptance_state ?? '');
      if (!target?.milestone_review || !target.milestone || !target.binding || !receipt || !main || entry.base !== main ||
          (!pending && !entry.commit) || entry.position !== index || entry.revision !== target.revision || receipt.revision !== entry.revision ||
          (integrating ? entry.attempt! <= receipt.attempt :
            entry.acceptance_state !== (pending ? 'applying' : 'provisional') || entry.attempt !== receipt.attempt))
        throw new ProjectError(409, 'Private checkpoint evidence is missing or no longer bound to the approved plan.');
      const source = await requireMilestoneReceipt(client, entry, { ...target, milestone: target.milestone, milestone_review: target.milestone_review },
        scope.deferrals ?? [], target.binding, complete, pending, superseded, aggregate);
      if (source) checkpointFindings.push(source);
      main = entry.commit;
    }
    return checkpointFindings;
  }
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

export function pendingBatchItems(entries: BatchEntry[], audit: BatchEvent[]) {
  const approvals = new Set(audit.filter(event => event.action === 'approve').flatMap(event => event.items!.map(item => item.binding)));
  return entries.filter(row => row.receipt && row.commit).flatMap(row => row.receipt!.criteria
    .filter(item => item.verdict === 'MANUAL_REQUIRED' && row.receipt!.review).map(item => {
      const binding = createHash('sha256').update(JSON.stringify([
        row.operation, row.revision, row.base, row.commit, row.receipt!.hash, row.receipt!.attempt,
        row.receipt!.head, row.receipt!.tree, row.receipt!.target, row.receipt!.review!.job, row.receipt!.review!.attempt, item.id,
      ])).digest('hex');
      return { operation: row.operation, revision: row.revision, position: row.position, criterion: item.id,
        text: item.text, verdict: item.verdict, evidence: item.evidence, binding, approved: approvals.has(binding) };
    }));
}

export async function appendBatchEvent(client: Client, run: string, event: BatchEvent) {
  await client.query(`UPDATE public.development_runs SET generation=generation+1,
    batch_audit=batch_audit || jsonb_build_array($2::jsonb || jsonb_build_object('at',clock_timestamp()))
    WHERE id=$1`, [run, event]);
}
