import type { Client } from 'pg';
import { strictCriterion } from './strict-review.js';
import { startBinding } from './automatic-starts.js';
import type { Acceptance } from './acceptance.js';
import { codeWorktree } from './code-jobs.js';
import { ProjectError } from './projects.js';
import { isDeferrablePersonal, reviewSnapshot, verifiedReview } from './review.js';

type Decision = { criterion: string; operator: 'operator'; session: string; at: string };
type Snapshot = { revision: string; hash: string; head: string; tree: string; target: string };
type Evidence = { job: string; attempt: number };
type Audit = Snapshot & {
  check: number; at: string; review?: Evidence; decision?: Decision;
  verdicts: Record<string, string>; automatic: boolean;
};
export type CriteriaState = {
  history: Audit[];
  snapshot?: Snapshot;
  review?: Evidence;
  manual?: string[];
  pending?: Decision;
  verdicts?: Record<string, string>;
  verified?: number;
  automatic?: boolean;
  review_blocked?: true;
  changed?: boolean;
  stopped?: boolean;
};

export async function hasCriteria(client: Client) {
  return !!(await client.query('SELECT 1 FROM public.schema_migrations WHERE version=30')).rowCount;
}

// Called under the project lock. Only new REVIEW completions arm automatic acceptance.
export async function bindCriteria(client: Client, job: string) {
  if (!await hasCriteria(client)) return;
  await client.query(`UPDATE public.checkpoint_acceptances a
    SET criterion_state = coalesce(a.criterion_state, '{"history":[]}'::jsonb) ||
      jsonb_build_object('review', jsonb_build_object('job', j.id, 'attempt', a.attempt),
        'stopped', coalesce(to_jsonb(p)->>'auto_workflow'='false', false))
    FROM public.jobs j JOIN public.projects p ON p.id=j.project_id WHERE j.id=$1 AND j.git_operation_id=a.git_operation_id
    AND j.created_at >= (SELECT applied_at FROM public.schema_migrations WHERE version=30)
    AND a.state IN ('inspect_queued','inspect_failed') AND NOT EXISTS (
      SELECT 1 FROM public.jobs later WHERE later.checkpoint_revision_id=j.checkpoint_revision_id
      AND later.job_type IN ('CODE','REVIEW')
      -- An automatic REVIEW may run before an already queued CODE child.
      -- Its observation cannot authorize the later execution's candidate.
      AND ((later.created_at,later.id) > (j.created_at,j.id)
        OR (later.job_type='CODE' AND later.status IN ('queued','running'))))`, [job]);
}

export async function resetCriteria(client: Client, revision: string, review = false) {
  if (!await hasCriteria(client)) return;
  await client.query(`UPDATE public.checkpoint_acceptances a SET criterion_state =
    CASE WHEN $2 THEN criterion_state - ARRAY['review','pending','verified','verdicts','automatic']
         ELSE jsonb_build_object('history', criterion_state->'history') END
    FROM public.git_operations g WHERE g.id=a.git_operation_id AND g.revision_id=$1
    AND criterion_state IS NOT NULL AND a.state <> 'completed'`, [revision, review]);
}

function snapshot(row: Acceptance, revision: string, hash: string): Snapshot {
  return { revision, hash, head: row.candidate_head!, tree: row.candidate_tree!, target: row.target_tree! };
}

export async function requestCriterion(client: Client, revision: string,
  definition: Pick<import('./roadmap.js').Checkpoint, 'acceptance_criteria' | 'advisory_visual_review'>,
  input: Record<string, unknown>, row: Acceptance | null, session?: string) {
  if (!await hasCriteria(client)) throw new ProjectError(409, 'Criterion acceptance requires migration 030.');
  const { rows: [actor] } = await client.query(
    'SELECT id, clock_timestamp() AS at FROM public.operator_sessions WHERE id=$1 FOR SHARE', [session]);
  if (!actor) throw new ProjectError(401, 'Operator session is no longer active.');
  const expected = reviewSnapshot(revision, definition.acceptance_criteria, definition.advisory_visual_review);
  const criterion = expected.criteria.find(item => item.id === input.criterion)?.id;
  if (!criterion) throw new ProjectError(400, 'Unknown acceptance criterion.');
  if (!row || row.state !== 'ready' || (['id','attempt','candidate_head','candidate_tree','base_commit','target_tree'] as const)
      .some(key => input[key] !== row[key])) throw new ProjectError(409, 'Refresh the checked candidate.');
  const state: CriteriaState = row.criterion_state ?? { history: [] };
  // An explicit new decision can combine with a still-current pre-upgrade
  // review. Neither reading it nor rechecking it alone grants authority.
  if (!row.criterion_state) {
    const { rows: [legacy] } = await client.query(
      `SELECT j.id FROM public.jobs j WHERE j.checkpoint_revision_id=$1 AND j.job_type='REVIEW'
       AND j.review_binding->>'id'=$2 AND j.review_binding->>'attempt'=$3
       ORDER BY j.created_at DESC,j.id DESC LIMIT 1`, [revision, row.id, String(row.attempt)]);
    if (legacy) {
      const proof = await currentWorktree(client, row, revision);
      const review = proof && await verifiedReview(client, legacy.id, expected, proof, row, row.attempt);
      if (review) {
        state.review = { job: legacy.id, attempt: row.attempt };
        state.verdicts = Object.fromEntries(review.criteria.map(item => [item.id, item.verdict]));
      }
    }
  }
  if (state.manual?.includes(criterion) || state.verdicts?.[criterion] === 'PASS') {
    throw new ProjectError(409, 'This criterion has already been accepted.');
  }
  const current = snapshot(row, revision, expected.hash);
  if (state.snapshot && !sameSnapshot(state.snapshot, current)) {
    throw new ProjectError(409, 'Candidate changed. Check again before accepting.');
  }
  state.snapshot = current;
  state.pending = { criterion, operator: 'operator', session: actor.id, at: actor.at.toISOString() };
  await save(client, row.id, state);
}

// A private commit is already sealed by the agent. Confirm against that same
// inspection instead of starting a new check in its retired worktree.
export async function confirmPrivateCriteria(client: Client, operation: string, receipt: import('./provisional-development.js').BatchReceipt,
  criteria: string[], session: string) {
  const { rows: [row] } = await client.query<{ criterion_state: CriteriaState; at: Date }>(
    `SELECT criterion_state,clock_timestamp() AS at FROM public.checkpoint_acceptances
     WHERE git_operation_id=$1 AND id=$2 AND state='provisional' AND attempt=$3 FOR UPDATE`,
    [operation, receipt.acceptance, receipt.attempt]);
  const state = row?.criterion_state;
  const bound = state?.snapshot;
  if (!bound || !sameSnapshot(bound, receipt) || state.verified !== receipt.attempt - 1 ||
      !receipt.review || state.review?.job !== receipt.review.job || state.review.attempt !== receipt.review.attempt ||
      criteria.some(criterion => state.verdicts?.[criterion] !== 'MANUAL_REQUIRED' || state.manual?.includes(criterion))) {
    throw new ProjectError(409, 'The personal criterion decision no longer matches the verified candidate.');
  }
  const at = row.at.toISOString();
  state.manual = [...(state.manual ?? []), ...criteria];
  for (const criterion of criteria) {
    state.history.push({ ...bound, check: state.verified, at, review: state.review, verdicts: state.verdicts!,
      automatic: false, decision: { criterion, operator: 'operator', session, at } });
  }
  await save(client, receipt.acceptance, state);
}

async function save(client: Client, id: string, state: CriteriaState) {
  await client.query('UPDATE public.checkpoint_acceptances SET criterion_state=$2 WHERE id=$1', [id, state]);
}

function sameSnapshot(previous: Snapshot, current: Snapshot) {
  return previous.revision === current.revision && previous.hash === current.hash &&
    previous.head === current.head && previous.tree === current.tree && previous.target === current.target;
}

async function currentWorktree(client: Client, row: Acceptance, revision: string) {
  const { rows: [scope] } = await client.query(
    `SELECT g.id, g.project_id, g.workspace_id FROM public.git_operations g
     JOIN public.checkpoint_acceptances a ON a.git_operation_id=g.id
     WHERE a.id=$1 AND g.revision_id=$2 AND g.status='succeeded' AND a.state='ready' AND a.attempt=$3`,
    [row.id, revision, row.attempt]);
  if (!scope) return;
  const proof = await codeWorktree(client, scope.project_id, revision, scope.workspace_id, true);
  return proof && proof.id === scope.id && proof.base_commit === row.base_commit ? proof : undefined;
}

// Only an authenticated, newly adopted ready report can confirm a decision.
// Previous attempts remain immutable in history, including after a CODE child.
export async function verifyCriteria(client: Client, revision: string, row: Acceptance, enabled: boolean, technicalOnly = false, recordAutomatic = true) {
  const state = row.criterion_state;
  if (!state || (!state.review && !state.pending && !state.snapshot)) return;
  const proof = await currentWorktree(client, row, revision);
  if (!proof) {
    await resetCriteria(client, revision);
    return;
  }
  const expected = reviewSnapshot(revision, String(proof.definition_snapshot.acceptance_criteria), proof.definition_snapshot.advisory_visual_review);
  const current = snapshot(row, revision, expected.hash);
  const previous = state.snapshot;
  const same = previous && sameSnapshot(previous, current);
  const decision = same ? state.pending : undefined;
  const manual = same ? state.manual ?? [] : [];
  if (decision) manual.push(decision.criterion);
  const binding = state.review;
  const review = binding && (same || !previous || !state.verified)
    ? await verifiedReview(client, binding.job, expected, proof, row, binding.attempt) : undefined;
  const verdicts = Object.fromEntries((review?.criteria ?? []).map(item => [item.id, item.verdict]));
  // A later inspection alone cannot replay a decision suppressed while disabled.
  // Resume can race a profile change between PUT and the agent's ready report.
  // Check before recording automatic PASS, which precedes decideCorrection.
  const resumed = binding && state.verified && (await client.query(
    `SELECT to_jsonb(j)->'retry_decision' AS receipt FROM public.jobs j
     WHERE j.id=$1 AND to_jsonb(j)->'retry_decision'->>'state'='checking'`, [binding.job])).rows[0]?.receipt;
  const changed = resumed && (resumed.base !== row.base_commit || resumed.attempt !== row.attempt || resumed.binding !== startBinding(proof, false) ||
    resumed.candidate !== row.candidate_head + ':' + row.candidate_tree);
  // Only a fresh valid REVIEW or an explicit criterion decision can continue
  // after a failed verification of the currently declared evidence.
  const stopped = !enabled || !!changed || (!decision && (!!state.stopped || (!!binding && !review)));
  const blocking = (review?.findings.some(item => item.blocking) || review?.regressions?.some(test => test.status !== 'pass') ||
    review?.core_tests?.some(test => test.status !== 'pass') || review?.additional_tests?.some(test => test.status !== 'pass') ||
    review?.criteria.some(item => isDeferrablePersonal(item) && item.verdict === 'FAIL')) &&
    (await client.query('SELECT 1 FROM public.schema_migrations WHERE version=35')).rowCount;
  // An invalid replacement report cannot clear the last technical verdict
  // on this candidate, even if all individual decisions have been recorded.
  const priorReview = !review && same
    ? state.history.findLast(item => item.review && sameSnapshot(item, current)) : undefined;
  const reviewBlocked = review
    ? !!blocking || Object.values(verdicts).includes('BLOCKED')
    : !!same && (!!state.review_blocked || Object.values(priorReview?.verdicts ?? {}).includes('BLOCKED'));
  // An advisory visual question never substitutes for verified technical evidence.
  const automatic = recordAutomatic && !stopped && !reviewBlocked &&
    (!expected.advisory_visual_review || (!!review && !Object.values(verdicts).includes('FAIL'))) &&
    expected.criteria.length > 0 && expected.criteria.every(item =>
    verdicts[item.id] === 'PASS' || (!technicalOnly && !strictCriterion(item) && manual.includes(item.id)));
  const evidence = review ? binding : undefined;
  if (decision || (review && !state.verified) || automatic) state.history.push({ ...current, check: row.attempt,
    at: new Date().toISOString(), review: evidence, decision, verdicts, automatic });
  const verified: CriteriaState = { history: state.history, snapshot: current, review: evidence,
    manual, verdicts, verified: row.attempt, automatic, review_blocked: reviewBlocked || undefined,
    stopped, changed: !!previous && !same };
  await save(client, row.id, verified);
  return { automatic, review, state: verified };
}
