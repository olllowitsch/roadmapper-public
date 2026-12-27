import { isDeepStrictEqual } from 'node:util';
import type { Client } from 'pg';
import { z } from 'zod';
import { ProjectError } from './projects.js';

const count = z.int().nonnegative();
const instant = z.iso.datetime({ precision: 3 });
const uuid = z.guid();
const observation = z.strictObject({
  session: uuid, sequence: z.int().positive(), at: instant,
  last: count.nullable(), window: z.int().positive().nullable(), peak: count.nullable(), total: count.nullable(),
  compactions: count, times: z.array(instant).max(128).nullable(),
});
const reportSchema = z.strictObject({
  event: z.literal('context'), job_id: uuid, agent_id: uuid, execution_id: uuid, reading: observation,
});

export async function saveContext(client: Client, agent: string, fields: unknown) {
  const parsed = reportSchema.safeParse(fields);
  if (!parsed.success) throw new ProjectError(400, 'Invalid context report.');
  const { job_id, execution_id, reading } = parsed.data;
  if (reading.compactions > reading.sequence || (reading.last !== null && (reading.peak === null || reading.peak < reading.last)) ||
      (reading.times?.length ?? 0) !== Math.min(reading.compactions, 128)) {
    throw new ProjectError(400, 'Inconsistent context observation.');
  }
  const { rows: [job] } = await client.query(`SELECT session_context, status, resume_session_id
    FROM public.jobs WHERE id=$1 AND assigned_agent_id=$2 AND execution_id=$3 AND executor<>'shell'
    AND job_type IN ('CODE','REVIEW') AND live_output
    AND NOT COALESCE((to_jsonb(jobs)->>'imported_history')::boolean,false) FOR UPDATE`, [job_id, agent, execution_id]);
  if (!job) throw new ProjectError(404, 'Assigned execution not found.');
  const prior = job.session_context;
  if (isDeepStrictEqual(prior, reading)) return;
  if (job.status !== 'running' || (job.resume_session_id && job.resume_session_id !== reading.session) ||
      (prior && (prior.session !== reading.session || prior.sequence >= reading.sequence ||
        prior.compactions > reading.compactions || (prior.peak !== null && (reading.peak ?? -1) < prior.peak)))) {
    throw new ProjectError(409, 'Context report conflicts with the assigned execution.');
  }
  if (!prior && !job.resume_session_id && (await client.query(
    `SELECT 1 FROM public.jobs j WHERE assigned_agent_id=$1 AND session_id=$2 AND id<>$3
      AND NOT COALESCE((to_jsonb(j)->>'imported_history')::boolean,false) LIMIT 1`,
    [agent, reading.session, job_id])).rowCount) throw new ProjectError(409, 'Session already belongs to another job.');
  await client.query('UPDATE public.jobs SET session_context=$2 WHERE id=$1', [job_id, reading]);
}

type Reading = z.infer<typeof observation>;
type Detail = { id: string; job_type: string; assigned_agent_id: string; status: string;
  session_id: string | null; context_reading: Reading | null; supports_context: boolean;
  token_usage?: {session_known: number | string | null} | null };

export async function sessionContext(client: Client, project: string, job: Detail) {
  if (!['CODE', 'REVIEW'].includes(job.job_type)) return null;
  const reading = job.context_reading;
  const session = job.session_id ?? (job.status === 'running' ? reading?.session : null);
  const current = reading?.session === session ? reading : null;
  if (!session) return null;
  // Only confirmed earlier jobs contribute to this historical view. In particular
  // a requested resume is not a measurement or confirmation of a session.
  const { rows: [prior] } = await client.query<{ jobs: number; peak: number | null; compactions: number | null }>(`SELECT count(*)::int AS jobs,
    ${job.supports_context ? `max((session_context->>'peak')::bigint)::float8 AS peak,
    sum((session_context->>'compactions')::bigint)::float8 AS compactions` : 'NULL AS peak, NULL AS compactions'}
    FROM public.jobs j WHERE project_id=$1 AND assigned_agent_id=$2 AND job_type=$3 AND session_id=$4
    AND (j.executor,coalesce(to_jsonb(j)->'ai_profile'->>'provider','')) =
        (SELECT executor,coalesce(to_jsonb(s)->'ai_profile'->>'provider','') FROM public.jobs s WHERE id=$5)
    AND (created_at,id)<(SELECT created_at,id FROM public.jobs WHERE id=$5)`, [project, job.assigned_agent_id, job.job_type, session, job.id]);
  return { session, observed_at: current?.at ?? null, last: current?.last ?? null,
    window: current?.window ?? null, peak: current?.peak == null ? prior.peak : Math.max(current.peak, prior.peak ?? 0),
    cumulative: current?.total ?? job.token_usage?.session_known ?? null, jobs: prior.jobs + 1,
    observed_compactions: prior.compactions == null && !current ? null : (prior.compactions ?? 0) + (current?.compactions ?? 0),
    job_compaction_times: current?.times ?? [], job_compactions: current?.compactions ?? null };
}

export type SessionContext = Awaited<ReturnType<typeof sessionContext>>;
