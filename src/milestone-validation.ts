import type { Client } from 'pg';
import type { Plan, Run } from './development-runs.js';
import type { Observation, ValidationNarrative } from './milestone-agent.js';

type Verdict = Observation['status'];
type Attempt = { job_id: string; candidate: string; observations: Observation[] };

// VALIDATE owns the verdict. Check only that PostgreSQL can store the
// nonblank text, without transforming the agent's original evidence.
export function isEvidenceText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.isWellFormed() && !value.includes('\0');
}

export function currentAttempt(run: Pick<Run, 'candidate' | 'stage'>, latest?: Attempt) {
  return latest && run.candidate === latest.candidate && ['decision', 'integrating', 'accepted'].includes(run.stage)
    ? latest : undefined;
}

// Match immutable observations by frozen ID. A missing or ambiguous match
// cannot supply a verdict. Older plans can have several IDs per checkpoint.
export function results(plan: Plan, observations: Observation[] = []) {
  const byId = new Map<string, Observation | undefined>();
  for (const item of observations) {
    byId.set(item.id, byId.has(item.id) || !isEvidenceText(item.evidence) ? undefined : item);
  }
  return plan.checkpoints.map(({ id, number, title, revision, goal, practical_test, criteria }) => {
    const items = criteria.map(c => {
      const row = byId.get(c.id);
      return { ...c, status: row?.status ?? 'OPEN', evidence: row?.evidence ?? '' };
    });
    const status: Verdict = items.some(item => item.status === 'FAIL') ? 'FAIL'
      : items.some(item => item.status === 'BLOCKED') ? 'BLOCKED'
      : items.length && items.every(item => item.status === 'PASS') ? 'PASS' : 'OPEN';
    const evidence = items.length === 1 ? items[0].evidence
      : items.map(item => item.id + ' · ' + item.status + ' · ' + (item.evidence || 'No evidence submitted.')).join('\n');
    return { id, number, title, revision, goal, practical_test, requirement: goal, test_instruction: practical_test,
      criteria: items, status, evidence };
  });
}

export function validationSummary(checkpoints: { status: Verdict }[], historical = false) {
  const counts = { PASS: 0, FAIL: 0, BLOCKED: 0, OPEN: 0 };
  for (const cp of checkpoints) counts[cp.status]++;
  return { counts, total: checkpoints.length, ...(historical && { historical: true }) };
}

export type ValidationReport = Omit<ValidationNarrative, 'summary'> & {
  job_id: string; candidate: string; checkpoints: ReturnType<typeof results>; legacy: boolean; summary: string | null;
};

// Only a committed attempt admits a job result as a report. Its immutable
// observations own all verdicts. The original result already stores the
// narrative, so no additional copy or conversion of historical data is needed.
export function validationReport(plan: Plan, attempt: Attempt, raw: string): ValidationReport {
  const {job_id, candidate, observations} = attempt;
  const checkpoints = results(plan, observations);
  if (plan.validation_report_version !== 1)
    return {job_id, candidate, checkpoints, legacy: true, summary: null, findings: [], suggestions: []};
  const {summary, findings, suggestions}: ValidationNarrative = JSON.parse(raw);
  return {job_id, candidate, checkpoints, legacy: false, summary, findings, suggestions};
}

export type ValidationJob = { id: string; job_type: string; validation_summary?: ReturnType<typeof validationSummary>;
  validation_report?: ValidationReport | null };

export function summarizeJobs(jobs: readonly ValidationJob[], reports: Map<string, ReturnType<typeof results>>,
  current: string | undefined, plan: Plan) {
  for (const job of jobs) {
    if (job.job_type !== 'VALIDATE') continue;
    const report = reports.get(job.id);
    job.validation_summary = validationSummary(report ?? results(plan), !!report && job.id !== current);
  }
}

// Fetch the latest attempt before comparing candidates. Filtering by candidate
// first would resurrect an older result if a correction restored an old tree.
const latestAttempt = `LEFT JOIN LATERAL (
  SELECT a.job_id, a.candidate, a.observations FROM public.milestone_attempts a
  WHERE a.run_id=r.id ORDER BY a.created_at DESC, a.job_id DESC LIMIT 1
) latest ON true`;

// Single-job reads and the explicit backlog action share the exact same
// project/run/job join. Keep list queries limited to checkpoint totals.
async function jobValidation(client: Client, project: string, job: string, run?: string) {
  const { rows: [row] } = await client.query(`SELECT r.plan, r.milestone_id, r.stage, r.candidate, j.result,
      to_jsonb(a) AS attempt, to_jsonb(latest) AS latest
    FROM public.jobs j JOIN public.milestone_runs r ON r.id=j.milestone_run_id AND r.project_id=j.project_id
    LEFT JOIN public.milestone_attempts a ON a.job_id=j.id AND a.run_id=r.id
    ${latestAttempt}
    WHERE j.project_id=$1 AND j.id=$2 AND j.job_type='VALIDATE' AND ($3::uuid IS NULL OR r.id=$3)`,
    [project, job, run ?? null]);
  if (!row) return;
  const report = row.attempt ? validationReport(row.plan, row.attempt, row.result) : null;
  const historical = !!report && report.job_id !== currentAttempt(row, row.latest)?.job_id;
  return {milestone_id: row.milestone_id as string, report,
    summary: validationSummary(report?.checkpoints ?? results(row.plan), historical)};
}

export async function readValidationReport(client: Client, project: string, run: string, job: string) {
  const data = await jobValidation(client, project, job, run);
  if (data?.report) return {...data.report, milestone_id: data.milestone_id};
}

export async function attachValidationReport(client: Client, project: string, job: ValidationJob) {
  if (job.job_type !== 'VALIDATE' ||
      !(await client.query('SELECT 1 FROM public.schema_migrations WHERE version=74')).rowCount) return;
  const data = await jobValidation(client, project, job.id);
  if (data) {
    job.validation_summary = data.summary;
    job.validation_report = data.report;
  }
}

export async function roadmapVerdicts(client: Client, project: string, versions: string[]) {
  const statuses = new Map<string, Verdict>();
  if (!versions.length || !(await client.query('SELECT 1 FROM public.schema_migrations WHERE version=74')).rowCount) return statuses;
  const { rows } = await client.query(`SELECT r.plan, r.candidate, r.stage, to_jsonb(latest) AS attempt
    FROM public.milestone_runs r ${latestAttempt}
    WHERE r.project_id=$1 AND r.version_id=ANY($2::uuid[]) AND r.stage IN ('decision','integrating','accepted')`,
    [project, versions]);
  for (const run of rows) {
    const attempt = currentAttempt(run, run.attempt);
    if (attempt) for (const cp of results(run.plan, attempt.observations)) statuses.set(cp.revision, cp.status);
  }
  return statuses;
}

// Bind each row to its own immutable attempt, including revision-bound history.
export async function attachValidationSummaries(client: Client, jobs: readonly ValidationJob[]) {
  const selected = jobs.filter(j => j.job_type === 'VALIDATE');
  if (!selected.length || !(await client.query('SELECT 1 FROM public.schema_migrations WHERE version=74')).rowCount) return;
  const { rows } = await client.query(`WITH batch AS (
      SELECT j.milestone_run_id, array_agg(j.id) AS ids, jsonb_agg(a) FILTER (WHERE a.job_id IS NOT NULL) AS reports
      FROM public.jobs j LEFT JOIN public.milestone_attempts a ON a.job_id=j.id AND a.run_id=j.milestone_run_id
      WHERE j.id=ANY($1::uuid[]) GROUP BY j.milestone_run_id
    )
    SELECT r.plan, r.candidate, r.stage, to_jsonb(latest) AS attempt, batch.ids, batch.reports
    FROM batch JOIN public.milestone_runs r ON r.id=batch.milestone_run_id ${latestAttempt}`, [selected.map(j => j.id)]);
  const byId = new Map(selected.map(j => [j.id, j]));
  for (const run of rows) {
    const reports = new Map<string, ReturnType<typeof results>>();
    for (const attempt of run.reports ?? []) reports.set(attempt.job_id, results(run.plan, attempt.observations));
    summarizeJobs(run.ids.map((id: string) => byId.get(id)!), reports, currentAttempt(run, run.attempt)?.job_id, run.plan);
  }
}
