import { hasIsolatedLifecycle, hasIsolatedTests, snapshotTestPlan, testDetails, testOrder } from './isolated-tests.js';
import { hasCodexProfiles, isolatedTestStatus, readCodexProfile } from './codex-profiles.js';
import { hasReleaseSchema, releaseHelperFilter, requireNoRelease } from './product-releases.js';
import { acceptanceHelperFilter, hasAcceptanceSchema, purgeLateStdout, requireNoAcceptance } from './acceptance.js';
import { discardedRevisionSql, hasRevisionRestartSchema } from './checkpoint-git.js';
import type { Client } from 'pg';
import { codeWorktree, requireCodeParent, selectCodeSession } from './code-jobs.js';
import { withDatabase } from './database.js';
import { ProjectError, requireWritableProject, validateId, withLockedProject } from './projects.js';

const outputLimit = 256 * 1024;
const blockLimit = 32 * 1024;
const maxSequence = 2 * outputLimit;
const codexResultLimit = 128 * 1024;
const contextLimit = 32 * 1024;
const reasoningEfforts = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const jobScope = 'project_id = $1 AND checkpoint_revision_id = $2 AND id = $3';
const jobLinks = 'parent_job_id, git_operation_id, assigned_agent_id, session_id, resume_session_id';
const summary = 'id, workspace_id, job_type, executor, title, status, created_at, started_at, finished_at, exit_code, failure, cancel_requested_at';
const jobDetails = `${summary}, ${jobLinks}, working_directory, model, reasoning_effort, stdout_truncated, stderr_truncated,
  to_jsonb(j) ->> 'codex_profile' AS codex_profile,
  (to_jsonb(j) ->> 'codex_finished_at')::timestamptz AS codex_finished_at,
  (SELECT name FROM public.workspaces WHERE id = j.workspace_id AND project_id = j.project_id) workspace_name`;

function object(input: unknown, keys: string[]): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(key => !keys.includes(key))) throw new ProjectError(400, 'Invalid job data.');
  return input as Record<string, unknown>;
}

function id(input: unknown, label: 'workspace' | 'revision' | 'job' | 'execution' | 'context document' | 'session'): string {
  if (typeof input !== 'string') throw new ProjectError(400, `Invalid ${label} ID.`);
  validateId(input, label);
  return input.toLowerCase();
}

function jobText(value: unknown, limit: number, label: string): string {
  if (typeof value !== 'string' || !value.trim() || !value.isWellFormed() ||
      value.includes('\0') || Buffer.byteLength(value) > limit) {
    throw new ProjectError(400, 'Enter a ' + label + ' within the size limit.');
  }
  return value;
}

async function requireRevision(client: Client, project: string, revision: string, forNewJob = false): Promise<void> {
  const discarded = forNewJob && await hasRevisionRestartSchema(client) ? discardedRevisionSql('r.id') : 'false';
  const { rows: [match] } = await client.query<{ discarded: boolean; released_at: Date | null }>(
    `SELECT ${discarded} AS discarded, pv.released_at FROM public.checkpoint_revisions r
     JOIN public.checkpoint_versions v ON v.id = r.checkpoint_version_id
     JOIN public.project_versions pv ON pv.id = v.project_version_id AND pv.project_id = $1
     JOIN public.checkpoints c ON c.id = v.checkpoint_id
     JOIN public.milestones m ON m.id = c.milestone_id AND m.project_id = $1
     WHERE r.id = $2`, [project, revision]);
  if (!match) throw new ProjectError(404, 'Checkpoint revision not found.');
  if (forNewJob && match.released_at) throw new ProjectError(409, 'Jobs cannot be added to a published revision.');
  if (match.discarded) throw new ProjectError(409, 'Jobs cannot be added to a discarded revision.');
}

export function enqueueJob(project: string, revision: string, input: unknown): Promise<unknown> {
  validateId(project, 'project');
  validateId(revision, 'revision');
  const fields = object(input, ['workspace_id', 'job_type', 'executor', 'title', 'prompt', 'model', 'reasoning_effort', 'context_ids', 'parent_job_id', 'resume_session_id']);
  const { executor, job_type: type, model, reasoning_effort: reasoning, context_ids: contextIds } = fields;
  const code = type === 'CODE';
  const review = type === 'REVIEW';
  if (!((code || review) && executor === 'codex') &&
      !(type === 'HELPER' && (executor === 'shell' || executor === 'codex'))) {
    throw new ProjectError(400, 'Use CODE or REVIEW with Codex, or HELPER with Shell or Codex.');
  }
  if (!code && fields.parent_job_id !== undefined) throw new ProjectError(400, 'Only CODE can have a parent.');
  const parent = fields.parent_job_id === undefined ? null : id(fields.parent_job_id, 'job');
  if (fields.resume_session_id !== undefined && (!code || !parent)) {
    throw new ProjectError(400, 'Only a CODE child can select a session.');
  }
  const requestedSession = fields.resume_session_id === undefined || fields.resume_session_id === 'new'
    ? null : id(fields.resume_session_id, 'session');
  if (executor === 'shell' && (model !== undefined || reasoning !== undefined || contextIds !== undefined)) {
    throw new ProjectError(400, 'Model, reasoning and context are Codex settings.');
  }
  if (model !== undefined && (typeof model !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(model))) {
    throw new ProjectError(400, 'Invalid Codex model.');
  }
  if (reasoning !== undefined && (typeof reasoning !== 'string' || !reasoningEfforts.includes(reasoning))) {
    throw new ProjectError(400, 'Invalid Codex reasoning effort.');
  }
  if (contextIds !== undefined && (!Array.isArray(contextIds) || contextIds.length > 32)) {
    throw new ProjectError(400, 'Select up to 32 context documents.');
  }
  const selected = [...new Set((contextIds ?? []).map((value: unknown) => id(value, 'context document')))];
  const workspace = id(fields.workspace_id, 'workspace');
  const title = jobText(fields.title, 200, 'job title').trim();
  const prompt = review && (fields.prompt === undefined || (typeof fields.prompt === 'string' && !fields.prompt.trim()))
    ? 'Review the current candidate using the prepared review instructions in the checkpoint definition. If there are none, review it against the acceptance criteria. Report findings and supporting evidence.'
    : jobText(fields.prompt, 8192, executor === 'shell' ? 'shell script' : 'Codex prompt');
  return withLockedProject(project, async (client, state) => {
    requireWritableProject(state);
    await requireRevision(client, project, revision, true);
    const documents = selected.length ? (await client.query(
      'SELECT id, name, content, updated_at FROM public.project_contexts WHERE project_id = $1 AND id = ANY($2::uuid[]) ORDER BY name, id',
      [project, selected])).rows : [];
    if (documents.length !== selected.length) throw new ProjectError(404, 'Project context document not found.');
    const snapshot = executor === 'codex' ? JSON.stringify(documents) : null;
    if (snapshot && Buffer.byteLength(snapshot) > contextLimit) {
      throw new ProjectError(400, 'Selected project context exceeds 32 KiB.');
    }
    if (code || review) {
      await requireNoRelease(client, project);
      await requireNoAcceptance(client, project);
      const proof = await codeWorktree(client, project, revision, workspace);
      if (!proof) throw new ProjectError(409, 'Use the verified worktree of the released current revision.');
      if (code) await requireCodeParent(client, project, revision, proof.id, parent);
      const configured = await hasCodexProfiles(client);
      const profile = configured ? readCodexProfile(code ? proof.code_profile : proof.review_profile, code ? 'CODE' : 'REVIEW') : null;
      if (profile === 'development' && requestedSession) {
        throw new ProjectError(409, 'Development jobs start a new session.');
      }
      const resume = parent && fields.resume_session_id !== 'new' && profile !== 'development'
        ? await selectCodeSession(client, project, revision, proof.id, proof.agent_id, requestedSession) : null;
      const { rows } = await client.query(
        `INSERT INTO public.jobs
          (project_id, checkpoint_revision_id, workspace_id, assigned_agent_id, working_directory, job_type, executor,
           title, prompt, model, reasoning_effort, context_snapshot, parent_job_id, git_operation_id, definition_snapshot,
           resume_session_id ${configured ? ', codex_profile' : ''})
         VALUES ($1, $2, $3, $4, $5, $6, 'codex', $7, $8, $9, $10, $11::jsonb, $12, $13, $14::jsonb, $15 ${configured ? ', $16' : ''})
         RETURNING ${summary}, ${jobLinks}${configured ? ', codex_profile' : ''}`,
        [project, revision, workspace, proof.agent_id, proof.worktree, type, title, prompt, model, reasoning, snapshot,
          parent, proof.id, JSON.stringify(proof.definition_snapshot), resume, ...(configured ? [profile] : [])]);
      if (profile === 'isolated-tests' && await hasIsolatedTests(client)) {
        await snapshotTestPlan(client, rows[0].id);
        const test = await testDetails(client, rows[0].id);
        if (test) return { ...rows[0], isolated_test_status: test.status, isolated_test: test };
      }
      return { ...rows[0], isolated_test_status: isolatedTestStatus(rows[0]) };
    }
    const { rows } = await client.query(
      `INSERT INTO public.jobs
        (project_id, checkpoint_revision_id, workspace_id, assigned_agent_id, working_directory, job_type, executor, title, prompt,
         model, reasoning_effort, context_snapshot)
       SELECT w.project_id, $2, w.id, w.agent_id, w.working_directory, 'HELPER', $6, $4, $5, $7, $8, $9::jsonb
       FROM public.workspaces w JOIN public.agents a ON a.id = w.agent_id AND a.enabled
       WHERE w.project_id = $1 AND w.id = $3
       RETURNING ${summary}`, [project, revision, workspace, title, prompt, executor, model, reasoning, snapshot]);
    if (!rows.length) throw new ProjectError(404, 'Workspace with an enabled agent not found.');
    return rows[0];
  });
}

export function getJobs(project: string, revision: string, job?: string): Promise<unknown> {
  if (!job) {
    validateId(project, 'project');
    validateId(revision, 'revision');
    return withDatabase(2000, async client => {
      await requireRevision(client, project, revision);
      const { rows } = await client.query(
        `SELECT ${summary}, ${jobLinks}, to_jsonb(j) ->> 'codex_profile' AS codex_profile
         FROM public.jobs j WHERE project_id = $1 AND checkpoint_revision_id = $2 ORDER BY created_at, id`, [project, revision]);
      return rows;
    });
  }
  return readJob(project, revision, job, async (client, keys) => {
    const { rows: [row] } = await client.query(
      `SELECT ${jobDetails}, prompt, context_snapshot, result, definition_snapshot,
         to_jsonb(j) ->> 'stdout_purged_at' AS stdout_purged_at,
         COALESCE(j.stdout, live.stdout) stdout, COALESCE(j.stderr, live.stderr) stderr
       FROM public.jobs j
       LEFT JOIN LATERAL (
         SELECT string_agg(content, ''::bytea ORDER BY sequence_number) FILTER (WHERE stream = 'stdout') stdout,
                string_agg(content, ''::bytea ORDER BY sequence_number) FILTER (WHERE stream = 'stderr') stderr
         FROM public.job_outputs WHERE job_id = j.id AND j.status = 'running'
       ) live ON true
       WHERE ${jobScope}`, keys);
    if (!row) throw new ProjectError(404, 'Job not found.');
    const test = isolatedTestStatus(row) && await hasIsolatedTests(client) ? await testDetails(client, row.id) : undefined;
    return { ...row, isolated_test_status: test?.status ?? isolatedTestStatus(row), isolated_test: test,
      stdout: row.stdout_purged_at ? null : row.stdout?.toString('utf8') ?? null, stderr: row.stderr?.toString('utf8') ?? null };
  });
}

function readJob<T>(project: string, revision: string, job: string, read: (client: Client, keys: string[]) => Promise<T>): Promise<T> {
  validateId(project, 'project');
  validateId(revision, 'revision');
  validateId(job, 'job');
  return withDatabase(2000, async client => {
    await requireRevision(client, project, revision);
    return read(client, [project, revision, job]);
  });
}

export function getJobDetails(project: string, revision: string, job: string, includePrompt: boolean): Promise<unknown> {
  return readJob(project, revision, job, async (client, keys) => {
    const { rows: [row] } = await client.query(
      `SELECT ${jobDetails}, stdout_purged_at${includePrompt ? ', prompt' : ''}
       FROM public.jobs j WHERE ${jobScope}`, keys);
    if (!row) throw new ProjectError(404, 'Job not found.');
    const test = isolatedTestStatus(row) && await hasIsolatedTests(client) ? await testDetails(client, row.id) : undefined;
    return { ...row, isolated_test_status: test?.status ?? isolatedTestStatus(row), isolated_test: test };
  });
}

export function getJobResult(project: string, revision: string, job: string): Promise<unknown> {
  return readJob(project, revision, job, async (client, keys) => {
    const { rows: [row] } = await client.query(
      `SELECT id, status, executor, finished_at, exit_code, failure, session_id, result,
         executor = 'shell' AS output_is_result
       FROM public.jobs WHERE ${jobScope}`, keys);
    if (!row) throw new ProjectError(404, 'Job not found.');
    return row;
  });
}

export async function readProjectJobSummaries(client: Client, project: string, terminal: boolean,
  limit: number, resultCharacters: number) {
  const recent = terminal ? "status IN ('completed', 'failed', 'cancelled')" : "status IN ('queued', 'running')";
  const order = terminal ? 'finished_at DESC NULLS LAST, created_at DESC, id DESC'
    : "(status = 'running') DESC, (execution_id IS NOT NULL) DESC, created_at, id";
  const { rows } = await client.query<{
    id: string; revision_id: string; job_type: string; executor: string; status: string;
    result_preview?: string | null; result_truncated?: boolean;
  }>(
    `SELECT ${summary}, checkpoint_revision_id AS revision_id,
       parent_job_id, assigned_agent_id, reserved_at, execution_id IS NOT NULL AS reserved,
       discarded_revision AS revision_discarded
       ${terminal ? `, left(result, $3) AS result_preview, COALESCE(char_length(result) > $3, false) AS result_truncated,
         stdout_purged_at, stdout_truncated, stderr_truncated` : ''}
     FROM (
       SELECT j.*, ${discardedRevisionSql('j.checkpoint_revision_id')} AS discarded_revision
       FROM public.jobs j WHERE project_id = $1 AND ${recent}
     ) selected ORDER BY ${order} LIMIT $2`, terminal ? [project, limit, resultCharacters] : [project, limit]);
  return rows;
}

export async function hasPendingDevelopmentJob(client: Client, project: string): Promise<boolean> {
  const { rowCount } = await client.query(
    `SELECT 1 FROM public.jobs WHERE project_id = $1 AND job_type IN ('CODE', 'REVIEW')
     AND status IN ('queued', 'running') LIMIT 1`, [project]);
  return Boolean(rowCount);
}

export const maxOutputPageBlocks = 4;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function formatOutput(content: Buffer) {
  try {
    return { encoding: 'utf8', content: utf8.decode(content) };
  } catch {
    // Output may be binary, or a multibyte character may straddle blocks.
    return { encoding: 'base64', content: content.toString('base64') };
  }
}

export function getJobOutput(project: string, revision: string, job: string, after = 0, limit = 1): Promise<unknown> {
  sequence(after, 0);
  if (!Number.isInteger(limit) || limit < 1 || limit > maxOutputPageBlocks) {
    throw new ProjectError(400, `Select between 1 and ${maxOutputPageBlocks} output blocks.`);
  }
  return readJob(project, revision, job, async (client, keys) => {
    // Read the watermark, cleanup marker and page in one MVCC snapshot.
    const { rows } = await client.query<{
      status: string; live_output: boolean; output_sequence: number; legacy: boolean;
      stdout_purged_at: Date | null; stdout_truncated: boolean | null; stderr_truncated: boolean | null;
      sequence_number: number | null; stream: 'stdout' | 'stderr' | null; content: Buffer | null;
    }>(
      `WITH selected AS (
         SELECT id, status, live_output, output_sequence, stdout_truncated, stderr_truncated,
           CASE WHEN stdout_purged_at IS NULL THEN stdout END AS stdout, stderr, stdout_purged_at
         FROM public.jobs WHERE ${jobScope}
       )
       SELECT j.status, j.live_output, j.output_sequence, j.stdout_purged_at, j.stdout_truncated, j.stderr_truncated,
         (NOT j.live_output AND (j.stdout IS NOT NULL OR j.stderr IS NOT NULL)) AS legacy,
         page.sequence_number, page.stream, page.content
       FROM selected j
       LEFT JOIN LATERAL (
         (SELECT sequence_number, stream, content FROM public.job_outputs
          WHERE j.live_output AND job_id = j.id AND sequence_number > $4
          ORDER BY sequence_number LIMIT $6)
         UNION ALL
         (SELECT sequence_number, stream, content FROM (
            SELECT row_number() OVER (ORDER BY stream_order, offset_bytes)::integer AS sequence_number,
              stream, substring(bytes FROM offset_bytes + 1 FOR $5) AS content
            FROM (VALUES (1, 'stdout', j.stdout), (2, 'stderr', j.stderr)) AS saved(stream_order, stream, bytes)
            CROSS JOIN LATERAL generate_series(0, octet_length(bytes) - 1, $5) AS offsets(offset_bytes)
            WHERE NOT j.live_output
          ) legacy WHERE sequence_number > $4 ORDER BY sequence_number LIMIT $6)
       ) page ON true
       ORDER BY page.sequence_number`, [...keys, after, blockLimit, limit + 1]);
    const [row] = rows;
    if (!row) throw new ProjectError(404, 'Job not found.');
    const blocks = rows.slice(0, limit).flatMap(({ sequence_number, stream, content }) =>
      content === null ? [] : [{ sequence_number, stream, ...formatOutput(content) }]);
    const hasMore = rows.length > limit;
    const terminal = row.status !== 'queued' && row.status !== 'running';
    return {
      id: job.toLowerCase(), status: row.status, terminal,
      source: row.live_output ? 'sequenced' : row.legacy ? 'legacy' : terminal ? 'none' : 'pending',
      stdout_purged_at: row.stdout_purged_at,
      stdout_truncated: row.stdout_truncated, stderr_truncated: row.stderr_truncated,
      blocks, has_more: hasMore,
      next_after_sequence: Math.max(blocks.at(-1)?.sequence_number ?? after, hasMore ? 0 : row.output_sequence),
    };
  });
}

export function requestJobCancellation(project: string, revision: string, job: string): Promise<unknown> {
  validateId(project, 'project');
  validateId(revision, 'revision');
  validateId(job, 'job');
  return withLockedProject(project, async (client, state) => {
    requireWritableProject(state);
    await requireRevision(client, project, revision);
    const { rows: [row] } = await client.query(
      `UPDATE public.jobs SET
         cancel_requested_at = CASE WHEN status IN ('queued', 'running')
           THEN COALESCE(cancel_requested_at, clock_timestamp()) ELSE cancel_requested_at END,
         status = CASE WHEN status = 'queued' AND execution_id IS NULL THEN 'cancelled' ELSE status END,
         finished_at = CASE WHEN status = 'queued' AND execution_id IS NULL THEN clock_timestamp() ELSE finished_at END
       WHERE project_id = $1 AND checkpoint_revision_id = $2 AND id = $3
         AND (job_type IN ('HELPER', 'CODE') OR (job_type = 'REVIEW' AND git_operation_id IS NOT NULL))
       RETURNING ${summary}`, [project, revision, job]);
    if (!row) throw new ProjectError(404, 'Cancellable job not found.');
    return row;
  });
}

export async function pendingCancellations(client: Client, agent: string): Promise<unknown[]> {
  const { rows } = await client.query(
    `WITH pending AS (
       SELECT id FROM public.jobs
       WHERE assigned_agent_id = $1 AND managed_execution
         AND (job_type IN ('HELPER', 'CODE') OR (job_type = 'REVIEW' AND git_operation_id IS NOT NULL))
         AND status IN ('queued', 'running') AND cancel_requested_at IS NOT NULL
       ORDER BY last_delivered_at, id LIMIT 64 FOR UPDATE SKIP LOCKED
     )
     UPDATE public.jobs j SET last_delivered_at = clock_timestamp()
     FROM pending WHERE pending.id = j.id
     RETURNING j.id, j.execution_id`, [agent]);
  return rows;
}

// Keep the restart path rules, including conservative handling of Shell and
// ambiguous paths. The authenticated pull locks the agent across both queries.
const helperAgainstDevelopment = `AND NOT EXISTS (
  SELECT 1 FROM public.jobs development WHERE development.assigned_agent_id = j.assigned_agent_id
    AND development.job_type IN ('CODE', 'REVIEW') AND development.execution_id IS NOT NULL
    AND development.status IN ('queued', 'running')
    AND public.restart_helper_conflicts(j.executor, j.working_directory,
      development.working_directory, development.working_directory)
)`;
const developmentAgainstHelper = `AND NOT EXISTS (
  SELECT 1 FROM public.jobs helper WHERE helper.assigned_agent_id = j.assigned_agent_id AND helper.job_type = 'HELPER'
    AND (helper.status = 'running' OR (helper.status = 'queued' AND helper.execution_id IS NOT NULL))
    AND public.restart_helper_conflicts(helper.executor, helper.working_directory, j.working_directory, j.working_directory)
)`;

// The authenticated pull holds the agent row lock until the reservation commits.
export async function reserveJob(client: Client, agent: string, acceptCodex: boolean, managed: boolean,
  acceptCode: boolean, acceptReviewResume: boolean, acceptProfiles = false, acceptIsolatedTests = false, acceptDevelopment = false): Promise<unknown> {
  const restartSchema = await hasRevisionRestartSchema(client);
  if (acceptCode && acceptCodex && managed) {
    const development = await reserveDevelopment(client, agent, acceptReviewResume, acceptProfiles, acceptIsolatedTests, acceptDevelopment, restartSchema);
    if (development) return development;
  }
  // Keep the installed version able to serve existing HELPER jobs during a staged schema upgrade.
  const restartFilter = restartSchema ? `
         ${helperAgainstDevelopment}
         AND ((j.execution_id IS NOT NULL AND (NOT j.managed_execution OR j.launch_id IS NOT NULL))
           OR NOT ${discardedRevisionSql('j.checkpoint_revision_id')})
         AND (j.execution_id IS NOT NULL OR NOT EXISTS (
           SELECT 1 FROM public.git_operations g
           JOIN public.git_operations old ON old.id = g.replaces_operation_id
           WHERE g.agent_id = j.assigned_agent_id AND g.status IN ('queued', 'dispatched', 'unclear')
             AND (g.status = 'dispatched' OR public.restart_helper_conflicts(j.executor, j.working_directory,
               old.workspace_directory || '/roadmapper-' || old.revision_id,
               g.workspace_directory || '/roadmapper-' || g.revision_id))
         ))
  ` : '';
  const releaseFilter = await hasReleaseSchema(client) ? releaseHelperFilter() : '';
  const acceptanceFilter = await hasAcceptanceSchema(client) ? acceptanceHelperFilter() : '';
  const { rows } = await client.query(
    `WITH candidate AS (
       SELECT j.id FROM public.jobs j
       JOIN public.projects p ON p.id = j.project_id AND NOT p.readonly AND NOT p.archived
       JOIN public.workspaces w ON w.id = j.workspace_id AND w.project_id = p.id
         AND w.agent_id = j.assigned_agent_id AND w.working_directory = j.working_directory
       WHERE j.assigned_agent_id = $1 AND j.status = 'queued' AND j.job_type = 'HELPER'
         AND (j.executor = 'shell' OR ($2 AND j.executor = 'codex'))
         ${restartFilter}
         ${acceptanceFilter}
         ${releaseFilter}
         AND j.cancel_requested_at IS NULL AND (j.execution_id IS NULL OR j.managed_execution = $3)
         AND (j.last_delivered_at IS NULL OR j.last_delivered_at <= clock_timestamp() - interval '10 seconds')
       ORDER BY j.last_delivered_at NULLS FIRST, j.created_at, j.id
       FOR UPDATE OF p, j SKIP LOCKED LIMIT 1
     )
     UPDATE public.jobs j SET execution_id = COALESCE(j.execution_id, gen_random_uuid()),
       reserved_at = COALESCE(j.reserved_at, clock_timestamp()), last_delivered_at = clock_timestamp(),
       managed_execution = $3
     FROM candidate WHERE j.id = candidate.id
     RETURNING j.id, j.execution_id, j.job_type, j.executor, j.working_directory, j.prompt,
       j.model, j.reasoning_effort, j.context_snapshot`, [agent, acceptCodex, managed]);
  return rows[0];
}

async function reserveDevelopment(client: Client, agent: string, acceptReviewResume: boolean, acceptProfiles: boolean, acceptIsolatedTests: boolean, acceptDevelopment: boolean, restartSchema: boolean): Promise<unknown> {
  const { rows: [candidate] } = await client.query<{
    id: string; project_id: string; checkpoint_revision_id: string; workspace_id: string;
    git_operation_id: string; working_directory: string; codex_profile: string | null; execution_id: string | null;
  }>(
    `SELECT j.id, j.project_id, j.checkpoint_revision_id, j.workspace_id, j.git_operation_id, j.working_directory,
       to_jsonb(j) ->> 'codex_profile' AS codex_profile, j.execution_id
     FROM public.jobs j
     JOIN public.projects p ON p.id = j.project_id AND NOT p.readonly AND NOT p.archived
     JOIN public.git_operations g ON g.id = j.git_operation_id AND g.status = 'succeeded'
     JOIN public.workspaces w ON w.id = j.workspace_id AND w.project_id = p.id AND w.primary_workspace
       AND w.agent_id = j.assigned_agent_id AND w.working_directory = g.workspace_directory
       AND w.repository_path = g.repository_path AND w.main_branch = g.main_branch
     WHERE j.assigned_agent_id = $1 AND j.status = 'queued'
       AND ((j.job_type = 'CODE' AND (j.resume_session_id IS NULL OR $2)) OR (j.job_type = 'REVIEW' AND $2))
       ${restartSchema ? developmentAgainstHelper : ''}
       AND j.cancel_requested_at IS NULL
       AND (j.last_delivered_at IS NULL OR j.last_delivered_at <= clock_timestamp() - interval '10 seconds')
       AND NOT EXISTS (
         SELECT 1 FROM public.jobs active WHERE active.project_id = j.project_id AND active.id <> j.id
           AND active.job_type IN ('CODE', 'REVIEW') AND active.execution_id IS NOT NULL
           AND active.status IN ('queued', 'running')
       )
     ORDER BY j.last_delivered_at NULLS FIRST, j.created_at, j.id
     LIMIT 1 FOR UPDATE OF p, j SKIP LOCKED`, [agent, acceptReviewResume]);
  if (!candidate) return;
  const proof = await codeWorktree(client, candidate.project_id, candidate.checkpoint_revision_id, candidate.workspace_id);
  if (!proof || proof.id !== candidate.git_operation_id || proof.agent_id !== agent ||
      proof.worktree !== candidate.working_directory) return;

  if (candidate.codex_profile && (!acceptProfiles || (candidate.codex_profile === 'development' && !acceptDevelopment))) {
    // An earlier delivery may still be in flight. Never replace its result.
    if (!candidate.execution_id) {
      await client.query(
        `UPDATE public.jobs SET execution_id = gen_random_uuid(), reserved_at = clock_timestamp(),
           last_delivered_at = clock_timestamp(), managed_execution = true, status = 'failed', finished_at = clock_timestamp(),
           failure = 'codex_profile_unsupported', stdout = ''::bytea, stderr = ''::bytea,
           stdout_truncated = false, stderr_truncated = false
         WHERE id = $1`, [candidate.id]);
    }
    return;
  }

  // Recheck with a fresh snapshot after locking the project. The partial unique
  // index also prevents concurrent CODE/REVIEW reservations by any writer.
  const { rows } = await client.query(
    `UPDATE public.jobs j SET execution_id = COALESCE(j.execution_id, gen_random_uuid()),
       reserved_at = COALESCE(j.reserved_at, clock_timestamp()), last_delivered_at = clock_timestamp(), managed_execution = true
     WHERE j.id = $1 ${restartSchema ? developmentAgainstHelper : ''} AND NOT EXISTS (
       SELECT 1 FROM public.jobs active WHERE active.project_id = j.project_id AND active.id <> j.id
         AND active.job_type IN ('CODE', 'REVIEW') AND active.execution_id IS NOT NULL
         AND active.status IN ('queued', 'running')
     )
     RETURNING j.id, j.execution_id, j.job_type, j.executor, j.working_directory, j.prompt, j.model,
       j.reasoning_effort, j.context_snapshot, j.definition_snapshot, j.resume_session_id, to_jsonb(j) ->> 'codex_profile' AS codex_profile`, [candidate.id]);
  if (!rows[0]) return;
  const { revision_id, workspace_directory, repository_path, base_commit } = proof;
  const isolated_test = acceptIsolatedTests && candidate.codex_profile === 'isolated-tests' && await hasIsolatedLifecycle(client)
    ? await testOrder(client, candidate.id) : undefined;
  return { ...rows[0], isolated_test, code_worktree: { revision_id, workspace_directory, repository_path, base_commit } };
}

function timestamp(value: unknown): string {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) ||
      !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) {
    throw new ProjectError(400, 'Invalid job timestamp.');
  }
  return value;
}

function output(value: unknown, limit = outputLimit): Buffer {
  if (typeof value !== 'string' || value.length > Math.ceil(limit / 3) * 4) {
    throw new ProjectError(400, 'Invalid job output.');
  }
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length > limit || bytes.toString('base64') !== value) {
    throw new ProjectError(400, 'Invalid job output.');
  }
  return bytes;
}

type Execution = { job: string; execution: string };
type Finished = Execution & {
  event: 'finished'; cancelled: boolean; launch: string | null; finished: string; exitCode: number | null; failure: string | null;
  session: string | null; result: string | null; codexFinished: string | null;
  stdoutTruncated: boolean; stderrTruncated: boolean;
} & ({ finalSequence: number } | { stdout: Buffer; stderr: Buffer });

export type Report =
  | (Execution & { event: 'launch'; launch: string })
  | (Execution & { event: 'started'; started: string; live: boolean })
  | (Execution & { event: 'output'; sequence: number; stream: 'stdout' | 'stderr'; content: Buffer })
  | Finished;

function sequence(value: unknown, minimum: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < minimum || value > maxSequence) {
    throw new ProjectError(400, 'Invalid output sequence.');
  }
  return value;
}

function launchId(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Z2-7]{26,64}$/.test(value)) {
    throw new ProjectError(400, 'Invalid launch ID.');
  }
  return value;
}

export function parseReport(input: unknown): Report {
  const common = ['agent_id', 'job_id', 'execution_id', 'event'];
  const { job_id, execution_id, event } = object(input, [
    ...common, 'launch_id', 'cancelled', 'started_at', 'live_output', 'sequence_number', 'stream', 'content', 'final_sequence',
    'finished_at', 'codex_finished_at', 'exit_code', 'failure', 'stdout', 'stderr', 'stdout_truncated', 'stderr_truncated', 'session_id', 'result',
  ]);
  const job = id(job_id, 'job');
  const execution = id(execution_id, 'execution');
  if (event === 'launch') {
    const { launch_id } = object(input, [...common, 'launch_id']);
    return { job, execution, event, launch: launchId(launch_id) };
  }
  if (event === 'started') {
    const { started_at, live_output } = object(input, [...common, 'started_at', 'live_output']);
    if (live_output !== undefined && live_output !== true) throw new ProjectError(400, 'Invalid output mode.');
    return { job, execution, event, started: timestamp(started_at), live: live_output === true };
  }
  if (event === 'output') {
    const { sequence_number, stream, content } = object(input, [...common, 'sequence_number', 'stream', 'content']);
    const bytes = output(content, blockLimit);
    if ((stream !== 'stdout' && stream !== 'stderr') || !bytes.length) {
      throw new ProjectError(400, 'Invalid output block.');
    }
    return { job, execution, event, sequence: sequence(sequence_number, 1), stream, content: bytes };
  }
  const fields = object(input, [
    ...common, 'finished_at', 'exit_code', 'failure', 'stdout_truncated', 'stderr_truncated', 'cancelled', 'launch_id',
    ...((input as Record<string, unknown>).final_sequence === undefined ? ['stdout', 'stderr'] : ['final_sequence', 'session_id', 'result', 'codex_finished_at']),
  ]);
  const { finished_at, codex_finished_at, exit_code, failure, stdout_truncated, stderr_truncated, final_sequence, session_id, result, cancelled, launch_id } = fields;
  const processExit = typeof exit_code === 'number' && Number.isInteger(exit_code) && exit_code >= 0 && exit_code <= 255;
  const launchFailure = exit_code === null && [
    'workspace_unavailable', 'sandbox_start_failed', 'codex_profile_unsupported',
    'codex_profile_external_tools', 'codex_profile_conflict',
  ].some(reason => reason === failure);
  const interrupted = final_sequence !== undefined && exit_code === null && failure === 'execution_interrupted';
  const protocolFailure = final_sequence !== undefined && exit_code === 0 && failure === 'codex_protocol_error';
  const sessionFailure = final_sequence !== undefined && processExit && failure === 'codex_session_unavailable';
  const cancelledBeforeStart = cancelled === true && exit_code === null && failure === null && final_sequence === 0;
  if (event !== 'finished' || !(cancelledBeforeStart || launchFailure || interrupted || protocolFailure || sessionFailure || (processExit && failure === null)) ||
      (cancelled !== undefined && (cancelled !== true || failure !== null || final_sequence === undefined ||
        (exit_code === null && !cancelledBeforeStart) ||
        (cancelledBeforeStart && (session_id !== undefined || stdout_truncated || stderr_truncated)))) ||
      (launch_id !== undefined && cancelled !== true) ||
      ((launchFailure || interrupted) && session_id !== undefined) ||
      (result !== undefined && (exit_code !== 0 || failure !== null || session_id === undefined)) ||
      typeof stdout_truncated !== 'boolean' || typeof stderr_truncated !== 'boolean') {
    throw new ProjectError(400, 'Invalid job result.');
  }
  const finished = timestamp(finished_at);
  const codexFinished = codex_finished_at === undefined ? null : timestamp(codex_finished_at);
  if (codexFinished && (!processExit || codexFinished > finished)) throw new ProjectError(400, 'Invalid Codex completion time.');
  return { job, execution, event, cancelled: cancelled === true, launch: launch_id === undefined ? null : launchId(launch_id),
    finished, codexFinished, exitCode: exit_code as number | null,
    failure: failure as string | null, session: session_id === undefined ? null : id(session_id, 'session'),
    result: result === undefined ? null : jobText(result, codexResultLimit, 'Codex result'),
    stdoutTruncated: stdout_truncated, stderrTruncated: stderr_truncated,
    ...(final_sequence === undefined ? { stdout: output(fields.stdout), stderr: output(fields.stderr) }
      : { finalSequence: sequence(final_sequence, 0) }),
  };
}

const conflict = () => new ProjectError(409, 'Job status or output conflicts with the confirmed execution.');

export async function applyReport(client: Client, agent: string, report: Report): Promise<void> {
  // Serialize final result adoption against acceptance for the same project.
  // Reports without a usable Codex result do not qualify for stdout cleanup.
  const owner = report.event === 'finished' && report.result?.trim() && await hasAcceptanceSchema(client)
    ? (await client.query<{ id: string }>(
      `SELECT p.id FROM public.projects p JOIN public.jobs j ON j.project_id = p.id
       WHERE j.id = $1 AND j.execution_id = $2 AND j.assigned_agent_id = $3 AND j.job_type = 'HELPER' FOR UPDATE OF p`,
      [report.job, report.execution, agent])).rows[0]
    : undefined;
  const { rows: [job] } = await client.query(
    `SELECT executor, status, started_at, finished_at, exit_code, failure, stdout, stderr, stdout_truncated, stderr_truncated,
       session_id, resume_session_id, result, managed_execution, launch_id, cancel_requested_at,
       live_output, output_sequence, stdout_size, stderr_size, checkpoint_revision_id,
       to_jsonb(jobs) ->> 'stdout_purged_at' AS stdout_purged_at,
       to_jsonb(jobs) ->> 'codex_profile' AS codex_profile,
       started_at <= $4::timestamptz AS finish_after_start,
       COALESCE((to_jsonb(jobs) ->> 'reported_finished_at')::timestamptz, finished_at) = $4::timestamptz AS finish_matches,
       COALESCE((to_jsonb(jobs) ->> 'codex_finished_at')::timestamptz = $5::timestamptz, true)
         AND started_at <= $5::timestamptz AS codex_time_valid,
       (to_jsonb(jobs) ->> 'codex_finished_at')::timestamptz = $5::timestamptz AS codex_time_matches
     FROM public.jobs WHERE id = $1 AND execution_id = $2 AND assigned_agent_id = $3
       AND (job_type IN ('HELPER', 'CODE') OR (job_type = 'REVIEW' AND git_operation_id IS NOT NULL)) FOR UPDATE`, [report.job, report.execution, agent, report.event === 'finished' ? report.finished : null,
      report.event === 'finished' ? report.codexFinished : null]);
  if (!job) throw new ProjectError(404, 'Assigned execution not found.');
  if (report.event === 'launch') {
    if (!job.managed_execution || job.status !== 'queued' || (job.launch_id && job.launch_id !== report.launch)) throw conflict();
    if (job.cancel_requested_at) throw new ProjectError(410, 'Execution was cancelled before launch authorization.');
    if (!job.launch_id) {
      if (await hasRevisionRestartSchema(client)) {
        const { rows: [revision] } = await client.query<{ discarded: boolean }>(
          `SELECT ${discardedRevisionSql('$1')} AS discarded`, [job.checkpoint_revision_id]);
        if (revision.discarded) throw new ProjectError(409, 'Jobs cannot be started for a discarded revision.');
      }
      await client.query('UPDATE public.jobs SET launch_id = $2 WHERE id = $1', [report.job, report.launch]);
    }
    return;
  }
  if (report.event === 'started') {
    if (job.executor === 'codex' && !report.live) throw conflict();
    if (job.started_at?.toISOString() === report.started && job.live_output === report.live) return;
    if (job.status !== 'queued' || (job.managed_execution && !job.launch_id)) throw conflict();
    await client.query("UPDATE public.jobs SET status = 'running', started_at = $2, live_output = $3 WHERE id = $1",
      [report.job, report.started, report.live]);
    return;
  }
  if (report.event === 'output') {
    if (report.sequence <= job.output_sequence) {
      const { rows: [previous] } = await client.query(
        'SELECT stream, content FROM public.job_outputs WHERE job_id = $1 AND sequence_number = $2',
        [report.job, report.sequence]);
      if (previous?.stream === report.stream && previous.content.equals(report.content)) return;
      if (!previous && job.stdout_purged_at && report.stream === 'stdout') return;
      throw conflict();
    }
    if (!job.live_output || job.status !== 'running' || report.sequence !== job.output_sequence + 1 ||
        job[report.stream + '_size'] + report.content.length > outputLimit) throw conflict();
    await client.query('INSERT INTO public.job_outputs (job_id, sequence_number, stream, content) VALUES ($1, $2, $3, $4)',
      [report.job, report.sequence, report.stream, report.content]);
    await client.query(
      `UPDATE public.jobs SET output_sequence = $2, stdout_size = stdout_size + $3, stderr_size = stderr_size + $4 WHERE id = $1`,
      [report.job, report.sequence, report.stream === 'stdout' ? report.content.length : 0,
        report.stream === 'stderr' ? report.content.length : 0]);
    return;
  }

  const live = 'finalSequence' in report;
  const interrupted = report.failure === 'execution_interrupted';
  if (interrupted && (!job.managed_execution || job.launch_id === null)) throw conflict();
  if (report.cancelled && (!job.managed_execution || !job.cancel_requested_at ||
      (job.launch_id !== null && job.launch_id !== report.launch) ||
      (report.exitCode !== null && job.launch_id === null))) throw conflict();
  if (job.executor === 'codex'
    ? !live || (!report.cancelled && report.exitCode === 0 && report.failure === null && report.result === null)
    : report.session !== null || report.result !== null || report.failure === 'codex_protocol_error') throw conflict();
  const sessionUnavailable = report.failure === 'codex_session_unavailable';
  if (sessionUnavailable && (!job.resume_session_id || report.session === job.resume_session_id)) throw conflict();
  if (job.resume_session_id && !report.cancelled && report.exitCode !== null &&
      !sessionUnavailable && report.session !== job.resume_session_id) throw conflict();
  if (live ? report.finalSequence !== job.output_sequence : job.live_output) throw conflict();
  if (report.codexFinished && (job.executor !== 'codex' || job.codex_profile !== 'isolated-tests' ||
      !job.codex_time_valid)) throw conflict();
  if (job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled') {
    if ((job.status === 'cancelled') === report.cancelled && job.live_output === live && job.finish_matches &&
        (!report.codexFinished || job.codex_time_matches) && job.exit_code === report.exitCode &&
        job.session_id === report.session && job.result === report.result &&
        job.failure === report.failure && (live || (job.stdout.equals(report.stdout) && job.stderr.equals(report.stderr))) &&
        job.stdout_truncated === report.stdoutTruncated && job.stderr_truncated === report.stderrTruncated) return;
    throw conflict();
  }
  if (report.exitCode === null && !interrupted ? job.status !== 'queued'
    : job.status !== 'running' || job.live_output !== live || !job.finish_after_start) throw conflict();
  const test = job.codex_profile === 'isolated-tests' && await hasIsolatedTests(client)
    ? (await client.query<{ status: string; finished: boolean }>(
      'SELECT status, finished_at IS NOT NULL AS finished FROM public.isolated_test_jobs WHERE job_id = $1', [report.job])).rows[0]
    : undefined;
  if (test?.status === 'running' || (report.codexFinished && (!test || test.status === 'queued'))) throw conflict();
  const lifecycle = test && await hasIsolatedLifecycle(client);
  if (report.codexFinished && !lifecycle) throw conflict();
  const codexFinished = report.codexFinished ?? (lifecycle && test.finished && report.exitCode !== null ? report.finished : null);
  const completedAt = lifecycle
    ? 'GREATEST($3::timestamptz, (SELECT finished_at FROM public.isolated_test_jobs WHERE job_id = $1))'
    : '$3';
  await client.query(
    `UPDATE public.jobs SET status = $2, finished_at = ${completedAt}, exit_code = $4, failure = $5,
       stdout = CASE WHEN $10 THEN COALESCE((SELECT string_agg(content, ''::bytea ORDER BY sequence_number)
         FROM public.job_outputs WHERE job_id = $1 AND stream = 'stdout'), ''::bytea) ELSE $6 END,
       stderr = CASE WHEN $10 THEN COALESCE((SELECT string_agg(content, ''::bytea ORDER BY sequence_number)
         FROM public.job_outputs WHERE job_id = $1 AND stream = 'stderr'), ''::bytea) ELSE $7 END,
       stdout_truncated = $8, stderr_truncated = $9, live_output = $10, session_id = $11, result = $12
       ${lifecycle ? ', codex_finished_at = COALESCE(codex_finished_at, $13::timestamptz), reported_finished_at = $3' : ''} WHERE id = $1`,
    [report.job, report.cancelled ? 'cancelled' : report.exitCode === 0 && report.failure === null ? 'completed' : 'failed', report.finished, report.exitCode,
      report.failure, live ? null : report.stdout, live ? null : report.stderr,
      report.stdoutTruncated, report.stderrTruncated, live, report.session, report.result,
      ...(lifecycle ? [codexFinished] : [])]);
  if (owner) await purgeLateStdout(client, report.job, job.checkpoint_revision_id, owner.id);
}
