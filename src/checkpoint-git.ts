import { gitOutcome } from './development-runs.js';
import type { Client } from 'pg';
import { posix } from 'node:path';
import { ProjectError, validateId } from './projects.js';

export type GitOperation = {
  inspection_pause?: string;
  prepare_retry?: { run: string; generation: number };
  auto_code?: { state: string; detail?: string; job_id?: string };
  id: string;
  revision_id: string | null;
  milestone_run_id: string | null;
  workspace_id: string;
  status: 'queued' | 'dispatched' | 'succeeded' | 'failed' | 'unclear';
  base_commit: string | null;
  detail: string | null;
  replaces_operation_id: string | null;
  set_aside: boolean;
  attempt: number;
  repository_path: string;
  main_branch: string;
  branch: string;
  worktree: string;
};

// A replacement on the same revision records cleanup without provisioning a successor.
const setAside = `EXISTS (SELECT 1 FROM public.git_operations source
  WHERE source.id = operation.replaces_operation_id AND source.revision_id = operation.revision_id)`;

// Historical installations may expose only the revision column.
const runOwner = "(to_jsonb(operation)->>'milestone_run_id')::uuid";
const columns = `${runOwner} AS milestone_run_id, to_jsonb(operation)->'auto_code' AS auto_code, id, revision_id, workspace_id, status, COALESCE(base_commit, expected_base) AS base_commit, detail, repository_path, main_branch,
  replaces_operation_id, attempt, ${setAside} AS set_aside,
  'roadmapper/' || coalesce(${runOwner},revision_id) AS branch,
  workspace_directory || '/roadmapper-' || coalesce(${runOwner},revision_id) AS worktree`;

export async function hasRevisionRestartSchema(client: Client): Promise<boolean> {
  const { rowCount } = await client.query('SELECT 1 FROM public.schema_migrations WHERE version = 16');
  return Boolean(rowCount);
}

// The replacement also prevents new jobs from launching while cleanup is pending.
export function discardedRevisionSql(revision: 'r.id' | 'j.checkpoint_revision_id' | '$1'): string {
  return `(COALESCE((SELECT (to_jsonb(batch_revision)->>'batch_invalidated')::boolean FROM public.checkpoint_revisions batch_revision WHERE batch_revision.id=${revision}),false) OR EXISTS (
    SELECT 1 FROM public.git_operations source
    JOIN public.git_operations replacement ON replacement.replaces_operation_id = source.id
    WHERE source.revision_id = ${revision}
  ))`;
}

export function setAsideRevisionSql(revision: 'r.id' | 'past.id'): string {
  return `EXISTS (SELECT 1 FROM public.git_operations operation
    WHERE operation.revision_id = ${revision} AND operation.status = 'succeeded' AND ${setAside})`;
}

export async function readGitOperation(client: Client, revision: string | null, operation?: string): Promise<GitOperation | null> {
  const { rows } = await client.query<GitOperation>(
    `SELECT ${columns} FROM public.git_operations operation WHERE CASE WHEN $2::uuid IS NULL THEN revision_id=$1 ELSE id=$2 END
     ORDER BY requested_at DESC, id LIMIT 1`, [revision, operation ?? null]);
  return rows[0] ?? null;
}

export async function readPendingGitOperation(client: Client, project: string) {
  const { rows } = await client.query<GitOperation & { agent_id: string }>(
    `SELECT ${columns}, agent_id FROM public.git_operations operation
     WHERE project_id = $1 AND status IN ('queued', 'dispatched', 'unclear')`, [project]);
  return rows[0] ?? null;
}

export async function developmentWorkspace(client: Client, project: string, expectedWorkspace?: string) {
  const { rows: [workspace] } = await client.query<{
    id: string; agent_id: string; working_directory: string; repository_path: string | null; main_branch: string | null;
    configuration_stamp: string;
  }>(
    `SELECT w.id, w.agent_id, w.working_directory, w.repository_path, w.main_branch,
       extract(epoch FROM w.updated_at)::text AS configuration_stamp
     FROM public.workspaces w JOIN public.agents a ON a.id = w.agent_id AND a.enabled
     WHERE w.project_id = $1 AND w.primary_workspace`, [project]);
  if (!workspace?.repository_path || !workspace.main_branch) {
    throw new ProjectError(409, 'Configure a primary workspace with a repository, main branch and enabled agent.');
  }
  if (expectedWorkspace && workspace.id !== expectedWorkspace.toLowerCase()) {
    throw new ProjectError(409, 'The authorized workspace is not the current primary workspace.');
  }
  return { ...workspace, repository_path: workspace.repository_path, main_branch: workspace.main_branch };
}

export type DevelopmentWorkspace = Awaited<ReturnType<typeof developmentWorkspace>>;

export async function queueGitOperation(client: Client, project: string, run: string,
  workspace: DevelopmentWorkspace): Promise<GitOperation> {
  if (!(await client.query('SELECT 1 FROM public.agents WHERE id = $1 AND enabled FOR SHARE', [workspace.agent_id])).rowCount) {
    throw new ProjectError(409, 'The assigned agent is disabled.');
  }
  const { repository_path: repo, working_directory: dir, main_branch: branch } = workspace;
  if (dir === '/' || posix.resolve(dir) !== dir || posix.resolve(repo) !== repo ||
      posix.dirname(repo) !== dir) {
    throw new ProjectError(400, 'Use absolute canonical paths with the repository directly inside the workspace directory.');
  }
  if (branch.startsWith('-') || branch.startsWith('refs/') || branch.startsWith('roadmapper/')) {
    throw new ProjectError(400, 'Use a local main branch name outside the roadmapper namespace.');
  }
  const { rows } = await client.query<GitOperation>(
    `INSERT INTO public.git_operations AS operation
       (project_id, milestone_run_id, workspace_id, agent_id, workspace_directory, repository_path, main_branch)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING ${columns}`,
    [project, run, workspace.id, workspace.agent_id, dir, repo, branch]);
  return rows[0];
}

// The agent must receive exactly one discriminator. Preserve schema 75
// orders verbatim, including recovery deliveries for existing worktrees.
export function gitOrderOwner({revision_id,milestone_run_id,...order}:Record<string,unknown>) {
  return {...order,...(milestone_run_id ? {milestone_run_id} : {revision_id})};
}

export async function dispatchGitOperation(client:Client, agent:string, runCapable:boolean) {
  const {rows:[order]}=await client.query(`SELECT g.id,g.revision_id,g.milestone_run_id,g.workspace_directory,g.repository_path,g.main_branch,
      g.attempt, r.stopped, r.paused, g.status,
      coalesce((SELECT ca.target_commit FROM public.checkpoint_acceptances ca
        JOIN public.git_operations prior ON prior.id=ca.git_operation_id WHERE prior.project_id=g.project_id AND ca.state='completed'
        ORDER BY ca.completed_at DESC LIMIT 1),(SELECT target_commit FROM public.product_releases rel
        JOIN public.project_versions pv ON rel.project_version_id=pv.id WHERE pv.project_id=g.project_id AND rel.state='published'
        ORDER BY pv.sequence_number DESC LIMIT 1)) AS expected_base
    FROM public.git_operations g JOIN public.milestone_runs r ON r.operation_id=g.id AND r.stage='preparing'
    JOIN public.projects p ON p.id=g.project_id AND NOT p.readonly AND NOT p.archived
    JOIN public.workspaces w ON w.id=g.workspace_id AND w.project_id=p.id AND w.agent_id=g.agent_id AND w.primary_workspace
      AND w.repository_path=g.repository_path AND w.main_branch=g.main_branch AND w.working_directory=g.workspace_directory
    WHERE g.agent_id=$1 AND ($2 OR g.milestone_run_id IS NULL) AND ((g.status='queued' AND NOT r.stopped AND NOT r.paused)
      OR (g.status='dispatched' AND g.dispatched_at<clock_timestamp()-interval '10 seconds'))
      AND NOT EXISTS (SELECT FROM public.jobs j WHERE j.assigned_agent_id=g.agent_id AND j.job_type='HELPER'
        AND (j.status='running' OR (j.status='queued' AND j.execution_id IS NOT NULL))
        AND public.restart_helper_conflicts(j.executor,j.working_directory,g.workspace_directory||'/roadmapper-'||coalesce(g.milestone_run_id,g.revision_id),g.repository_path))
    ORDER BY g.requested_at LIMIT 1 FOR UPDATE OF p,g SKIP LOCKED`,[agent,runCapable]);
  if (!order) return;
  await client.query("UPDATE public.git_operations SET status='dispatched',dispatched_at=clock_timestamp() WHERE id=$1",[order.id]);
  const {attempt,stopped,paused,status,expected_base,...initial}=order;
  await client.query('UPDATE public.milestone_runs SET expected_base=$2 WHERE operation_id=$1',[order.id,expected_base]);
  return {...gitOrderOwner(initial),...(attempt>1 && {attempt}),...(expected_base && {expected_base}),...((stopped||paused) && {recovery_only:true})};
}

export async function applyGitReport(client: Client, agent: string, fields: Record<string, unknown>): Promise<void> {
  const { operation_id: id, status, base_commit: base, detail, attempt, receipt_only: receiptOnly } = fields;
  if (Object.keys(fields).some(key => !['event', 'agent_id', 'operation_id', 'status', 'base_commit', 'detail', 'attempt', 'receipt_only'].includes(key)) ||
      (receiptOnly !== undefined && receiptOnly !== true) ||
      (attempt !== undefined && (typeof attempt !== 'number' || !Number.isInteger(attempt) || attempt < 1)) ||
      typeof id !== 'string' || (status !== 'succeeded' && status !== 'failed' && status !== 'unclear') ||
      (base !== null && (typeof base !== 'string' || !/^([a-f0-9]{40}|[a-f0-9]{64})$/.test(base))) ||
      (status === 'succeeded' ? (base === null || detail !== null) :
        (typeof detail !== 'string' || !/^[ -~]{1,250}$/.test(detail))) ||
      (status === 'failed' && base !== null)) {
    throw new ProjectError(400, 'Invalid Git operation report.');
  }
  validateId(id, 'execution');
  const owner = await client.query<{ project_id: string }>(
    'SELECT project_id FROM public.git_operations WHERE id = $1 AND agent_id = $2', [id, agent]);
  if (!owner.rows[0]) throw new ProjectError(404, 'Git operation not found.');
  await client.query('SELECT id FROM public.projects WHERE id = $1 FOR UPDATE', [owner.rows[0].project_id]);
  const { rows: [current] } = await client.query<GitOperation & { expected_base: string | null; plan_base: string | null }>(
    `SELECT g.status, g.base_commit, g.detail, g.expected_base, g.attempt,
       m.expected_base AS plan_base
     FROM public.git_operations g LEFT JOIN public.milestone_runs m ON m.operation_id=g.id WHERE g.id=$1`, [id]);
  if (current.attempt>1) {
    // Older initial assignments had no attempt field. Acknowledge their late
    // reports without letting them change the current attempt.
    if (attempt === undefined || (typeof attempt === 'number' && attempt < current.attempt)) return;
    if (attempt !== current.attempt) throw new ProjectError(409, 'Git preparation attempt changed.');
  } else if (attempt !== undefined) {
    throw new ProjectError(409, 'Unexpected Git attempt number.');
  }
  if (status === 'succeeded' && current.plan_base && current.plan_base !== base) {
    throw new ProjectError(409, 'Git did not prepare the last integrated project commit.');
  }
  if (current.status === status && current.base_commit === base && current.detail === detail) return;
  if (receiptOnly) throw new ProjectError(409, 'This Git report has no committed receipt.');
  const updated=await client.query(`UPDATE public.git_operations SET status=$2,base_commit=$3,detail=$4,finished_at=clock_timestamp()
    WHERE id=$1 AND status='dispatched' AND EXISTS (SELECT FROM public.milestone_runs r WHERE r.operation_id=$1 AND r.stage='preparing')`,
    [id,status,base,detail]);
  if (!updated.rowCount) throw new ProjectError(409,'Git operation no longer current.');
  await gitOutcome(client,id,status,detail as string|null);
}
