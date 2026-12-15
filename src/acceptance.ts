import type { Client } from 'pg';
import { setAsideRevisionSql } from './checkpoint-git.js';
import { ProjectError, validateId } from './projects.js';

export type Acceptance = {
  id: string;
  state: string;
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

export async function readAcceptance(client: Client, revision: string): Promise<Acceptance | null> {
  if (!await hasAcceptanceSchema(client)) return null;
  const { rows } = await client.query<Acceptance>(
    `SELECT ${columns}, a.note FROM public.checkpoint_acceptances a
     JOIN public.git_operations g ON g.id = a.git_operation_id WHERE g.revision_id = $1`, [revision]);
  return rows[0] ?? null;
}

const pending = `'inspect_queued', 'inspecting', ${active}`;

export async function readRelevantAcceptances(client: Client, project: string, revision: string | null, limit: number) {
  const { rows } = await client.query<Omit<Acceptance, 'note'> & {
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

export async function requireIdleDevelopment(client: Client, project: string): Promise<void> {
  const { rowCount } = await client.query(
    `SELECT 1 FROM public.jobs WHERE project_id = $1 AND job_type IN ('CODE', 'REVIEW') AND status IN ('queued', 'running')
     UNION ALL SELECT 1 FROM public.git_operations WHERE project_id = $1 AND status IN ('queued', 'dispatched', 'unclear') LIMIT 1`,
    [project]);
  if (rowCount) throw new ProjectError(409, 'Wait for CODE, REVIEW and unconfirmed Git operations to finish.');
}

export async function prepareAcceptance(client: Client, project: string, revision: string, documentation: string): Promise<void> {
  await requireNoAcceptance(client, project);
  await requireIdleDevelopment(client, project);
  const { rowCount } = await client.query(
    `INSERT INTO public.checkpoint_acceptances AS a (git_operation_id, state, base_commit, documentation)
     SELECT g.id, 'inspect_queued', g.base_commit, $3 FROM public.git_operations g
     JOIN public.workspaces w ON w.id = g.workspace_id AND w.project_id = g.project_id AND w.primary_workspace
       AND w.agent_id = g.agent_id AND w.working_directory = g.workspace_directory
       AND w.repository_path = g.repository_path AND w.main_branch = g.main_branch
     JOIN public.agents agent ON agent.id = g.agent_id AND agent.enabled
     WHERE g.project_id = $1 AND g.revision_id = $2 AND g.status = 'succeeded'
     ON CONFLICT (git_operation_id) DO UPDATE SET state = 'inspect_queued', attempt = a.attempt + 1,
       candidate_head = NULL, candidate_tree = NULL, target_tree = NULL, target_commit = NULL,
       note = NULL, detail = NULL, authorized_at = NULL, requested_at = clock_timestamp(),
       documentation = EXCLUDED.documentation
     WHERE a.state IN ('ready', 'inspect_failed', 'stale')`, [project, revision, documentation]);
  if (!rowCount) throw new ProjectError(409, 'A verified current worktree and an available candidate check are required.');
}

export async function authorizeAcceptance(client: Client, project: string, revision: string,
  input: Record<string, unknown>, note: string | null, retry: boolean): Promise<void> {
  if (typeof input.id !== 'string' || typeof input.attempt !== 'number' || !Number.isInteger(input.attempt) ||
      input.attempt < 1 || input.attempt >= 2147483647 || !oid(input.base_commit) ||
      !oid(input.candidate_head) || !oid(input.candidate_tree) || !oid(input.target_tree)) {
    throw new ProjectError(400, 'Choose the checked candidate and its expected Git basis.');
  }
  validateId(input.id, 'execution');
  await requireIdleDevelopment(client, project);
  const { rowCount } = await client.query(
    `UPDATE public.checkpoint_acceptances a SET state = 'apply_queued', attempt = a.attempt + 1, detail = NULL,
       note = CASE WHEN $9 THEN a.note ELSE $8 END, authorized_at = COALESCE(a.authorized_at, clock_timestamp())
     FROM public.git_operations g
     JOIN public.workspaces w ON w.id = g.workspace_id AND w.project_id = g.project_id AND w.primary_workspace
       AND w.agent_id = g.agent_id AND w.working_directory = g.workspace_directory
       AND w.repository_path = g.repository_path AND w.main_branch = g.main_branch
     JOIN public.agents agent ON agent.id = g.agent_id AND agent.enabled
     WHERE a.git_operation_id = g.id AND g.project_id = $1 AND g.revision_id = $2 AND a.id = $3 AND a.attempt = $4
       AND a.base_commit = $5 AND a.candidate_head = $6 AND a.candidate_tree = $7 AND a.target_tree = $10
       AND a.state = CASE WHEN $9 THEN 'blocked' ELSE 'ready' END`,
    [project, revision, input.id, input.attempt, input.base_commit, input.candidate_head, input.candidate_tree, note, retry, input.target_tree]);
  if (!rowCount) throw new ProjectError(409, 'This candidate check is no longer current. Refresh the checkpoint.');
}

export async function dispatchAcceptance(client: Client, agent: string): Promise<unknown> {
  const { rows: [pending] } = await client.query<{ id: string; workspace_matches: boolean; helpers_conflict: boolean }>(
    `SELECT a.id, w.id IS NOT NULL AS workspace_matches, EXISTS (
       SELECT 1 FROM public.jobs j WHERE j.assigned_agent_id = g.agent_id AND j.job_type = 'HELPER'
         AND (j.status = 'running' OR (j.status = 'queued' AND j.execution_id IS NOT NULL))
         AND public.restart_helper_conflicts(j.executor, j.working_directory,
           g.workspace_directory || '/roadmapper-' || g.revision_id, g.repository_path)
     ) AS helpers_conflict
     FROM public.checkpoint_acceptances a JOIN public.git_operations g ON g.id = a.git_operation_id
     JOIN public.projects p ON p.id = g.project_id AND NOT p.archived AND NOT p.readonly
     JOIN public.checkpoint_revisions r ON r.id = g.revision_id
     JOIN public.checkpoint_versions cv ON cv.id = r.checkpoint_version_id AND cv.status = 'in_progress'
     LEFT JOIN public.workspaces w ON w.id = g.workspace_id AND w.project_id = g.project_id AND w.primary_workspace
       AND w.agent_id = g.agent_id AND w.working_directory = g.workspace_directory
       AND w.repository_path = g.repository_path AND w.main_branch = g.main_branch
     WHERE g.agent_id = $1 AND a.state IN ('inspect_queued', 'inspecting', 'apply_queued', 'applying')
       AND NOT EXISTS (SELECT 1 FROM public.checkpoint_revisions newer WHERE newer.checkpoint_version_id = cv.id
         AND newer.revision_number > r.revision_number)
       AND NOT EXISTS (SELECT 1 FROM public.jobs j WHERE j.project_id = p.id AND j.job_type IN ('CODE', 'REVIEW')
         AND j.status IN ('queued', 'running'))
     ORDER BY (a.state IN ('inspecting', 'applying')) DESC, a.requested_at, a.id LIMIT 1 FOR UPDATE OF p SKIP LOCKED`, [agent]);
  if (!pending) return;
  if (!pending.workspace_matches) {
    await client.query(
      `UPDATE public.checkpoint_acceptances SET state = CASE WHEN authorized_at IS NULL THEN 'inspect_failed' ELSE 'blocked' END,
         detail = 'The primary workspace assignment changed.' WHERE id = $1`, [pending.id]);
    return;
  }
  if (pending.helpers_conflict) {
    await client.query(`UPDATE public.checkpoint_acceptances SET detail = 'Waiting for reserved HELPER access to finish.'
      WHERE id = $1 AND state IN ('inspect_queued', 'apply_queued')`, [pending.id]);
    return;
  }
  const { rows: [order] } = await client.query(
    `UPDATE public.checkpoint_acceptances a SET state = CASE WHEN a.authorized_at IS NULL THEN 'inspecting' ELSE 'applying' END,
       detail = NULL FROM public.git_operations g WHERE a.id = $1 AND g.id = a.git_operation_id
     RETURNING a.id, g.revision_id, g.workspace_directory, g.repository_path, g.main_branch, a.base_commit AS expected_base,
       a.attempt, jsonb_build_object('apply', a.authorized_at IS NOT NULL, 'documentation', a.documentation,
         'head', a.candidate_head, 'tree', a.candidate_tree, 'target_tree', a.target_tree,
         'target_commit', a.target_commit, 'authorized_at', floor(extract(epoch FROM a.authorized_at))::bigint) AS acceptance`,
    [pending.id]);
  if (order) {
    const { rows } = await client.query<{ working_directory: string }>(
      `SELECT DISTINCT working_directory FROM public.jobs WHERE assigned_agent_id = $1 AND job_type = 'HELPER'
         AND executor = 'codex' AND (status = 'running' OR (status = 'queued' AND execution_id IS NOT NULL))`, [agent]);
    return { ...order, helper_directories: rows.map(row => row.working_directory) };
  }
}

export function acceptanceHelperFilter(): string {
  return `AND (j.execution_id IS NOT NULL OR NOT EXISTS (
    SELECT 1 FROM public.checkpoint_acceptances a JOIN public.git_operations g ON g.id = a.git_operation_id
    WHERE g.agent_id = j.assigned_agent_id AND a.state IN ('inspect_queued', 'inspecting', 'apply_queued', 'applying')
      AND public.restart_helper_conflicts(j.executor, j.working_directory,
        g.workspace_directory || '/roadmapper-' || g.revision_id, g.repository_path)
  ))`;
}

export async function applyAcceptanceReport(client: Client, agent: string, report: Record<string, unknown>): Promise<void> {
  const { operation_id: id, attempt, status, detail, base_commit: base, receipt_only: receiptOnly,
    candidate_head: head, candidate_tree: tree, target_tree: targetTree, target_commit: target } = report;
  if (Object.keys(report).some(key => !['event', 'agent_id', 'operation_id', 'attempt', 'status', 'detail', 'base_commit',
        'candidate_head', 'candidate_tree', 'target_tree', 'target_commit', 'receipt_only'].includes(key)) ||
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
  const { rows: [project] } = await client.query('SELECT archived, readonly FROM public.projects WHERE id = $1 FOR UPDATE', [owner.project_id]);
  const { rows: [current] } = await client.query<Acceptance>(
    `SELECT ${columns}, a.note FROM public.checkpoint_acceptances a WHERE a.id = $1`, [id]);
  if (attempt < current.attempt) return;
  if (attempt === current.attempt && status === current.state && detail === current.detail && base === current.base_commit &&
      (head === current.candidate_head && tree === current.candidate_tree && targetTree === current.target_tree) &&
      (target === current.target_commit || (status === 'blocked' && target === null))) return;
  if (receiptOnly) throw new ProjectError(409, 'This acceptance report has no committed receipt.');
  const inspecting = status === 'inspect_failed' || status === 'ready';
  if (project.readonly || project.archived || attempt !== current.attempt || base !== current.base_commit ||
      current.state !== (inspecting ? 'inspecting' : 'applying') ||
      (!inspecting && (head !== current.candidate_head || tree !== current.candidate_tree || targetTree !== current.target_tree ||
        (current.target_commit !== null && target !== current.target_commit)))) {
    throw new ProjectError(409, 'Acceptance result conflicts with the assigned operation.');
  }
  if (status === 'completed') {
    const { rows: [version] } = await client.query<{ id: string }>(
      `UPDATE public.checkpoint_versions cv SET status = 'accepted', updated_at = clock_timestamp()
       FROM public.checkpoint_revisions r WHERE r.id = $1 AND r.checkpoint_version_id = cv.id AND cv.status = 'in_progress'
         AND NOT EXISTS (SELECT 1 FROM public.checkpoint_revisions newer WHERE newer.checkpoint_version_id = cv.id
           AND newer.revision_number > r.revision_number) RETURNING cv.id`, [owner.revision_id]);
    if (!version) throw new ProjectError(409, 'The revision is no longer active.');
    await purgeAcceptedStdout(client, version.id, owner.project_id);
  }
  await client.query(
    `UPDATE public.checkpoint_acceptances SET state = $2, detail = $3,
       candidate_head = COALESCE($4, candidate_head), candidate_tree = COALESCE($5, candidate_tree),
       target_tree = COALESCE($6, target_tree), target_commit = COALESCE($7, target_commit),
       completed_at = CASE WHEN $2 = 'completed' THEN clock_timestamp() ELSE NULL END WHERE id = $1`,
    [id, status, detail, head, tree, targetTree, target]);
}

async function purgeAcceptedStdout(client: Client, version: string, project: string, job?: string) {
  await client.query(
    `WITH purged AS (
       UPDATE public.jobs j SET stdout = ''::bytea, stdout_purged_at = clock_timestamp()
       FROM public.checkpoint_revisions r
       WHERE j.checkpoint_revision_id = r.id AND r.checkpoint_version_id = $1 AND j.project_id = $2
         AND ($3::uuid IS NULL OR j.id = $3) AND j.executor = 'codex'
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
       SELECT id FROM public.jobs WHERE assigned_agent_id = $1 AND execution_id IS NOT NULL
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
     WHERE id = $1 AND execution_id = $2 AND assigned_agent_id = $3 AND stdout_purged_at IS NOT NULL`, [job, execution, agent]);
  if (!rowCount) throw new ProjectError(404, 'Acknowledged cleanup assignment not found.');
}
