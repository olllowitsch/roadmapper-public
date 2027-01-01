import type { Client } from 'pg';
import { ProjectError, validateId } from './projects.js';

export async function hasIsolatedTests(client: Client): Promise<boolean> {
  const { rows } = await client.query(
    'SELECT 1 FROM public.schema_migrations WHERE version = 23 AND name = $1', ['023_isolated_tests.sql']);
  return rows.length !== 0;
}

export async function hasIsolatedLifecycle(client: Client): Promise<boolean> {
  const { rows } = await client.query(
    'SELECT 1 FROM public.schema_migrations WHERE version = 24 AND name = $1', ['024_isolated_test_lifecycle.sql']);
  return rows.length !== 0;
}

export async function snapshotTestPlan(client: Client, job: string) {
  await client.query(
    `INSERT INTO public.isolated_test_jobs (job_id, workspace_id, revision_id, milestone_run_id, plan_version, plan)
     SELECT j.id, j.workspace_id, j.checkpoint_revision_id, CASE WHEN j.checkpoint_revision_id IS NULL THEN j.milestone_run_id END, p.version, p.specification
     FROM public.jobs j JOIN public.workspaces w ON w.id = j.workspace_id
     JOIN LATERAL (
       SELECT * FROM public.isolated_test_plans WHERE workspace_id = w.id ORDER BY version DESC LIMIT 1
     ) p ON p.enabled AND p.agent_id = j.assigned_agent_id AND p.workspace_directory = w.working_directory
       AND p.repository_path = w.repository_path AND p.main_branch = w.main_branch
     WHERE j.id = $1 AND j.codex_profile = 'isolated-tests'`, [job]);
}

export async function testOrder(client: Client, job: string) {
  const { rows: [order] } = await client.query(
    `SELECT workspace_id, revision_id, milestone_run_id, plan_version, plan
     FROM public.isolated_test_jobs WHERE job_id = $1 AND status = 'queued'`, [job]);
  if (!order) return;
  const {revision_id,milestone_run_id,...fields}=order;
  return {...fields,...(milestone_run_id ? {milestone_run_id} : {revision_id})};
}

export async function testDetails(client: Client, job: string) {
  const { rows: [details] } = await client.query(
    `SELECT status, plan_version, plan->>'runner_digest' AS runner_digest, plan->'browser' AS browser,
       export_digest, cache_digest, started_at, started_at AS authorized_at, finished_at, result
     FROM public.isolated_test_jobs WHERE job_id = $1`, [job]);
  return details;
}

const digest = /^[0-9a-f]{64}$/;
const outcome: Record<string, string> = {
  passed: 'passed', test_failed: 'failed', dependency_install_failed: 'failed', browser_unavailable: 'blocked', isolation_unavailable: 'blocked',
  invalid_plan: 'blocked', invalid_export: 'blocked', invalid_cache: 'blocked',
  runner_unavailable: 'blocked', authorization_denied: 'blocked', codex_unsuccessful: 'blocked',
  cancelled: 'cancelled', timeout: 'timed_out', execution_interrupted: 'interrupted',
};

export async function applyTestReport(client: Client, agent: string, fields: Record<string, unknown>) {
  const { job_id: job, execution_id: execution, event, plan_version: version,
    export_digest: exported, cache_digest: cache, codex_finished_at: codexFinished, reason } = fields;
  const ready = event === 'test_ready';
  const base = ['agent_id', 'job_id', 'execution_id', 'event', 'plan_version'];
  if (typeof job !== 'string' || typeof execution !== 'string' || !Number.isInteger(version) ||
      Object.keys(fields).some(key => !base.includes(key) && !(ready
        ? key === 'export_digest' || key === 'cache_digest' || key === 'codex_finished_at' : key === 'reason')) ||
      (ready ? typeof exported !== 'string' || !digest.test(exported) || typeof cache !== 'string' || !digest.test(cache)
        : typeof reason !== 'string' || !Object.hasOwn(outcome, reason))) {
    throw new ProjectError(400, 'Invalid isolated test report.');
  }
  if (codexFinished !== undefined && (typeof codexFinished !== 'string' ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(codexFinished) ||
      !Number.isFinite(Date.parse(codexFinished)) || new Date(codexFinished).toISOString() !== codexFinished)) {
    throw new ProjectError(400, 'Invalid Codex completion time.');
  }
  validateId(job, 'job');
  validateId(execution, 'execution');
  // Take the same lock as configuration writers before acquiring row locks.
  // Read the latest plan in a separate READ COMMITTED statement after waiting.
  const lifecycle = ready && await hasIsolatedLifecycle(client);
  if (lifecycle) await client.query('SELECT public.lock_isolated_test_configuration()');
  const { rows: [parent] } = await client.query(
    `SELECT j.status, j.cancel_requested_at,
       (j.started_at <= $4::timestamptz AND COALESCE(
         (to_jsonb(j) ->> 'codex_finished_at')::timestamptz = $4::timestamptz, true)) AS codex_time_matches, NOT p.archived AND NOT p.readonly AS writable
     FROM public.jobs j JOIN public.projects p ON p.id = j.project_id
     WHERE j.id = $1 AND j.assigned_agent_id = $2 AND j.execution_id = $3 AND j.launch_id IS NOT NULL
       AND NOT COALESCE((to_jsonb(j)->>'imported_history')::boolean,false) FOR UPDATE OF j`,
    [job, agent, execution, codexFinished ?? null]);
  if (!parent || !await hasIsolatedTests(client)) throw new ProjectError(404, 'Assigned test execution not found.');
  const { rows: [test] } = await client.query(
    'SELECT * FROM public.isolated_test_jobs WHERE job_id = $1 AND plan_version = $2 FOR UPDATE', [job, version]);
  if (!test) throw new ProjectError(404, 'Assigned test execution not found.');
  if (ready) {
    if (parent.status !== 'running' || parent.cancel_requested_at) throw new ProjectError(410, 'Test launch cancelled.');
    if (codexFinished && !parent.codex_time_matches) {
      throw new ProjectError(409, 'Conflicting Codex completion time.');
    }
    if (test.status === 'running' && test.export_digest === exported && test.cache_digest === cache) return;
    if (test.status !== 'queued') throw new ProjectError(409, 'Conflicting isolated test report.');
    if (!lifecycle) throw new ProjectError(409, 'Isolated test lifecycle migration required.');
    if (!parent.writable) throw new ProjectError(409, 'Project is not writable.');
    const { rows: [approved] } = await client.query(
      `SELECT p.specification->>'cache_digest' AS cache_digest
       FROM public.isolated_test_plans p JOIN public.workspaces w ON w.id = p.workspace_id
       WHERE p.workspace_id = $1 AND p.version = $2 AND p.enabled AND p.agent_id = $3
         AND p.specification = $4::jsonb AND w.agent_id = p.agent_id AND w.working_directory = p.workspace_directory
         AND w.repository_path = p.repository_path AND w.main_branch = p.main_branch AND w.primary_workspace
         AND NOT EXISTS (SELECT 1 FROM public.isolated_test_plans newer
           WHERE newer.workspace_id = p.workspace_id AND newer.version > p.version)`, [test.workspace_id, version, agent, JSON.stringify(test.plan)]);
    if (!approved || approved.cache_digest !== cache) throw new ProjectError(409, 'Test authorization changed.');
    await client.query(
      `UPDATE public.isolated_test_jobs SET status = 'running', export_digest = $2, cache_digest = $3,
       started_at = clock_timestamp() WHERE job_id = $1`, [job, exported, cache]);
    if (codexFinished) {
      await client.query('UPDATE public.jobs SET codex_finished_at = $2 WHERE id = $1', [job, codexFinished]);
    }
    return;
  }
  const status = outcome[reason as string];
  if (test.status === status && test.result?.reason === reason) return;
  if (!['queued', 'running'].includes(test.status) ||
      (['passed', 'failed', 'timed_out'].includes(status) && test.status !== 'running')) {
    throw new ProjectError(409, 'Conflicting isolated test report.');
  }
  await client.query(
    `UPDATE public.isolated_test_jobs SET status = $2, finished_at = clock_timestamp(),
     result = jsonb_build_object('reason', $3::text) WHERE job_id = $1`, [job, status, reason]);
}
