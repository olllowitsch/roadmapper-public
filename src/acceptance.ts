import { evaluateMilestoneGate, missingReview, permitsPrivate, saveReviewGate } from './milestone-review.js';
import { currentMilestoneReview } from './milestone-review-policy.js';
import { reviewSnapshot } from './review.js';
import { finishedPackageProof, packageReleaseEnabled, recordPackageRegressions, requireFinishedPackages, requirePackageReview } from './code-packages.js';
import { hasProvisionalDevelopment, privateGitOrder, provisionalReceipt, type BatchReceipt, type BatchNonCommit } from './provisional-development.js';
import { currentFixesSeal, checkRunOperation, finishBatchIntegration, finishProvisionalCheckpoint, recordRunApply, recordRunFailure } from './development-runs.js';
import { finishReviewPreparation, jobAction } from './jobs.js';
import { candidateIdentity, reviewResultBindingSql } from './review-binding.js';
import { enforceReserve } from './quota.js';
import { decideCorrection } from './code-retries.js';
import { afterAcceptance } from './roadmap.js';
import { afterInspection } from './automatic-starts.js';
import { hasCriteria, resetCriteria, verifyCriteria, type CriteriaState } from './criteria.js';
import { requireNoRelease } from './product-releases.js';
import type { Client } from 'pg';
import { setAsideRevisionSql } from './checkpoint-git.js';
import { ProjectError, validateId } from './projects.js';

export type Acceptance = {
  release_result?: { detail: string; operation?: string; checkpoint?: string } | null;
  criteria_enabled?: boolean;
  criterion_state?: CriteriaState | null;
  id: string;
  state: string;
  requested_at: string;
  attempt: number;
  base_commit: string;
  candidate_head: string | null;
  candidate_tree: string | null;
  target_tree: string | null;
  target_commit: string | null;
  note: string | null;
  detail: string | null;
};

const columns = 'a.id, a.state, a.attempt, a.base_commit, a.candidate_head, a.candidate_tree, a.target_tree, a.target_commit, a.detail';
const active = "'apply_queued', 'applying', 'blocked'";
const oid = (value: unknown): value is string => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);

export async function hasAcceptanceSchema(client: Client): Promise<boolean> {
  const { rowCount } = await client.query('SELECT 1 FROM public.schema_migrations WHERE version = 17');
  return Boolean(rowCount);
}

export async function readAcceptance(client: Client, revision: string, operation?: string): Promise<Acceptance | null> {
  if (!await hasAcceptanceSchema(client)) return null;
  const criteria = await hasCriteria(client);
  const { rows } = await client.query<Acceptance>(
    `SELECT ${columns}, a.requested_at, a.note, to_jsonb(a)->'release_result' AS release_result, ${criteria ? 'a.criterion_state, true' : 'NULL AS criterion_state, false'}
       AS criteria_enabled FROM public.checkpoint_acceptances a
     JOIN public.git_operations g ON g.id = a.git_operation_id WHERE g.revision_id = $1 AND ($2::uuid IS NULL OR g.id=$2)`, [revision, operation ?? null]);
  return rows[0] ?? null;
}

const pending = `'inspect_queued', 'inspecting', ${active}, 'integration_queued', 'integrating', 'integration_blocked'`;

export async function readRelevantAcceptances(client: Client, project: string, revision: string | null, limit: number) {
  const { rows } = await client.query<Omit<Acceptance, 'note' | 'requested_at'> & {
    revision_id: string; git_operation_id: string; agent_id: string; pending: boolean;
  }>(
    `SELECT ${columns}, g.revision_id, g.agent_id, g.id AS git_operation_id,
       a.state IN (${pending}) AS pending
     FROM public.checkpoint_acceptances a JOIN public.git_operations g ON g.id = a.git_operation_id
     WHERE g.project_id = $1 AND (a.state IN (${pending}) OR
       (g.revision_id = $2 AND a.state IN ('ready', 'inspect_failed', 'stale')))
     ORDER BY (a.state IN (${pending})) DESC, a.requested_at DESC, a.id LIMIT $3`, [project, revision, limit]);
  return rows;
}

export async function requireNoAcceptance(client: Client, project: string): Promise<void> {
  if (!await hasAcceptanceSchema(client)) return;
  const { rowCount } = await client.query(
    `SELECT 1 FROM public.checkpoint_acceptances a JOIN public.git_operations g ON g.id = a.git_operation_id
     WHERE g.project_id = $1 AND a.state IN (${pending}) LIMIT 1`, [project]);
  if (rowCount) throw new ProjectError(409, 'Finish the pending acceptance operation first.');
}

export const developmentBusy = 'Wait for CODE, REVIEW and unconfirmed Git operations to finish.';

export async function requireIdleDevelopment(client: Client, project: string, beforeReview = false): Promise<void> {
  const { rowCount } = await client.query(
    `SELECT 1 FROM public.jobs WHERE project_id = $1 AND job_type IN ('CODE', 'REVIEW') AND status IN ('queued', 'running')
       ${beforeReview ? "AND NOT (job_type='CODE' AND parent_job_id IS NOT NULL AND status='queued' AND execution_id IS NULL)" : ''}
     UNION ALL SELECT 1 FROM public.git_operations WHERE project_id = $1 AND status IN ('queued', 'dispatched', 'unclear') LIMIT 1`,
    [project]);
  if (rowCount) throw new ProjectError(409, developmentBusy);
}

export async function invalidateCandidate(client: Client, revision: string, reason: string, review = false): Promise<void> {
  if (!await hasAcceptanceSchema(client)) return;
  await resetCriteria(client, revision, review);
  await client.query(
    `UPDATE public.checkpoint_acceptances a SET state = 'stale', detail = $2, attempt = a.attempt + 1
     FROM public.git_operations g WHERE g.id = a.git_operation_id AND g.revision_id = $1
       AND a.state IN ('ready', 'inspect_failed')`, [revision, reason]);
}

export async function prepareAcceptance(client: Client, project: string, revision: string, documentation: string, beforeReview = false): Promise<void> {
  await requireFinishedPackages(client, revision);
  await requireNoAcceptance(client, project);
  await requireIdleDevelopment(client, project, beforeReview);
  const { rowCount } = await client.query(
    `INSERT INTO public.checkpoint_acceptances AS a (git_operation_id, state, base_commit, documentation)
     SELECT g.id, 'inspect_queued', g.base_commit, $3 FROM public.git_operations g
     JOIN public.workspaces w ON w.id = g.workspace_id AND w.project_id = g.project_id AND w.primary_workspace
       AND w.agent_id = g.agent_id AND w.working_directory = g.workspace_directory
       AND w.repository_path = g.repository_path AND w.main_branch = g.main_branch
     JOIN public.agents agent ON agent.id = g.agent_id AND agent.enabled
     WHERE g.project_id = $1 AND g.revision_id = $2 AND g.status = 'succeeded' FOR SHARE OF agent, g
     ON CONFLICT (git_operation_id) DO UPDATE SET state = 'inspect_queued', attempt = a.attempt + 1,
       candidate_head = NULL, candidate_tree = NULL, target_tree = NULL, target_commit = NULL,
       note = NULL, detail = NULL, authorized_at = NULL, requested_at = clock_timestamp(),
       documentation = EXCLUDED.documentation
     WHERE a.base_commit=EXCLUDED.base_commit AND a.state IN ('ready', 'inspect_failed', 'stale')`, [project, revision, documentation]);
  if (!rowCount) throw new ProjectError(409, 'A verified current worktree and an available candidate check are required.');
}

export async function authorizeAcceptance(client: Client, project: string, revision: string,
  input: Record<string, unknown>, note: string | null, retry: boolean, privateMilestone = false): Promise<void> {
  if (typeof input.id !== 'string' || typeof input.attempt !== 'number' || !Number.isInteger(input.attempt) ||
      input.attempt < 1 || input.attempt >= 2147483647 || !oid(input.base_commit) ||
      !oid(input.candidate_head) || !oid(input.candidate_tree) || !oid(input.target_tree)) {
    throw new ProjectError(400, 'Choose the checked candidate and its expected Git basis.');
  }
  validateId(input.id, 'execution');
  const verifiedPackage = await requireFinishedPackages(client, revision);
  if (verifiedPackage && verifiedPackage !== input.candidate_head + ':' + input.candidate_tree)
    throw new ProjectError(409, 'The inspected candidate differs from the verified final package.');
  if (verifiedPackage && !privateMilestone) await requirePackageReview(client, revision, input.id, input.candidate_head, input.candidate_tree);
  await requireIdleDevelopment(client, project);
  const { rowCount } = await client.query(
    `UPDATE public.checkpoint_acceptances a SET state = 'apply_queued', attempt = a.attempt + 1, detail = NULL,
       note = CASE WHEN $9 THEN a.note ELSE $8 END, authorized_at = CASE WHEN $9 THEN a.authorized_at ELSE clock_timestamp() END
     FROM public.git_operations g
     JOIN public.workspaces w ON w.id = g.workspace_id AND w.project_id = g.project_id AND w.primary_workspace
       AND w.agent_id = g.agent_id AND w.working_directory = g.workspace_directory
       AND w.repository_path = g.repository_path AND w.main_branch = g.main_branch
     WHERE a.git_operation_id = g.id AND g.project_id = $1 AND g.revision_id = $2 AND a.id = $3 AND a.attempt = $4
       AND EXISTS (SELECT 1 FROM public.agents WHERE id = g.agent_id AND enabled FOR SHARE)
       AND g.base_commit = a.base_commit AND a.base_commit = $5 AND a.candidate_head = $6 AND a.candidate_tree = $7 AND a.target_tree = $10
       AND a.state = CASE WHEN $9 THEN 'blocked' ELSE 'ready' END`,
    [project, revision, input.id, input.attempt, input.base_commit, input.candidate_head, input.candidate_tree, note, retry, input.target_tree]);
  if (!rowCount) throw new ProjectError(409, 'This candidate check is no longer current. Refresh the checkpoint.');
}

export async function dispatchAcceptance(client: Client, agent: string, privateBatch = false): Promise<unknown> {
  // An inspection for a pending or completed REVIEW may pass an unreserved child.
  // Authorization and application always require the entire queue to be idle.
  const deferredChild = `
           AND NOT (a.state IN ('inspect_queued','inspecting') AND j.job_type='CODE'
             AND j.parent_job_id IS NOT NULL AND j.status='queued' AND j.execution_id IS NULL
             AND EXISTS (SELECT 1 FROM public.jobs source WHERE source.git_operation_id=a.git_operation_id
               AND to_jsonb(source)->'auto_review'->>'state'='checking'
               AND to_jsonb(source)->'auto_review'->>'check'=a.id::text
               AND to_jsonb(source)->'auto_review'->>'attempt'=a.attempt::text
               UNION ALL SELECT 1 FROM public.jobs review WHERE review.git_operation_id=a.git_operation_id
                 AND review.job_type='REVIEW' AND review.status='completed'
                 AND to_jsonb(review)->'review_binding'->>'id'=a.id::text
                 AND to_jsonb(review)->'review_binding'->>'attempt'=a.attempt::text
                 AND to_jsonb(review)->'review_binding'->>'candidate' IS NOT NULL))`;
  const batches = await hasProvisionalDevelopment(client);
  const { rows: [pending] } = await client.query<{ id: string; git_operation_id: string; state: string; attempt: number; base_matches: boolean; workspace_matches: boolean; helpers_conflict: boolean }>(
    `SELECT a.id, a.git_operation_id, a.state, a.attempt, g.base_commit=a.base_commit AS base_matches, w.id IS NOT NULL AS workspace_matches, EXISTS (
       SELECT 1 FROM public.jobs j WHERE j.assigned_agent_id = g.agent_id AND j.job_type = 'HELPER'
         AND (j.status = 'running' OR (j.status = 'queued' AND j.execution_id IS NOT NULL))
         AND public.restart_helper_conflicts(j.executor, j.working_directory,
           g.workspace_directory || '/roadmapper-' || g.revision_id, g.repository_path)
     ) AS helpers_conflict
     FROM public.checkpoint_acceptances a JOIN public.git_operations g ON g.id = a.git_operation_id
     JOIN public.projects p ON p.id = g.project_id AND NOT p.archived AND NOT p.readonly
     JOIN public.checkpoint_revisions r ON r.id = g.revision_id
     JOIN public.checkpoint_versions cv ON cv.id = r.checkpoint_version_id
       AND (cv.status = 'in_progress' OR (cv.status='provisional' AND a.state IN ('integration_queued','integrating')))
     ${batches ? `LEFT JOIN public.development_run_operations o ON o.operation_id=g.id
       LEFT JOIN public.development_runs run ON run.id=o.run_id` : ''}
     LEFT JOIN public.workspaces w ON w.id = g.workspace_id AND w.project_id = g.project_id AND w.primary_workspace
       AND w.agent_id = g.agent_id AND w.working_directory = g.workspace_directory
       AND w.repository_path = g.repository_path AND w.main_branch = g.main_branch
     WHERE g.agent_id = $1 AND a.state IN ('inspect_queued', 'inspecting', 'apply_queued', 'applying', 'integration_queued','integrating')
       ${batches ? 'AND (run.batch_state IS NULL OR ($2 AND o.invalidated_at IS NULL))' : ''}
       AND NOT EXISTS (SELECT 1 FROM public.checkpoint_revisions newer WHERE newer.checkpoint_version_id = cv.id
         AND newer.revision_number > r.revision_number)
       AND NOT EXISTS (SELECT 1 FROM public.jobs j WHERE j.project_id = p.id AND j.job_type IN ('CODE', 'REVIEW')
         AND j.status IN ('queued', 'running') ${deferredChild}
         AND NOT (a.state IN ('inspect_queued','inspecting') AND j.job_type='REVIEW' AND j.status='queued'
           AND j.execution_id IS NULL AND j.git_operation_id=a.git_operation_id
           AND coalesce(to_jsonb(j)->'review_binding'->'assignment'->>'id'=a.id::text
             AND to_jsonb(j)->'review_binding'->'assignment'->>'attempt'=a.attempt::text
             AND to_jsonb(j)->'review_binding'->'assignment'->'candidate'='null'::jsonb,false)))
     ORDER BY (a.state IN ('inspecting', 'applying','integrating')) DESC, a.requested_at, a.id LIMIT 1 FOR UPDATE OF p SKIP LOCKED FOR SHARE OF g SKIP LOCKED`, batches ? [agent, privateBatch] : [agent]);
  if (!pending) return;
  const integrating = ['integration_queued','integrating'].includes(pending.state);
  if (pending.state === 'apply_queued') {
    const bounded = await checkRunOperation(client, pending.git_operation_id);
    if (bounded?.problem && bounded.run.apply_attempt === pending.attempt) {
      await client.query(`UPDATE public.checkpoint_acceptances SET state='ready', authorized_at=NULL, detail=$2
        WHERE id=$1`, [pending.id, bounded.problem]);
      return;
    }
  }
  if (!pending.base_matches || !pending.workspace_matches) {
    const changed = await client.query(
      `UPDATE public.checkpoint_acceptances SET state = CASE WHEN state IN ('inspect_queued', 'inspecting') THEN 'inspect_failed' WHEN state IN ('integration_queued','integrating') THEN 'integration_blocked' ELSE 'blocked' END,
         detail = $2 WHERE id = $1 RETURNING state, attempt`,
      [pending.id, pending.base_matches ? 'The primary workspace assignment changed.' : 'The pinned Git base changed.']);
    if (changed.rows[0].state === 'inspect_failed') {
      if ((await client.query('SELECT 1 FROM public.schema_migrations WHERE version=28')).rowCount) {
        await finishReviewPreparation(client, pending.git_operation_id, pending.id, changed.rows[0].attempt, null);
      }
      await afterInspection(client, pending.id, changed.rows[0].attempt, false);
    }
    if (integrating) await finishBatchIntegration(client, pending.git_operation_id, false, 'The assigned integration workspace or basis changed.');
    else await recordRunFailure(client, pending.git_operation_id);
    return;
  }
  if (pending.helpers_conflict) {
    await client.query(`UPDATE public.checkpoint_acceptances SET detail = 'Waiting for reserved HELPER access to finish.'
      WHERE id = $1 AND state IN ('inspect_queued', 'apply_queued','integration_queued')`, [pending.id]);
    return;
  }
  const { rows: [order] } = await client.query(
    `UPDATE public.checkpoint_acceptances a SET state = CASE WHEN a.state IN ('inspect_queued', 'inspecting') THEN 'inspecting' WHEN a.state IN ('integration_queued','integrating') THEN 'integrating' ELSE 'applying' END,
       detail = NULL FROM public.git_operations g WHERE a.id = $1 AND g.id = a.git_operation_id
     RETURNING a.id, g.revision_id, g.workspace_directory, g.repository_path, g.main_branch, a.base_commit AS expected_base,
       a.attempt, jsonb_build_object('apply', a.state IN ('applying','integrating'), 'documentation', a.documentation,
         'head', a.candidate_head, 'tree', a.candidate_tree, 'target_tree', a.target_tree,
         'target_commit', a.target_commit, 'authorized_at', CASE WHEN a.state IN ('applying','integrating') THEN floor(extract(epoch FROM a.authorized_at))::bigint END) AS acceptance`,
    [pending.id]);
  if (order) {
    const { rows } = await client.query<{ working_directory: string }>(
      `SELECT DISTINCT working_directory FROM public.jobs WHERE assigned_agent_id = $1 AND job_type = 'HELPER'
         AND executor <> 'shell' AND (status = 'running' OR (status = 'queued' AND execution_id IS NOT NULL))`, [agent]);
    const batch = await privateGitOrder(client, pending.git_operation_id, integrating);
    if (integrating && !batch) throw new ProjectError(409, 'Private integration has no Git chain.');
    return { ...order, ...(batch ? { batch } : {}), helper_directories: rows.map(row => row.working_directory) };
  }
}

export function acceptanceHelperFilter(): string {
  return `AND (j.execution_id IS NOT NULL OR NOT EXISTS (
    SELECT 1 FROM public.checkpoint_acceptances a JOIN public.git_operations g ON g.id = a.git_operation_id
    WHERE g.agent_id = j.assigned_agent_id AND a.state IN ('inspect_queued', 'inspecting', 'apply_queued', 'applying','integration_queued','integrating')
      AND public.restart_helper_conflicts(j.executor, j.working_directory,
        g.workspace_directory || '/roadmapper-' || g.revision_id, g.repository_path)
  ))`;
}

export async function applyAcceptanceReport(client: Client, agent: string, report: Record<string, unknown>): Promise<void> {
  const uncommitted = report.batch_uncommitted as BatchNonCommit | undefined;
  const { operation_id: id, attempt, status, detail, base_commit: base, receipt_only: receiptOnly,
    candidate_head: head, candidate_tree: tree, target_tree: targetTree, target_commit: target } = report;
  if (Object.keys(report).some(key => !['event', 'agent_id', 'operation_id', 'attempt', 'status', 'detail', 'base_commit',
        'candidate_head', 'candidate_tree', 'target_tree', 'target_commit', 'receipt_only', 'batch_uncommitted'].includes(key)) ||
      (uncommitted !== undefined && (status !== 'blocked' || !uncommitted || Object.keys(uncommitted).length !== 2 ||
        !oid(uncommitted.main_base) || typeof uncommitted.revision !== 'string' || !oid(target))) ||
      (receiptOnly !== undefined && receiptOnly !== true) ||
      typeof id !== 'string' || typeof attempt !== 'number' || !Number.isInteger(attempt) || attempt < 1 || !oid(base) ||
      typeof status !== 'string' || !['ready', 'inspect_failed', 'blocked', 'stale', 'completed'].includes(status) ||
      ![head, tree, targetTree, target].every(value => value === null || oid(value)) ||
      (status === 'ready' && (!oid(head) || !oid(tree) || !oid(targetTree) || target !== null)) ||
      (status === 'completed' && !oid(target)) ||
      (status === 'stale' && target !== null) ||
      (status === 'ready' || status === 'completed' ? detail !== null : typeof detail !== 'string' || !/^[ -~]{1,250}$/.test(detail))) {
    throw new ProjectError(400, 'Invalid acceptance report.');
  }
  validateId(id, 'execution');
  const { rows: [owner] } = await client.query<{ project_id: string; revision_id: string }>(
    `SELECT g.project_id, g.revision_id FROM public.checkpoint_acceptances a JOIN public.git_operations g ON g.id = a.git_operation_id
     WHERE a.id = $1 AND g.agent_id = $2`, [id, agent]);
  if (!owner) throw new ProjectError(404, 'Acceptance operation not found.');
  const { rows: [project] } = await client.query('SELECT * FROM public.projects WHERE id = $1 FOR UPDATE', [owner.project_id]);
  const { rows: [current] } = await client.query<Acceptance & { git_operation_id: string; operation_base: string; structured_reviews: boolean }>(
    `SELECT ${columns}, a.git_operation_id, g.base_commit AS operation_base,
       EXISTS (SELECT 1 FROM public.schema_migrations WHERE version=28) AS structured_reviews, a.requested_at, a.note, ${await hasCriteria(client) ? 'a.criterion_state' : 'NULL AS criterion_state'}
     FROM public.checkpoint_acceptances a JOIN public.git_operations g ON g.id=a.git_operation_id WHERE a.id = $1 FOR SHARE OF g`, [id]);
  if (attempt < current.attempt) return;
  if (attempt === current.attempt && (status === current.state ||
      (status === 'completed' && current.state === 'provisional') || (status === 'blocked' && current.state === 'integration_blocked')) && detail === current.detail && base === current.base_commit &&
      (head === current.candidate_head && tree === current.candidate_tree && targetTree === current.target_tree) &&
      (target === current.target_commit || (status === 'blocked' && target === null))) return;
  if (receiptOnly) throw new ProjectError(409, 'This acceptance report has no committed receipt.');
  if (current.operation_base !== current.base_commit) throw new ProjectError(409, 'The pinned Git base changed.');
  const integrating = current.state === 'integrating';
  if (uncommitted && !integrating) throw new ProjectError(409, 'No private integration is in progress.');
  const batch = await privateGitOrder(client, current.git_operation_id);
  const provisional = !!batch && !integrating && status === 'completed';
  const inspecting = status === 'inspect_failed' || status === 'ready';
  if (project.readonly || project.archived || attempt !== current.attempt || base !== current.base_commit ||
      current.state !== (inspecting ? 'inspecting' : integrating ? 'integrating' : 'applying') ||
      (!inspecting && (head !== current.candidate_head || tree !== current.candidate_tree || targetTree !== current.target_tree ||
        (current.target_commit !== null && target !== current.target_commit)))) {
    throw new ProjectError(409, 'Acceptance result conflicts with the assigned operation.');
  }
  if (integrating) {
    if (status !== 'completed' && status !== 'blocked') throw new ProjectError(409, 'Invalid integration outcome.');
    if (status === 'blocked') await client.query(`UPDATE public.checkpoint_acceptances SET state='integration_blocked',detail=$2 WHERE id=$1`, [id, detail]);
    const versions = await finishBatchIntegration(client, current.git_operation_id, status === 'completed', detail as string | null,
      uncommitted && { ...uncommitted, operation: current.git_operation_id, attempt, target: target as string });
    for (const version of versions ?? []) await purgeAcceptedStdout(client, version.id, owner.project_id);
    return;
  }
  if (status === 'completed') {
    const { rows: [version] } = await client.query<{ id: string }>(
      `UPDATE public.checkpoint_versions cv SET status = $2, updated_at = clock_timestamp()
       FROM public.checkpoint_revisions r WHERE r.id = $1 AND r.checkpoint_version_id = cv.id AND cv.status = 'in_progress'
         AND NOT EXISTS (SELECT 1 FROM public.checkpoint_revisions newer WHERE newer.checkpoint_version_id = cv.id
           AND newer.revision_number > r.revision_number) RETURNING cv.id`, [owner.revision_id, provisional ? 'provisional' : 'accepted']);
    if (!version) throw new ProjectError(409, 'The revision is no longer active.');
    if (!provisional) await purgeAcceptedStdout(client, version.id, owner.project_id);
  }
  await client.query(
    `UPDATE public.checkpoint_acceptances SET state = $2, detail = $3,
       authorized_at = CASE WHEN $2 IN ('ready', 'inspect_failed', 'stale') THEN NULL ELSE authorized_at END,
       candidate_head = COALESCE($4, candidate_head), candidate_tree = COALESCE($5, candidate_tree),
       target_tree = COALESCE($6, target_tree), target_commit = COALESCE($7, target_commit),
       completed_at = CASE WHEN $2 = 'completed' THEN clock_timestamp() ELSE NULL END WHERE id = $1`,
    [id, provisional ? 'provisional' : status, detail, head, tree, targetTree, target]);
  if (provisional) {
    const result = await finishProvisionalCheckpoint(client, current.git_operation_id, attempt, target as string);
    await client.query('UPDATE public.checkpoint_acceptances SET release_result=$2 WHERE id=$1', [id, result]);
    return;
  }
  // The next inspection replaces the acceptance row's candidate. Preserve this
  // match for the job history before any automatic follow-up advances the attempt.
  if (status === 'ready' && current.structured_reviews) {
    await client.query(
      `UPDATE public.jobs j SET review_binding = j.review_binding || jsonb_build_object(
         'inspection', j.review_binding || jsonb_build_object('job', j.id))
       FROM public.checkpoint_acceptances a
       WHERE j.git_operation_id=$1 AND j.job_type='REVIEW' AND j.status='completed' AND a.id=$2
         AND NOT (j.review_binding ? 'inspection')
         AND NOT coalesce((to_jsonb(j)->>'imported_history')::boolean,false)
         AND j.review_binding @> jsonb_build_object('id',$2::uuid,'attempt',$3::integer,'candidate',$4::text)
         AND ${reviewResultBindingSql}`,
      [current.git_operation_id, id, attempt, head + ':' + tree]);
  }
  if (status === 'ready' || status === 'completed') await enforceReserve(client, project);
  if (status === 'completed' && project.auto_workflow !== undefined) {
    await afterAcceptance(client, owner.project_id, id, project.auto_workflow, project.quota_pause);
  }
  if (inspecting && current.structured_reviews && await finishReviewPreparation(client, current.git_operation_id,
    id, attempt, status === 'ready' ? candidateIdentity(head as string, tree as string, current.base_commit) : null)) return;
  if (inspecting && await afterInspection(client, id, attempt, status === 'ready')) {
    if (status !== 'ready') await recordRunFailure(client, current.git_operation_id);
    return;
  }
  if (status === 'blocked' || status === 'inspect_failed' || status === 'stale') {
    await recordRunFailure(client, current.git_operation_id, detail as string);
  }
  if (status === 'inspect_failed' && project.automatic_code_retries !== undefined && current.criterion_state?.review) {
    // A later inspection must never silently finish a failed Resume.
    await client.query(`UPDATE public.jobs SET retry_decision=(retry_decision - 'resume') ||
      jsonb_build_object('state','stopped','detail','Candidate inspection failed. Review manually.')
      WHERE id=$1 AND retry_decision->>'state' IN ('armed','checking')`, [current.criterion_state.review.job]);
    await client.query(`UPDATE public.checkpoint_acceptances SET criterion_state=criterion_state ||
      '{"stopped":true}'::jsonb WHERE id=$1`, [id]);
  }
  if (status === 'stale') await resetCriteria(client, owner.revision_id);
  if (status === 'ready' && batch) {
    try {
      const seal = await currentFixesSeal(client, current.git_operation_id);
      if (seal) {
        const candidate = head + ':' + tree;
        if (seal.packages.candidate !== candidate) throw new ProjectError(409, 'Fixes inspection differs from the verified CODE candidate.');
        const receipt: BatchReceipt = { acceptance: id, attempt: attempt + 1, revision: owner.revision_id,
          hash: seal.hash, head: head as string, tree: tree as string, target: targetTree as string, criteria: [] };
        await requireNoRelease(client, owner.project_id);
        await authorizeAcceptance(client, owner.project_id, owner.revision_id,
          { ...current, candidate_head: head, candidate_tree: tree, target_tree: targetTree }, null, false, true);
        await saveReviewGate(client, current.git_operation_id, { status: 'not_run',
          reason: 'Verified Fixes CODE. Independent Milestone re-review required.',
          candidate, packages: seal.packages.jobs, plan_hash: seal.plan_hash });
        await client.query('UPDATE public.development_run_operations SET provisional_receipt=$2 WHERE operation_id=$1',
          [current.git_operation_id, receipt]);
        await recordRunApply(client, current.git_operation_id, receipt.attempt);
        return;
      }
    } catch (error) {
      if (!(error instanceof ProjectError)) throw error;
      await client.query('UPDATE public.checkpoint_acceptances SET detail=$2 WHERE id=$1', [id, error.message]);
      return;
    }
    const milestone = await currentMilestoneReview(client, current.git_operation_id);
    if (milestone) {
      await finishMilestoneInspection(client, project, owner.revision_id, current.git_operation_id,
        { ...current, state: status, candidate_head: head as string, candidate_tree: tree as string, target_tree: targetTree as string },
        milestone);
      return;
    }
  }
  if (status === 'ready' && !current.criterion_state) await recordRunFailure(client, current.git_operation_id);
  if (status === 'ready' && current.criterion_state) {
    const checked = { ...current, state: status, candidate_head: head as string,
      candidate_tree: tree as string, target_tree: targetTree as string };
    const bounded = await checkRunOperation(client, current.git_operation_id);
    const packages = await packageReleaseEnabled(client, owner.revision_id);
    const verified = await verifyCriteria(client, owner.revision_id, checked, !packages && project.auto_workflow !== false && !bounded?.problem,
      !!bounded && !bounded.problem);
    if (packages && verified?.review && verified.state.review)
      await recordPackageRegressions(client, owner.revision_id, verified.state.review.job, head + ':' + tree, verified.review);
    const accepted = verified?.automatic === true;
    if (batch && (!bounded || bounded.problem)) return;
    if (bounded && !bounded.problem) {
      if (bounded.run.batch_state) {
        const planned = bounded.run.scope.targets[bounded.run.completed];
        const receipt = provisionalReceipt(checked, verified, bounded.run.scope.deferrals!, planned.checkpoint, planned.deferrable ?? []);
        if (receipt) {
          await requireNoRelease(client, owner.project_id);
          await authorizeAcceptance(client, owner.project_id, owner.revision_id, checked, null, false);
          await client.query(`UPDATE public.development_run_operations SET provisional_receipt=$2 WHERE operation_id=$1`,
            [current.git_operation_id, receipt]);
          await recordRunApply(client, current.git_operation_id, attempt + 1);
          return;
        }
      }
      const updated = await readAcceptance(client, owner.revision_id, current.git_operation_id);
      const evidence = updated?.criterion_state;
      const verdicts = Object.values(evidence?.verdicts ?? {});
      if (!evidence?.review || evidence.verified !== attempt) {
        await recordRunFailure(client, current.git_operation_id, 'Technical REVIEW evidence is missing or unverified.');
        return;
      }
      if (verdicts.includes('BLOCKED') || verdicts.includes('MANUAL_REQUIRED')) {
        await recordRunFailure(client, current.git_operation_id, verdicts.includes('BLOCKED') ?
          'REVIEW reported a binding blocker (BLOCKED).' : batch && verdicts.includes('FAIL') ?
            'REVIEW reported a technical FAIL alongside a personal criterion.' :
            'A binding criterion requires a manual decision (MANUAL_REQUIRED).');
        return;
      }
    }
    // A stopped bounded assignment may still be inspected or accepted explicitly.
    if (!packages && !bounded?.problem) await decideCorrection(client, project, owner.revision_id, checked, accepted, !!bounded);
    if (accepted && !batch) {
      await requireNoRelease(client, owner.project_id);
      await authorizeAcceptance(client, owner.project_id, owner.revision_id, checked, null, false);
      if (bounded) await recordRunApply(client, current.git_operation_id, attempt + 1);
    } else await recordRunFailure(client, current.git_operation_id);
  }
}

async function finishMilestoneInspection(client: Client, project: import('./projects.js').Project, revision: string,
  operation: string, checked: Acceptance, milestone: NonNullable<Awaited<ReturnType<typeof currentMilestoneReview>>>) {
  const bounded = await checkRunOperation(client, operation);
  if (!bounded || bounded.problem) return;
  const { run } = bounded;
  const target = { ...run.scope.targets[run.completed], milestone_review: milestone };
  const stop = async (reason: string) => {
    await saveReviewGate(client, operation, { status: 'unverified', reason });
    await recordRunFailure(client, operation, reason);
  };
  const candidate = checked.candidate_head + ':' + checked.candidate_tree;
  let proof;
  try {
    proof = await finishedPackageProof(client, revision,
      { operation, plan_hash: milestone.plan_hash, fingerprint: target.binding });
  } catch (error) {
    if (!(error instanceof ProjectError)) throw error;
    return stop(error.message);
  }
  if (!proof || proof.candidate !== candidate) return stop('Candidate differs from the verified final CODE package.');
  if (milestone.choice === 'run') {
    const { rows: [job] } = await client.query(
      `SELECT j.id, g.workspace_id, g.agent_id FROM public.git_operations g
       LEFT JOIN public.jobs j ON j.git_operation_id=g.id AND j.job_type='REVIEW'
       WHERE g.id=$1 ORDER BY j.created_at DESC,j.id DESC LIMIT 1`, [operation]);
    if (!job.id) {
      await client.query('SAVEPOINT milestone_review_start');
      try {
        const review = await jobAction(project.id, revision, { job_type: 'REVIEW',
          workspace_id: job.workspace_id, agent_id: job.agent_id, title: 'Independent checkpoint review',
          context_ids: [] }, false, true, undefined, { id: checked.id, attempt: checked.attempt, candidate })(client, project);
        await client.query("UPDATE public.jobs SET auto_review=auto_review || jsonb_build_object('job_id',$2::text) WHERE id=$1",
          [proof.jobs.at(-1), review.id]);
      } catch (error) {
        await client.query('ROLLBACK TO SAVEPOINT milestone_review_start');
        if (!(error instanceof ProjectError)) throw error;
        await stop(error.message);
      }
      await client.query('RELEASE SAVEPOINT milestone_review_start');
      return;
    }
    if (checked.criterion_state?.review?.job !== job.id) return stop(missingReview.reason);
  }
  const verified = milestone.choice === 'run' ? await verifyCriteria(client, revision, checked, true, true, false) : undefined;
  const { gate, report, review } = await evaluateMilestoneGate(client, run.id, operation, target, checked, proof, verified, run.scope.deferrals ?? []);
  if (!permitsPrivate(gate)) return recordRunFailure(client, operation, gate.reason);
  const { rows: [definition] } = await client.query(
    'SELECT acceptance_criteria,advisory_visual_review FROM public.checkpoint_revisions WHERE id=$1', [revision]);
  if (checked.attempt >= 2147483647) return stop('Candidate inspection sequence is full.');
  const receipt: BatchReceipt = { acceptance: checked.id, attempt: checked.attempt + 1, revision,
    hash: reviewSnapshot(revision, definition.acceptance_criteria, definition.advisory_visual_review).hash,
    head: checked.candidate_head!, tree: checked.candidate_tree!, target: checked.target_tree!,
    ...(review && { review }), criteria: report?.criteria ?? [] };
  await requireNoRelease(client, project.id);
  await authorizeAcceptance(client, project.id, revision, checked, null, false, true);
  await client.query('UPDATE public.development_run_operations SET provisional_receipt=$2 WHERE operation_id=$1', [operation, receipt]);
  await recordRunApply(client, operation, receipt.attempt);
}

async function purgeAcceptedStdout(client: Client, version: string, project: string, job?: string) {
  await client.query(
    `WITH purged AS (
       UPDATE public.jobs j SET stdout = ''::bytea, stdout_purged_at = clock_timestamp()
       FROM public.checkpoint_revisions r
       WHERE j.checkpoint_revision_id = r.id AND r.checkpoint_version_id = $1 AND j.project_id = $2
         AND ($3::uuid IS NULL OR j.id = $3) AND j.executor <> 'shell'
         AND j.status IN ('completed', 'failed', 'cancelled') AND j.finished_at IS NOT NULL
         AND NOT EXISTS (
           SELECT 1 FROM public.checkpoint_revisions past WHERE past.checkpoint_version_id = r.checkpoint_version_id
             AND past.revision_number >= r.revision_number AND ${setAsideRevisionSql('past.id')}
         )
         AND j.result ~ '[^[:space:]]' AND j.stdout_purged_at IS NULL
       RETURNING j.id
     ) DELETE FROM public.job_outputs o USING purged WHERE o.job_id = purged.id AND o.stream = 'stdout'`,
    [version, project, job ?? null]);
}

export async function purgeLateStdout(client: Client, job: string, revision: string, project: string) {
  const { rows: [completed] } = await client.query<{ checkpoint_version_id: string }>(
    `SELECT source.checkpoint_version_id FROM public.checkpoint_revisions source
     JOIN public.checkpoint_revisions accepted ON accepted.checkpoint_version_id = source.checkpoint_version_id
     JOIN public.git_operations g ON g.revision_id = accepted.id AND g.project_id = $2
     JOIN public.checkpoint_acceptances a ON a.git_operation_id = g.id AND a.state = 'completed'
     WHERE source.id = $1`, [revision, project]);
  if (completed) await purgeAcceptedStdout(client, completed.checkpoint_version_id, project, job);
}

export async function pendingStdoutCleanup(client: Client, agent: string) {
  const { rows } = await client.query(
    `WITH due AS (
       SELECT id FROM public.jobs j WHERE assigned_agent_id = $1 AND execution_id IS NOT NULL
         AND NOT COALESCE((to_jsonb(j)->>'imported_history')::boolean,false)
         AND stdout_purged_at IS NOT NULL AND stdout_spool_purged_at IS NULL
         AND (stdout_cleanup_requested_at IS NULL OR stdout_cleanup_requested_at <= clock_timestamp() - interval '10 seconds')
       ORDER BY stdout_cleanup_requested_at NULLS FIRST, stdout_purged_at, id
       FOR UPDATE SKIP LOCKED LIMIT 32
     )
     UPDATE public.jobs j SET stdout_cleanup_requested_at = clock_timestamp() FROM due
     WHERE j.id = due.id RETURNING j.id, j.execution_id`, [agent]);
  return rows;
}

export async function confirmStdoutCleanup(client: Client, agent: string, report: Record<string, unknown>) {
  const { job_id: job, execution_id: execution } = report;
  if (typeof job !== 'string' || typeof execution !== 'string') throw new ProjectError(400, 'Invalid stdout cleanup confirmation.');
  validateId(job, 'job');
  validateId(execution, 'execution');
  const { rowCount } = await client.query(
    `UPDATE public.jobs SET stdout_spool_purged_at = COALESCE(stdout_spool_purged_at, clock_timestamp())
     WHERE id = $1 AND execution_id = $2 AND assigned_agent_id = $3 AND stdout_purged_at IS NOT NULL
       AND NOT COALESCE((to_jsonb(jobs)->>'imported_history')::boolean,false)`, [job, execution, agent]);
  if (!rowCount) throw new ProjectError(404, 'Acknowledged cleanup assignment not found.');
}
