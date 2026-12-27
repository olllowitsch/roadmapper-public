import type { MilestoneReviewCandidate } from './milestone-review-order.js';
import { activeFixesBasis, type FixesBinding } from './fixes-consolidation.js';
import { privateGitOrder } from './provisional-development.js';
import { bindRunPackagePlan, checkRunOperation, hasDevelopmentRuns, recordBatchGitRecovery, recordRunFailure, recordRunGitCapabilityWait } from './development-runs.js';
import { afterPreparation, releaseDecision } from './automatic-starts.js';
import { hasReleaseSchema } from './product-releases.js';
import type { Client } from 'pg';
import { posix } from 'node:path';
import { ProjectError, validateId } from './projects.js';

export type GitOperation = {
  inspection_pause?: string;
  prepare_retry?: { run: string; generation: number };
  auto_code?: { state: string; detail?: string; job_id?: string };
  id: string;
  revision_id: string;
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

const columns = `to_jsonb(operation)->'auto_code' AS auto_code, id, revision_id, workspace_id, status, COALESCE(base_commit, expected_base) AS base_commit, detail, repository_path, main_branch,
  replaces_operation_id, attempt, ${setAside} AS set_aside,
  'roadmapper/' || revision_id AS branch, workspace_directory || '/roadmapper-' || revision_id AS worktree`;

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

export async function readGitOperation(client: Client, revision: string): Promise<GitOperation | null> {
  const { rows } = await client.query<GitOperation>(
    `SELECT ${columns} FROM public.git_operations operation WHERE revision_id = $1 ORDER BY requested_at DESC, id LIMIT 1`,
    [revision]);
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

export type DevelopmentGitOperation = GitOperation & {
  initial_operation_id: string;
  initial_auto_code: boolean;
  workspace_matches_operation: boolean;
};

export async function readDevelopmentGitOperation(client: Client, project: string, revision: string,
  workspace: DevelopmentWorkspace): Promise<DevelopmentGitOperation | null> {
  // A restart provisions the successor, while same-revision set-aside only removes a worktree.
  const { rows: [operation] } = await client.query<DevelopmentGitOperation>(
    `SELECT ${columns}, first_value(id) OVER (ORDER BY requested_at, id) AS initial_operation_id,
       first_value((to_jsonb(operation)->>'auto_code') IS NOT NULL) OVER (ORDER BY requested_at, id) AS initial_auto_code,
       (workspace_id = $3 AND agent_id = $4 AND workspace_directory = $5
        AND repository_path = $6 AND main_branch = $7) AS workspace_matches_operation
     FROM public.git_operations operation WHERE project_id = $1 AND revision_id = $2
       AND NOT ${setAside} ORDER BY requested_at DESC, id DESC LIMIT 1`,
    [project, revision, workspace.id, workspace.agent_id, workspace.working_directory,
      workspace.repository_path, workspace.main_branch]);
  return operation ?? null;
}

export async function queueGitOperation(client: Client, project: string, revision: string,
  workspace: DevelopmentWorkspace, automatic: boolean): Promise<GitOperation> {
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
  const workflow = automatic ? await releaseDecision(client, project, revision, workspace.id) : null;
  const { rows } = await client.query<GitOperation>(
    `INSERT INTO public.git_operations AS operation
       (project_id, revision_id, workspace_id, agent_id, workspace_directory, repository_path, main_branch${workflow ? ', auto_code' : ''})
     VALUES ($1, $2, $3, $4, $5, $6, $7${workflow ? ', $8' : ''}) RETURNING ${columns}`,
    [project, revision, workspace.id, workspace.agent_id, dir, repo, branch, ...(workflow ? [workflow] : [])]);
  return rows[0];
}

// Called under the project lock. Agent pulls also hold the agent lock and recheck
// reserved helpers before dispatch, including helpers belonging to another project.
async function conflictingHelpers(client: Client, agent: string, dir: string, oldRevision: string, newRevision: string) {
  const { rowCount } = await client.query(
    `SELECT 1 FROM public.jobs WHERE assigned_agent_id = $1 AND job_type = 'HELPER'
       AND (status = 'running' OR (status = 'queued' AND execution_id IS NOT NULL))
       AND public.restart_helper_conflicts(executor, working_directory,
         $2 || '/roadmapper-' || $3, $2 || '/roadmapper-' || $4) LIMIT 1`,
    [agent, dir, oldRevision, newRevision]);
  return Boolean(rowCount);
}

export async function queueRevisionRestart(client: Client, project: string, previous: string, revision: string): Promise<void> {
  const { rows: [source] } = await client.query<{
    id: string; agent_id: string; workspace_directory: string;
  }>(
    `SELECT g.id, g.agent_id, g.workspace_directory FROM public.git_operations g
     JOIN public.workspaces w ON w.id = g.workspace_id AND w.project_id = g.project_id
       AND w.primary_workspace AND w.agent_id = g.agent_id AND w.working_directory = g.workspace_directory
       AND w.repository_path = g.repository_path AND w.main_branch = g.main_branch
     JOIN public.agents a ON a.id = g.agent_id AND a.enabled
     WHERE g.project_id = $1 AND g.revision_id = $2 AND g.status = 'succeeded'
     ORDER BY g.requested_at DESC, g.id LIMIT 1 FOR SHARE OF a`, [project, previous]);
  if (!source) throw new ProjectError(409, 'The previous worktree has no verified current agent and workspace assignment.');
  if (await conflictingHelpers(client, source.agent_id, source.workspace_directory, previous, revision)) {
    throw new ProjectError(409, 'Wait for HELPER execution that can access the revision worktrees.');
  }
  await client.query(
    `INSERT INTO public.git_operations (project_id, revision_id, workspace_id, agent_id, workspace_directory,
       repository_path, main_branch, replaces_operation_id, expected_base)
     SELECT project_id, $2, workspace_id, agent_id, workspace_directory, repository_path, main_branch, id, base_commit
     FROM public.git_operations WHERE id = $1`, [source.id, revision]);
}

export async function resumeRevisionRestart(client: Client, project: string, revision: string, attempt: number): Promise<void> {
  const { rowCount } = await client.query(
    `UPDATE public.git_operations SET status = 'queued', attempt = attempt + 1,
       dispatched_at = NULL, finished_at = NULL, base_commit = NULL, detail = NULL
     WHERE project_id = $1 AND revision_id = $2 AND replaces_operation_id IS NOT NULL AND status = 'unclear'
       AND attempt = $3 AND attempt < 2147483647
       AND EXISTS (SELECT 1 FROM public.agents WHERE id = git_operations.agent_id AND enabled FOR SHARE)`, [project, revision, attempt]);
  if (!rowCount) throw new ProjectError(409, 'This Git attempt has no current, unconfirmed outcome to recheck.');
}

// A lease can expire after the agent has journaled the order. Only an untouched
// initial queue entry can be cancelled locally, under the same project lock as dispatch.
const untouchedRunOrder = `g.dispatched_at IS NULL AND o.delivered_at IS NULL AND g.replaces_operation_id IS NULL
  AND g.attempt=1 AND g.finished_at IS NULL AND g.base_commit IS NULL AND o.apply_attempt IS NULL`;

export async function cancelQueuedRunGit(client: Client, operation: string, detail: string) {
  const pending = await client.query(
    `SELECT 1 FROM public.git_operations g JOIN public.development_run_operations o ON o.operation_id=g.id
     WHERE g.id=$1 AND g.status='queued' AND ${untouchedRunOrder} FOR UPDATE OF g,o`, [operation]);
  if (pending.rowCount) await finishOperation(client, operation, 'queued', 'failed', null, detail);
}

export async function dispatchGitOperation(client: Client, agent: string, acceptRestart: boolean, acceptSetAside: boolean,
  acceptVerifiedMain: boolean, acceptGitRecovery: boolean, acceptPrivateBatch = false, acceptInitialGitRetry = false): Promise<unknown> {
  const sequential = await hasReleaseSchema(client);
  const runs = await hasDevelopmentRuns(client);
  const canRecover = acceptGitRecovery && acceptVerifiedMain;
  const canRetry = canRecover && acceptPrivateBatch && acceptInitialGitRetry;
  const assignedWorkspace = `w.id = g.workspace_id AND w.project_id = g.project_id
    AND w.primary_workspace AND w.agent_id = g.agent_id AND w.working_directory = g.workspace_directory
    AND w.repository_path = g.repository_path AND w.main_branch = g.main_branch`;
  // The agent pull serializes reservations. Keep the candidate's project locked
  // through authorization and dispatch, and skip it for this pull if it cannot run.
  const skipped: string[] = [];
  while (true) {
    const { rows: [pending] } = await client.query<{
      id: string; attempt: number; revision_id: string; workspace_directory: string; old_revision_id: string | null; expected_main: string | null; plan_base: string | null; delivered: boolean; fixes: FixesBinding | null; checkpoint: string; project: string;
    }>(
      `SELECT g.id, g.attempt, g.revision_id, g.workspace_directory, old.revision_id AS old_revision_id, g.status='dispatched' AS delivered,
         CASE WHEN g.replaces_operation_id IS NULL THEN to_jsonb(r)->'plan_release'->'fixes' END AS fixes,
         cv.checkpoint_id AS checkpoint, g.project_id AS project,
         CASE WHEN g.replaces_operation_id IS NULL THEN to_jsonb(r)->'plan_release'->>'base_commit' END AS plan_base,
         ${sequential ? 'COALESCE(accepted.target_commit, published.target_commit)' : 'NULL'} AS expected_main
       FROM public.git_operations g JOIN public.projects p ON p.id = g.project_id
       JOIN public.checkpoint_revisions r ON r.id=g.revision_id
       JOIN public.checkpoint_versions cv ON cv.id=r.checkpoint_version_id
       LEFT JOIN public.git_operations old ON old.id = g.replaces_operation_id
       ${runs ? `LEFT JOIN public.development_run_operations o ON o.operation_id=g.id
       LEFT JOIN public.development_runs run ON run.id=o.run_id AND run.completed=o.position AND to_jsonb(o)->>'invalidated_at' IS NULL` : ''}
       ${sequential ? `LEFT JOIN LATERAL (
         SELECT release.target_commit, version.sequence_number
         FROM public.project_versions version JOIN public.product_releases release ON release.project_version_id = version.id
         WHERE version.project_id = g.project_id AND release.state = 'published' AND version.released_at IS NOT NULL
         ORDER BY version.sequence_number DESC LIMIT 1
       ) published ON g.replaces_operation_id IS NULL
       LEFT JOIN LATERAL (
         SELECT acceptance.target_commit
         FROM public.checkpoint_acceptances acceptance
         JOIN public.git_operations previous ON previous.id = acceptance.git_operation_id AND previous.project_id = g.project_id
         JOIN public.checkpoint_revisions revision ON revision.id = previous.revision_id
         JOIN public.checkpoint_versions checkpoint ON checkpoint.id = revision.checkpoint_version_id
         JOIN public.project_versions version ON version.id = checkpoint.project_version_id AND version.project_id = g.project_id
         WHERE acceptance.state = 'completed' AND (version.sequence_number > published.sequence_number
           ${runs ? "OR (published.sequence_number IS NULL AND to_jsonb(run)->>'batch_state'='building')" : ''})
         ORDER BY acceptance.completed_at DESC, acceptance.id DESC LIMIT 1
       ) accepted ON true` : ''}
       WHERE g.agent_id = $1 AND NOT p.archived AND NOT p.readonly AND (
         (g.status = 'queued' AND (g.replaces_operation_id IS NULL OR $2)
           ${runs ? `AND (o.operation_id IS NULL OR (${untouchedRunOrder})
             OR (g.replaces_operation_id IS NULL AND g.attempt>1 AND g.dispatched_at IS NULL
                 AND o.delivered_at IS NOT NULL AND run.state IN ('running','pausing')))` : ''})
         OR ($2 AND g.status = 'dispatched' AND g.replaces_operation_id IS NOT NULL)
         OR (g.status='dispatched' AND g.replaces_operation_id IS NULL AND to_jsonb(r)->'plan_release' ? 'fixes'
           AND g.dispatched_at <= clock_timestamp() - interval '10 seconds')
         ${runs ? `OR (g.status='dispatched'
             AND (run.state IN ('running','pausing') ${canRecover ? `OR (run.state='stopped' AND EXISTS (
               SELECT 1 FROM public.workspaces w WHERE ${assignedWorkspace}))` : ''})
             AND o.delivered_at <= clock_timestamp() - interval '10 seconds')` : ''})
       AND (old.revision_id IS DISTINCT FROM g.revision_id OR $3)
       AND g.id <> ALL($4::uuid[])
       ${sequential ? `AND (published.target_commit IS NULL OR $5
         ${runs ? 'OR o.operation_id IS NOT NULL' : ''})` : ''}
       ORDER BY g.requested_at, g.id LIMIT 1 FOR UPDATE OF p SKIP LOCKED`,
      [agent, acceptRestart, acceptSetAside, skipped, ...(sequential ? [acceptVerifiedMain] : [])]);
    if (!pending) return;
    skipped.push(pending.id);
    const bounded = await checkRunOperation(client, pending.id);
    // A stopped run may reconcile an already dispatched operation without preparing Git.
    const recoveringRun = pending.delivered && canRecover && Boolean(bounded?.problem);
    if (bounded?.problem && !recoveringRun) {
      if (!pending.delivered) await cancelQueuedRunGit(client, pending.id, bounded.problem);
      continue;
    }
    const initialRetry = !pending.old_revision_id && pending.attempt > 1;
    if (initialRetry && !canRetry) {
      if (bounded && !bounded.problem) await recordRunGitCapabilityWait(client, bounded.run, true, true);
      continue;
    }
    if (bounded && (!canRecover || (bounded.run.batch_state && !acceptPrivateBatch))) {
      await recordRunGitCapabilityWait(client, bounded.run, true);
      continue;
    }
    if (pending.fixes && (!canRecover || !acceptPrivateBatch)) continue;
    const fixes = pending.fixes && await activeFixesBasis(client, pending.project, pending.checkpoint, pending.revision_id, pending.fixes);
    let fixesCandidate = fixes && fixes.approval?.released === pending.id ? fixes.candidate : undefined;
    const recoveringFixes = Boolean(pending.fixes && !fixesCandidate && pending.delivered);
    if (pending.fixes && !fixesCandidate) {
      if (!pending.delivered) {
        await finishOperation(client, pending.id, 'queued', 'failed', null, 'The approved Fixes candidate is stale.');
        continue;
      }
      // Recover an already delivered order from its original immutable REVIEW.
      // A receipt-only retry cannot provision another worktree on a stale basis.
      const { rows: [job] } = await client.query<{ candidate: MilestoneReviewCandidate }>(
        `SELECT definition_snapshot->'milestone_review_candidate' AS candidate
         FROM public.jobs WHERE id=$1 AND project_id=$2 AND job_type='REVIEW' AND NOT imported_history
           AND definition_snapshot->>'expected_candidate'=$3`,
        [pending.fixes.review.job, pending.project, pending.fixes.review.candidate]);
      if (!job?.candidate || job.candidate.run !== pending.fixes.review.run) continue;
      fixesCandidate = job.candidate;
    }
    if ((pending.plan_base || pending.expected_main) && !acceptVerifiedMain) continue;
    if (pending.plan_base && pending.expected_main && pending.plan_base !== pending.expected_main && !fixesCandidate) {
      await finishOperation(client, pending.id, 'queued', 'failed', null, 'The approved plan base differs from the required main commit.');
      continue;
    }
    if (pending.old_revision_id && await conflictingHelpers(client, agent, pending.workspace_directory,
      pending.old_revision_id, pending.revision_id)) continue;

    const { rows: [order] } = await client.query(
      `UPDATE public.git_operations g SET status = 'dispatched', dispatched_at = CASE WHEN $2 THEN clock_timestamp() ELSE COALESCE(dispatched_at, clock_timestamp()) END
       FROM public.workspaces w
       WHERE g.id = $1 AND g.status IN ('queued', 'dispatched') AND ${assignedWorkspace}
       RETURNING g.id, g.revision_id, g.workspace_directory, g.repository_path, g.main_branch, g.expected_base, g.attempt`, [pending.id, Boolean(fixesCandidate)]);
    if (order) {
      if (bounded) {
        await client.query('UPDATE public.development_run_operations SET delivered_at=clock_timestamp() WHERE operation_id=$1', [pending.id]);
        if (!bounded.problem) await recordRunGitCapabilityWait(client, bounded.run, false);
      }
      if (pending.old_revision_id) {
        const { rows } = await client.query<{ working_directory: string }>(
          `SELECT DISTINCT working_directory FROM public.jobs
           WHERE assigned_agent_id = $1 AND job_type = 'HELPER' AND executor <> 'shell'
             AND (status = 'running' OR (status = 'queued' AND execution_id IS NOT NULL))`, [agent]);
        return { ...order, old_revision_id: pending.old_revision_id,
          ...(pending.old_revision_id === pending.revision_id ? { set_aside: true } : {}),
          helper_directories: rows.map(row => row.working_directory) };
      }
      const { expected_base, attempt, ...initial } = order;
      const pinned = bounded?.run.last_commit ?? bounded?.run.main_base ?? pending.plan_base ?? pending.expected_main;
      if (bounded?.run.batch_state && !bounded.run.main_base && pinned) {
        await client.query('UPDATE public.development_runs SET main_base=$2 WHERE id=$1', [bounded.run.id, pinned]);
      }
      const batch = fixesCandidate ? { run: fixesCandidate.run, main_base: fixesCandidate.main_base,
        predecessor: fixesCandidate.chain.at(-1)!.revision,
        prefix: fixesCandidate.chain.map(({ revision, commit, tree }) => ({ revision, commit, tree })) }
        : bounded?.run.batch_state && await privateGitOrder(client, pending.id);
      if (bounded?.run.batch_state && !batch) throw new ProjectError(409, 'Private Git basis is unavailable.');
      if (batch && recoveringRun && bounded && !initialRetry) await recordBatchGitRecovery(client, bounded.run, order.revision_id);
      return { ...initial, ...(initialRetry ? { attempt } : {}), ...(pinned ? { expected_base: pinned } : {}), ...(recoveringRun || recoveringFixes ? { recovery_only: true } : {}), ...(batch ? { batch } : {}) };
    }

    if (pending.delivered && bounded) {
      await recordRunFailure(client, pending.id, 'Primary workspace assignment changed after Git dispatch.');
    } else if (pending.old_revision_id) {
      await client.query(
        `UPDATE public.git_operations SET status = 'unclear', detail = 'Primary workspace assignment changed.',
           finished_at = clock_timestamp() WHERE id = $1 AND status = 'queued'`, [pending.id]);
    } else {
      await finishOperation(client, pending.id, 'queued', 'failed', null, 'Primary workspace assignment changed before dispatch.');
      await recordRunFailure(client, pending.id);
    }
  }
}

async function finishOperation(client: Client, id: string, from: string, status: string, base: string | null,
  detail: string | null, retainRevision = false): Promise<void> {
  const { rows } = await client.query<{ revision_id: string; set_aside: boolean }>(
    `UPDATE public.git_operations AS operation SET status = $3, base_commit = $4, detail = $5, finished_at = clock_timestamp()
     WHERE id = $1 AND status = $2
     RETURNING revision_id, ${setAside} AS set_aside`, [id, from, status, base, detail]);
  if (rows.length !== 1) throw new ProjectError(409, 'Git operation cannot be completed in its current state.');
  if ((status === 'failed' && !retainRevision) || (status === 'succeeded' && rows[0].set_aside)) {
    const changed = await client.query(
      `UPDATE public.checkpoint_versions cv SET status = 'concept', updated_at = clock_timestamp()
       FROM public.checkpoint_revisions r
       WHERE r.id = $1 AND cv.id = r.checkpoint_version_id AND cv.status = 'in_progress'
         AND NOT EXISTS (SELECT 1 FROM public.checkpoint_revisions newer WHERE newer.checkpoint_version_id = cv.id
           AND newer.revision_number > r.revision_number)`, [rows[0].revision_id]);
    if (changed.rowCount !== 1) throw new ProjectError(409, 'Git result conflicts with the checkpoint state.');
  }
}


export function retryableInitialGitFailure(detail: unknown) {
  return detail === 'Workspace directory is not writable. Check agent filesystem permissions (e.g. ReadWritePaths in service configuration).' ||
    detail === 'Git worktree creation failed without partial state. Check filesystem permissions and disk space.' ||
    detail === 'The Git preparation attempt ended before a result was recorded. No revision artifacts were found.';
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
       CASE WHEN g.replaces_operation_id IS NULL THEN to_jsonb(r)->'plan_release'->>'base_commit' END AS plan_base
     FROM public.git_operations g JOIN public.checkpoint_revisions r ON r.id=g.revision_id WHERE g.id = $1`, [id]);
  if (current.expected_base) {
    if (typeof attempt !== 'number' || attempt > current.attempt ||
        status === 'failed' || base !== current.expected_base) {
      throw new ProjectError(409, 'Git result conflicts with the restart assignment.');
    }
    if (attempt < current.attempt) return; // A late duplicate from a superseded attempt.
  } else if (current.attempt > 1) {
    // Older initial assignments had no attempt field. Acknowledge their late
    // reports without letting them change the current attempt.
    if (attempt === undefined || (typeof attempt === 'number' && attempt < current.attempt)) return;
    if (attempt !== current.attempt) throw new ProjectError(409, 'Git preparation attempt changed.');
  } else if (attempt !== undefined) {
    throw new ProjectError(409, 'Unexpected Git attempt number.');
  }
  if (status === 'succeeded' && current.plan_base && current.plan_base !== base) {
    throw new ProjectError(409, 'Git did not prepare the approved checkpoint plan base.');
  }
  if (current.status === status && current.base_commit === base && current.detail === detail) return;
  if (receiptOnly) throw new ProjectError(409, 'This Git report has no committed receipt.');
  const bounded = await checkRunOperation(client, id);
  const pinned = bounded?.run.last_commit ?? bounded?.run.main_base;
  if (status === 'succeeded' && pinned && pinned !== base) {
    throw new ProjectError(409, 'Git did not prepare the bound base of the approved run.');
  }
  const retainRevision = status === 'failed' && Boolean(bounded?.run.batch_state === 'building' &&
    bounded.run.scope.milestone_mode && !bounded.problem && pinned && retryableInitialGitFailure(detail));
  await finishOperation(client, id, 'dispatched', status, base as string | null, detail as string | null, retainRevision);
  if (status === 'succeeded' && bounded?.run.batch_state && !bounded.run.main_base)
    await client.query('UPDATE public.development_runs SET main_base=$2 WHERE id=$1', [bounded.run.id, base]);
  // A delayed result can arrive while a less capable poll is waiting for redelivery.
  if (bounded && !bounded.problem) await recordRunGitCapabilityWait(client, bounded.run, false);
  if (status !== 'succeeded') await recordRunFailure(client, id);
  if (status === 'succeeded' && bounded?.run.scope.milestone_mode && !bounded.problem) {
    await client.query('SAVEPOINT run_package_plan');
    try {
      await bindRunPackagePlan(client, bounded.run, id, base as string);
    } catch (error) {
      await client.query('ROLLBACK TO SAVEPOINT run_package_plan');
      if (!(error instanceof ProjectError)) throw error;
      await recordRunFailure(client, id, error.message);
    }
    await client.query('RELEASE SAVEPOINT run_package_plan');
  }
  if (status === 'succeeded') await afterPreparation(client, id);
}
