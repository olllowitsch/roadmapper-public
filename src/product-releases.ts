import { requireNoPrivateBatch } from './provisional-development.js';
import { requireOperatorActor, type OperatorActor } from './operator-actor.js';
import type { Client } from 'pg';
import { requireIdleDevelopment, requireNoAcceptance } from './acceptance.js';
import { ProjectError, requireWritableProject, validateId, withLockedProject } from './projects.js';

export type ProductRelease = {
  id: string;
  state: 'queued' | 'dispatched' | 'blocked' | 'published';
  attempt: number;
  target_commit: string;
  git_tag: string;
  release_notes: string;
  detail: string | null;
};

const columns = 'id, state, attempt, target_commit, git_tag, release_notes, detail';
const oid = /^([0-9a-f]{40}|[0-9a-f]{64})$/;

export async function hasReleaseSchema(client: Client): Promise<boolean> {
  const { rowCount } = await client.query('SELECT 1 FROM public.schema_migrations WHERE version = 20');
  return Boolean(rowCount);
}

export async function readPendingRelease(client: Client, project: string) {
  if (!await hasReleaseSchema(client)) return null;
  const { rows: [release] } = await client.query<Omit<ProductRelease, 'release_notes'> & { project_version_id: string }>(
    `SELECT id, project_version_id, state, attempt, target_commit, git_tag, detail
     FROM public.product_releases WHERE project_id = $1 AND state <> 'published'`, [project]);
  return release ?? null;
}

export async function requireNoRelease(client: Client, project: string): Promise<void> {
  if (await readPendingRelease(client, project)) {
    throw new ProjectError(409, 'Resolve the pending release operation first.');
  }
}

export async function requireOldestUnpublished(client: Client, project: string, version: string): Promise<void> {
  const { rows: [oldest] } = await client.query<{ id: string }>(
    `SELECT id FROM public.project_versions WHERE project_id = $1 AND released_at IS NULL
     ORDER BY sequence_number LIMIT 1`, [project]);
  if (oldest?.id !== version.toLowerCase()) {
    throw new ProjectError(409, 'Choose the oldest unpublished product version.');
  }
}

type Acceptance = {
  operation_id: string | null;
  status: string;
  label: string;
  revision_number: number;
  expected_result: string;
  base_commit: string | null;
  target_commit: string | null;
};

function consolidatedHead(scope: Acceptance[], previous: string | undefined): string {
  const byBase = new Map<string, string>();
  const targets = new Set<string>();
  for (const { base_commit: base, target_commit: target } of scope) {
    if (!base || !target || base === target || byBase.has(base) || targets.has(target)) {
      throw new ProjectError(409, 'Each checkpoint must have a verified acceptance in one contiguous Git history.');
    }
    byBase.set(base, target);
    targets.add(target);
  }
  let head = previous ?? [...byBase.keys()].find(base => !targets.has(base));
  for (let index = 0; index < scope.length && head; index++) {
    const next = byBase.get(head);
    byBase.delete(head);
    head = next;
  }
  if (!head || byBase.size) throw new ProjectError(409, 'The acceptances do not form a continuous Git history from the previous release.');
  return head;
}

async function prepareRelease(client: Client, project: string, version: string) {
  await requireNoPrivateBatch(client, project);
  await requireNoAcceptance(client, project);
  await requireIdleDevelopment(client, project);
  await requireOldestUnpublished(client, project, version);
  const { rows: [product] } = await client.query<{ version: string; sequence_number: number }>(
    'SELECT version, sequence_number FROM public.project_versions WHERE id = $1', [version]);
  const { rowCount: conflicting } = await client.query(
    `SELECT 1 FROM public.checkpoint_versions cv JOIN public.project_versions pv ON pv.id = cv.project_version_id
      WHERE pv.project_id = $1 AND (cv.status = 'in_progress' OR
        (pv.sequence_number > $2 AND cv.status = 'accepted' AND pv.released_at IS NULL)) LIMIT 1`,
    [project, product.sequence_number]);
  if (conflicting) throw new ProjectError(409, 'Resolve active development or accepted changes in a future version first.');

  const { rows: [workspace] } = await client.query<{
    id: string; agent_id: string; working_directory: string; repository_path: string; main_branch: string;
  }>(
    `SELECT w.* FROM public.workspaces w JOIN public.agents a ON a.id = w.agent_id AND a.enabled
     WHERE w.project_id = $1 AND w.primary_workspace AND w.repository_path IS NOT NULL AND w.main_branch IS NOT NULL FOR SHARE OF a`, [project]);
  if (!workspace) throw new ProjectError(409, 'Configure a primary repository and enabled agent first.');

  const { rows: scope } = await client.query<Acceptance>(
    `SELECT cv.status, 'M' || m.number || '.' || c.number || ' ' || c.title AS label,
       r.revision_number, r.expected_result, g.id AS operation_id, a.base_commit, a.target_commit
     FROM public.checkpoint_versions cv
     JOIN public.checkpoints c ON c.id = cv.checkpoint_id
     JOIN public.milestones m ON m.id = c.milestone_id AND m.project_id = $1
     LEFT JOIN LATERAL (
       SELECT * FROM public.checkpoint_revisions WHERE checkpoint_version_id = cv.id ORDER BY revision_number DESC LIMIT 1
     ) r ON true
     LEFT JOIN public.milestone_runs mr ON mr.milestone_id=m.id AND mr.version_id=cv.project_version_id
       AND mr.stage='accepted' AND mr.plan->'checkpoints' @> jsonb_build_array(jsonb_build_object('revision',r.id))
     LEFT JOIN public.git_operations g ON (g.id=mr.operation_id OR (mr.id IS NULL AND g.revision_id=r.id)) AND g.project_id = $1 AND g.status = 'succeeded'
       AND g.workspace_id = $3 AND g.agent_id = $4 AND g.workspace_directory = $5
       AND g.repository_path = $6 AND g.main_branch = $7
     LEFT JOIN public.checkpoint_acceptances a ON a.git_operation_id = g.id AND a.state = 'completed' AND a.base_commit = g.base_commit
     WHERE cv.project_version_id = $2 ORDER BY m.number, c.number`,
    [project, version, workspace.id, workspace.agent_id, workspace.working_directory, workspace.repository_path, workspace.main_branch]);
  if (!scope.length || scope.some(row => row.status !== 'accepted')) {
    throw new ProjectError(409, 'The product version must contain at least one checkpoint and all must be accepted.');
  }
  const { rows: [previous] } = await client.query<{ target_commit: string | null }>(
    `SELECT r.target_commit FROM public.project_versions pv
     LEFT JOIN public.product_releases r ON r.project_version_id = pv.id AND r.state = 'published'
     WHERE pv.project_id = $1 AND pv.sequence_number < $2 AND pv.released_at IS NOT NULL
     ORDER BY pv.sequence_number DESC LIMIT 1`, [project, product.sequence_number]);
  if (previous && !previous.target_commit) {
    throw new ProjectError(409, 'The previous published version has no recorded Git target.');
  }
  // Each shared operation contributes one edge to Git history. Notes retain each checkpoint.
  const operations = new Map(scope.map(item=>[item.operation_id,item]));
  const head = consolidatedHead([...operations.values()], previous?.target_commit ?? undefined);
  const slug = product.version.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 100) || 'version';
  const tag = `release/${product.sequence_number}-${slug}`;
  const notes = scope.map(checkpoint =>
    `### ${checkpoint.label} (revision ${checkpoint.revision_number})\n\n${checkpoint.expected_result.trim()}`).join('\n\n') + '\n';
  return { workspace, head, tag, notes };
}

export function previewProductRelease(project:string, version:string) {
  validateId(project,'project');
  validateId(version,'product version');
  return withLockedProject(project,async (client,state)=>{
    requireWritableProject(state);
    const pending = await readPendingRelease(client,project);
    if (pending) {
      if (pending.project_version_id!==version || pending.state!=='blocked')
        throw new ProjectError(409,'Resolve the pending release operation first.');
      return pending;
    }
    const {head,tag,notes} = await prepareRelease(client,project,version);
    return {project_version_id:version,target_commit:head,git_tag:tag,release_notes:notes};
  });
}

async function startRelease(client: Client, project: string, version: string, expected?:string): Promise<ProductRelease> {
  const {workspace,head,tag,notes} = await prepareRelease(client,project,version);
  if (expected && head!==expected) throw new ProjectError(409,'The release target changed. Preview the version again.');
  const { rows: [release] } = await client.query<ProductRelease>(
    `INSERT INTO public.product_releases
       (project_id, project_version_id, workspace_id, agent_id, workspace_directory, repository_path,
        main_branch, target_commit, git_tag, release_notes)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING ${columns}`,
    [project, version, workspace.id, workspace.agent_id, workspace.working_directory, workspace.repository_path,
      workspace.main_branch, head, tag, notes]);
  return release;
}

export function requestProductRelease(project: string, version: string, attempt?: number,
  approval?:{session:OperatorActor; target_commit:string}): Promise<ProductRelease> {
  validateId(project, 'project');
  validateId(version, 'product version');
  return withLockedProject(project, async (client, state) => {
    requireWritableProject(state);
    if (!await hasReleaseSchema(client)) throw new ProjectError(409, 'Publishing requires migration 020.');
    const { rows: [product] } = await client.query<{ released_at: Date | null }>(
      'SELECT released_at FROM public.project_versions WHERE project_id = $1 AND id = $2', [project, version]);
    if (!product) throw new ProjectError(404, 'Product version not found.');
    const { rows: [existing] } = await client.query<ProductRelease>(
      `SELECT ${columns} FROM public.product_releases WHERE project_version_id = $1`, [version]);
    if (approval) {
      await requireOperatorActor(client, approval.session);
      if (existing && (existing.target_commit!==approval.target_commit || existing.state!=='blocked' || existing.attempt!==attempt))
        throw new ProjectError(409,'The release changed. Preview the version again.');
    }
    if (existing?.state === 'published' || (existing && attempt === undefined)) return existing;
    if (product.released_at) throw new ProjectError(409, 'This product version is already published.');
    if (attempt === undefined) return startRelease(client, project, version, approval?.target_commit);
    const { rows: [release] } = await client.query<ProductRelease>(
      `UPDATE public.product_releases SET state = 'queued', attempt = attempt + 1, detail = NULL
       WHERE project_version_id = $1 AND state = 'blocked' AND attempt = $2 AND attempt < 2147483647
         AND EXISTS (SELECT 1 FROM public.agents WHERE id = product_releases.agent_id AND enabled FOR SHARE)
       RETURNING ${columns}`, [version, attempt]);
    if (!release) throw new ProjectError(409, 'Reopen the release to check its current attempt.');
    return release;
  });
}

export function releaseHelperFilter(): string {
  return `AND (j.execution_id IS NOT NULL OR NOT EXISTS (
    SELECT 1 FROM public.product_releases r WHERE r.agent_id = j.assigned_agent_id AND r.state IN ('queued', 'dispatched')
      AND public.restart_helper_conflicts(j.executor, j.working_directory, r.repository_path, r.repository_path)
  ))`;
}

export async function dispatchRelease(client: Client, agent: string): Promise<unknown> {
  const { rows: [pending] } = await client.query<{ id: string }>(
    `SELECT r.id FROM public.product_releases r
     JOIN public.projects p ON p.id = r.project_id AND NOT p.archived AND NOT p.readonly
     WHERE r.agent_id = $1 AND r.state IN ('queued', 'dispatched')
       AND NOT EXISTS (SELECT 1 FROM public.jobs j WHERE j.assigned_agent_id = r.agent_id AND j.job_type = 'HELPER'
         AND (j.status = 'running' OR (j.status = 'queued' AND j.execution_id IS NOT NULL))
         AND public.restart_helper_conflicts(j.executor, j.working_directory, r.repository_path, r.repository_path))
     ORDER BY (r.state = 'dispatched') DESC, r.requested_at, r.id LIMIT 1 FOR UPDATE OF p SKIP LOCKED`, [agent]);
  if (!pending) return;
  const { rows: [order] } = await client.query(
    `UPDATE public.product_releases r SET state = 'dispatched' FROM public.workspaces w
     WHERE r.id = $1 AND r.state IN ('queued', 'dispatched') AND w.id = r.workspace_id AND w.project_id = r.project_id
       AND w.primary_workspace AND w.agent_id = r.agent_id AND w.working_directory = r.workspace_directory
       AND w.repository_path = r.repository_path AND w.main_branch = r.main_branch
     RETURNING r.id, r.workspace_directory, r.repository_path, r.main_branch, r.target_commit AS expected_base,
       r.attempt, r.git_tag AS release_tag,
       floor(extract(epoch FROM r.requested_at))::bigint::text AS release_timestamp`, [pending.id]);
  if (!order) {
    await client.query(`UPDATE public.product_releases SET state = 'blocked', detail = 'The primary workspace assignment changed.'
      WHERE id = $1 AND state IN ('queued', 'dispatched')`, [pending.id]);
    return;
  }
  const { rows } = await client.query<{ working_directory: string }>(
    `SELECT DISTINCT working_directory FROM public.jobs
     WHERE assigned_agent_id = $1 AND job_type = 'HELPER' AND executor <> 'shell'
       AND (status = 'running' OR (status = 'queued' AND execution_id IS NOT NULL))`, [agent]);
  return { ...order, helper_directories: rows.map(row => row.working_directory) };
}

export async function applyReleaseReport(client: Client, agent: string, report: Record<string, unknown>): Promise<void> {
  const { operation_id: id, attempt, status, base_commit: target, detail, receipt_only: receiptOnly } = report;
  if (Object.keys(report).some(key => !['event', 'agent_id', 'operation_id', 'attempt', 'status', 'base_commit', 'detail', 'receipt_only'].includes(key)) ||
      typeof id !== 'string' || typeof attempt !== 'number' || !Number.isInteger(attempt) || attempt < 1 ||
      typeof target !== 'string' || !oid.test(target) || (receiptOnly !== undefined && receiptOnly !== true) ||
      (status !== 'published' && status !== 'blocked') ||
      (status === 'published' ? detail !== null : typeof detail !== 'string' || !/^[ -~]{1,250}$/.test(detail))) {
    throw new ProjectError(400, 'Invalid release report.');
  }
  validateId(id, 'execution');
  if (!await hasReleaseSchema(client)) throw new ProjectError(409, 'Publishing requires migration 020.');
  const { rows: [owner] } = await client.query<{ project_id: string; project_version_id: string }>(
    'SELECT project_id, project_version_id FROM public.product_releases WHERE id = $1 AND agent_id = $2', [id, agent]);
  if (!owner) throw new ProjectError(404, 'Release operation not found.');
  await client.query('SELECT id FROM public.projects WHERE id = $1 FOR UPDATE', [owner.project_id]);
  const { rows: [current] } = await client.query<ProductRelease>(
    `SELECT ${columns} FROM public.product_releases WHERE id = $1`, [id]);
  if (target !== current.target_commit || attempt > current.attempt) {
    throw new ProjectError(409, 'Release report conflicts with the assigned target or attempt.');
  }
  if (attempt < current.attempt || (current.state === status && current.detail === detail)) return;
  if (receiptOnly || current.state !== 'dispatched') throw new ProjectError(409, 'The release report has no matching receipt or dispatch.');
  if (status === 'published') {
    const updated = await client.query(
      'UPDATE public.project_versions SET released_at = clock_timestamp() WHERE id = $1 AND released_at IS NULL',
      [owner.project_version_id]);
    if (!updated.rowCount) throw new ProjectError(409, 'The product version has already been published.');
  }
  await client.query('UPDATE public.product_releases SET state = $2, detail = $3 WHERE id = $1', [id, status, detail]);
}
