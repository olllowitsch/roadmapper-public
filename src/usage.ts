import type { Client } from 'pg';
import { z } from 'zod';
import { withDatabase } from './database.js';
import { ProjectError, requireWritableProject, validateId, withLockedProject } from './projects.js';
import { validateReview } from './review.js';
import { usageIdentity } from './usage-identity.js';

// Project-scoped durable successor receipts also identify automatic jobs awaiting delivery.
export const automaticJobIdsSql = `
  SELECT auto_review->>'job_id' AS job FROM public.jobs WHERE project_id=$1 AND auto_review ? 'job_id'
  UNION ALL
  SELECT to_jsonb(source)->'retry_decision'->>'child' FROM public.jobs source WHERE project_id=$1 AND job_type='REVIEW'
  UNION ALL
  SELECT id::text FROM public.jobs WHERE project_id=$1 AND definition_snapshot ? 'milestone_review_order'
  UNION ALL
  SELECT auto_code->>'job_id' FROM public.git_operations WHERE project_id=$1 AND auto_code ? 'job_id'`;

export const resumeGapSql = (usage: string) => `(j.executor<>'shell' AND j.resume_session_id IS NOT NULL AND
  j.started_at IS NOT NULL AND j.finished_at IS NOT NULL AND
  (${usage} IS NULL OR j.session_id IS NULL))`;

export type Counters = Record<string, number>;
const counters = z.record(z.string().regex(/^[a-z][a-z0-9_]{0,47}_tokens$/), z.int().nonnegative());
const eventsSchema = z.array(z.strictObject({
  sequence: z.int().positive(),
  end_sequence: z.int().positive().optional(),
  type: z.enum(['turn.completed', 'turn.failed', 'limit.line', 'limit.fields', 'limit.sequence', 'limit.history']),
  usage: counters.refine(values => Object.keys(values).length <= 64),
})).min(1).max(2049);
export type UsageReading = Counters | z.infer<typeof eventsSchema>;

export function parseUsage(input: unknown, events?: unknown): UsageReading | null {
  if (events !== undefined) {
    const parsed = eventsSchema.safeParse(events);
    if (input !== undefined || !parsed.success || Buffer.byteLength(JSON.stringify(parsed.data)) > 240 * 1024 + 128) {
      throw new ProjectError(400, 'Invalid Codex usage events.');
    }
    let previous = 0;
    let measured = false;
    for (const [index, event] of parsed.data.entries()) {
      const marker = event.type.startsWith('limit.');
      const fields = Object.keys(event.usage).length;
      if (event.sequence <= previous || (!index && event.sequence !== 1) ||
          (event.end_sequence !== undefined && event.end_sequence <= event.sequence) ||
          (marker ? (fields || event.end_sequence || index !== parsed.data.length - 1) : index >= 2048)) {
        throw new ProjectError(400, 'Invalid Codex usage sequence.');
      }
      previous = event.end_sequence ?? event.sequence;
      measured ||= marker || fields > 0;
    }
    if (!measured) throw new ProjectError(400, 'Empty Codex usage events.');
    return parsed.data;
  }
  if (input === undefined) return null;
  const parsed = counters.safeParse(input);
  if (!parsed.success || Object.keys(parsed.data).length > 64 || !Object.keys(parsed.data).length) {
    throw new ProjectError(400, 'Invalid Codex token counters.');
  }
  return parsed.data;
}

export async function hasUsage(client: Client) {
  return !!(await client.query('SELECT 1 FROM public.schema_migrations WHERE version=34')).rowCount;
}

// JSON numbers lose integer precision beyond 2^53-1. Keep larger sums as decimal text.
function add(a: number | string, b: number | string) {
  return amount(BigInt(a) + BigInt(b));
}

// A full snapshot and the sum of independently observed component maxima
// are overlapping evidence for the same consumption. Only the increase in
// their common lower bound may be booked. Never add nested token types.
function components(sample: Counters): bigint | undefined {
  const { input_tokens: input, output_tokens: output } = sample;
  if (input === undefined) return output === undefined ? undefined : BigInt(output);
  return output === undefined ? BigInt(input) : BigInt(input) + BigInt(output);
}

function full(sample: Counters) {
  const pair = sample.input_tokens !== undefined && sample.output_tokens !== undefined
    ? components(sample) : undefined;
  return maximum(pair, sample.total_tokens === undefined ? undefined : BigInt(sample.total_tokens));
}

function maximum(a?: bigint, b?: bigint) {
  return a === undefined || (b !== undefined && b > a) ? b : a;
}

function amount(value: bigint) {
  return value > Number.MAX_SAFE_INTEGER ? value.toString() : Number(value);
}

// A partial booking may include earlier jobs. Only show the part established
// at this job's boundaries. A zero component alone cannot prove zero usage.
export function jobTokens({ known, complete, delta, unallocated_delta }: Pick<ReturnType<typeof measure>,
  'known' | 'complete' | 'delta' | 'unallocated_delta'>) {
  const allocated = maximum(full(delta), components(delta));
  const total = complete || known === 0 ? known : allocated ? amount(allocated) : null;
  return {
    total, complete,
    input: delta.input_tokens, cached: delta.cached_input_tokens, output: delta.output_tokens,
    reasoning: delta.reasoning_output_tokens ?? delta.reasoning_tokens,
    sessionOnly: Object.keys(unallocated_delta ?? {}).length > 0 || (known !== null && known !== total),
  };
}

export function measure(report: UsageReading, prior: (UsageReading | null)[], charged?: bigint) {
  const high: Counters = {};
  const observed: Counters = {};
  const fresh = prior[0] !== null;
  const core = ['input_tokens', 'output_tokens'] as const;
  // Upper bounds on the unobserved starting vector (x,y) and x+y.
  // Maxima, in contrast, are lower bounds on the current vector.
  const start: Counters = fresh ? { input_tokens: 0, output_tokens: 0 } : {};
  let totalCap = fresh ? 0n : undefined;
  // Unlike a field maximum, a boundary must be compatible with the
  // chronology of the whole observation. Track which isolated coordinates
  // can still be followed after a total with an unknown split.
  let dated: Counters = {};
  const otherOrigins: Counters = {};
  let previousFull = fresh;
  let booked: bigint | null = null;

  function observe(raw: Counters, sameTurn: boolean) {
    // Only an ordered turn guarantees a common source. Its total and one
    // component constrain the other coordinate, but never report that field
    // as measured or use it to certify complete job boundaries.
    let sample = raw;
    const { input_tokens: i, output_tokens: o, total_tokens: t } = raw;
    if (sameTurn && t !== undefined) {
      if (i !== undefined && i <= t && o === undefined) sample = { ...raw, output_tokens: t - i };
      if (o !== undefined && o <= t && i === undefined) sample = { ...raw, input_tokens: t - o };
    }
    const monotone = Object.entries(sample).every(([key, value]) => value >= (high[key] ?? 0));
    for (const [key, value] of Object.entries(raw)) observed[key] = Math.max(observed[key] ?? value, value);
    const pair = sample.input_tokens !== undefined && sample.output_tokens !== undefined
      ? components(sample) : undefined;
    const before = maximum(full(high), components(high));
    const reading = full(sample);
    const comparable = core.every(key => sample[key] === undefined || sample[key] >= (high[key] ?? 0));
    // A component first seen after a total can predate that total. Only a
    // joint pair at/above the baseline can safely constrain both coordinates.
    // Test against the initial boundary, even if a newer total arrived first.
    // Even a legacy observation can anchor its explicitly reported first
    // coordinate alongside a compatible total. Never join separate samples.
    const firstComponent = before === undefined && pair === undefined &&
      (t === undefined || (i ?? o ?? 0) <= t);
    const trustedPair = pair !== undefined && pair >= (totalCap ?? BigInt(sample.total_tokens ?? 0)) &&
      core.every(key => sample[key] >= (start[key] ?? 0));
    for (const [key, value] of Object.entries(sample)) {
      const component = key === 'input_tokens' || key === 'output_tokens';
      if (component && (trustedPair || firstComponent)) {
        start[key] ??= value;
      }
      high[key] = Math.max(high[key] ?? value, value);
    }
    const evidence = maximum(full(high), components(high));
    if (totalCap === undefined && reading !== undefined && reading === evidence && comparable) {
      totalCap = reading;
    }

    // Minimise consumption subject to both sets of constraints. Growth
    // in disjoint coordinates adds. The total constraint overlaps them.
    let growth = 0n;
    for (const key of core) {
      if (start[key] !== undefined && high[key] !== undefined) growth += BigInt(high[key] - start[key]);
    }
    // A later pair may tighten the total cap retrospectively. Keep the
    // original total as the admission threshold for delayed observations.
    const summedCap = full(start);
    const cap = summedCap !== undefined && (totalCap === undefined || summedCap < totalCap)
      ? summedCap : totalCap;
    const target = cap !== undefined && evidence !== undefined && evidence - cap > growth
      ? evidence - cap : growth;
    const consistent = sample.total_tokens === undefined || components(sample) === undefined ||
      pair === BigInt(sample.total_tokens);
    const currentFull = sample === raw && reading !== undefined && reading === evidence && comparable && consistent;
    // A total with just one component is useful for that component,
    // even though it does not certify a complete reported pair.
    const coordinate = i !== undefined ? 'input_tokens' : o !== undefined ? 'output_tokens' : undefined;
    const compatible = pair === undefined
      ? t === undefined || (i ?? o ?? 0) <= t
      : t === undefined || pair === BigInt(t);
    // Only continue an isolated coordinate from a comparable observation.
    // A larger sum of disjoint maxima cannot date a newly seen field.
    const timely = monotone && compatible && (reading !== undefined
      ? reading === evidence
      : before === undefined || (coordinate !== undefined && dated[coordinate] !== undefined));
    if (timely || evidence !== before) dated = timely ? raw : {};
    if (timely && !fresh) {
      for (const [key, value] of Object.entries(raw)) {
        if (key !== 'input_tokens' && key !== 'output_tokens') otherOrigins[key] ??= value;
      }
    }
    return { target, currentFull, reading, timely };
  }

  let boundary: Counters = {};
  function job(input: UsageReading, initial: boolean, persisted?: bigint) {
    const events = Array.isArray(input) ? input : undefined;
    const samples = Array.isArray(input) ? input.map(event => event.usage) : [input];
    // A legacy gap or an explicit limit marker cannot certify the job end.
    const history_lost = events?.some((event, i) => event.type.startsWith('limit.') ||
      (i > 0 && event.sequence !== (events[i - 1].end_sequence ?? events[i - 1].sequence) + 1));
    if (history_lost) samples.push({});
    const reported = samples.at(-1)!;
    const before = maximum(full(high), components(high));
    const baseline = { ...observed };
    const priorHigh = { ...high };
    const comparableStart = { ...start, ...otherOrigins };
    // Update the session constraints in arrival order, but compare only
    // job boundaries. An intermediate full turn cannot repair either end.
    // After one observation the maxima and caps have reached their new
    // values. A second applies the same boundary against those values.
    // Further identical observations leave that state unchanged.
    function run(i: number) {
      const result = observe(samples[i], !!events);
      return events?.[i]?.end_sequence ? observe(samples[i], true) : result;
    }
    let last = run(0);
    for (let i = 1; i < samples.length; i++) last = run(i);
    const { target, currentFull, reading, timely } = last;
    const previous = persisted ?? booked;
    const increase = target - (previous ?? 0n);
    const complete = previousFull && currentFull && reading !== undefined && increase === reading - (before ?? 0n);
    const provenZero = increase === 0n && (complete || (currentFull && reading === 0n));
    const known = increase > 0n ? amount(increase) : provenZero ? 0 : null;
    booked = known === null ? previous : target;

    const delta: Counters = {};
    const unallocated_delta: Counters = {};
    for (const [key, value] of Object.entries(observed)) {
      const component = key === 'input_tokens' || key === 'output_tokens';
      // Fresh counters start at zero even if first reported on resume.
      // Historical detail counters need a comparable first observation.
      const origin = fresh ? 0 : component ? start[key] : otherOrigins[key];
      if (origin === undefined) continue;
      // When a delayed pair first bounds a historical coordinate, no
      // earlier maximum of that field has been counted yet.
      const establishedHere = !fresh && comparableStart[key] === undefined;
      const base = establishedHere ? origin : Math.max(origin, baseline[key] ?? 0);
      const exact = !establishedHere && timely && reported[key] === value && high[key] === value &&
        (initial || (boundary[key] === base && priorHigh[key] === base));
      if (exact) delta[key] = value - base;
      else if (value > base) unallocated_delta[key] = value - base;
    }
    // Even two matching field maxima cannot allocate more than the
    // newly booked growth. Total overlaps the disjoint pair.
    const allocated = maximum(full(delta), components(delta)) ?? 0n;
    if (allocated > 0n && allocated > increase) {
      for (const key of [...core, 'total_tokens']) {
        if (delta[key] > 0) unallocated_delta[key] = delta[key];
        delete delta[key];
      }
    }
    previousFull = currentFull;
    boundary = timely ? reported : {};
    return { reported, events, ...(history_lost && { history_lost }), delta, unallocated_delta, known, complete, session_known: booked === null ? null : amount(booked) };
  }

  for (const [i, sample] of prior.entries()) {
    if (sample) job(sample, i === 0);
    else { previousFull = false; boundary = {}; }
  }
  return job(report, !prior.length, charged);
}

// One row per job. A milestone run owns its assignments directly, even
// when an older run still has a historical checkpoint revision.
function usageJoins(runs: boolean) {
  return `FROM public.jobs j
    LEFT JOIN public.checkpoint_revisions r ON r.id=j.checkpoint_revision_id
    LEFT JOIN public.checkpoint_versions cv ON cv.id=r.checkpoint_version_id
    LEFT JOIN public.checkpoints c ON c.id=cv.checkpoint_id
    ${runs ? 'LEFT JOIN public.milestone_runs mr ON mr.id=j.milestone_run_id AND mr.project_id=j.project_id' : ''}
    JOIN public.milestones m ON m.id=${runs ? 'coalesce(mr.milestone_id,c.milestone_id)' : 'c.milestone_id'} AND m.project_id=j.project_id`;
}

// Match the provider policy's active or already launched reservations.
// This is an upper bound and never an inferred charge for measured tokens.
const reservedApi = `CASE WHEN (j.launch_id IS NOT NULL OR j.status IN ('queued','running'))
    AND coalesce(j.ai_profile->'routing',j.review_binding->'routing')->>'billing'='api'
  THEN coalesce(j.ai_profile->'routing',j.review_binding->'routing')->>'api_microusd' END`;
const durationMs = '(extract(epoch FROM j.finished_at-j.started_at)*1000)::float8';

type RunJob = Pick<Job, 'session_id' | 'job_type' | 'assigned_agent_id' | 'executor' | 'provider' |
  'duration_ms' | 'reserved_api_microusd'> & {
  token_usage: Pick<ReturnType<typeof measure>, 'known' | 'complete'> | null;
};

function runTotals(jobs: RunJob[]) {
  let known: number | string | null = null;
  let reserved: number | string | null = null;
  let duration: number | null = null;
  const sessions = new Map<string, {session_id:string; job_type:string; agent:string; executor:string; provider:string|null}>();
  for (const job of jobs) {
    if (job.token_usage?.known != null) known = add(known ?? 0, job.token_usage.known);
    if (job.reserved_api_microusd != null) reserved = add(reserved ?? 0, job.reserved_api_microusd);
    if (job.duration_ms !== null) duration = (duration ?? 0) + job.duration_ms;
    const { session_id, job_type, assigned_agent_id: agent, executor, provider } = job;
    if (session_id) {
      const session = { session_id, job_type, agent, executor, provider };
      sessions.set(JSON.stringify(session), session);
    }
  }
  return { jobs: jobs.length, sessions: [...sessions.values()], known,
    incomplete: jobs.filter(j => !j.token_usage?.complete).length, reserved_api_microusd: reserved,
    duration_ms: duration, timed: jobs.filter(j => j.duration_ms !== null).length };
}

export async function milestoneUsage(client: Client, project: string, run: string) {
  const { rows } = await client.query<RunJob>(`SELECT j.job_type, j.assigned_agent_id, j.executor,
      j.ai_profile->>'provider' AS provider, j.session_id, ${durationMs} AS duration_ms, ${reservedApi} AS reserved_api_microusd,
      jsonb_build_object('known',j.token_usage->'known','complete',j.token_usage->'complete') AS token_usage
    FROM public.jobs j WHERE j.project_id=$1 AND j.milestone_run_id=$2 ORDER BY j.created_at,j.id`, [project, run]);
  return runTotals(rows);
}

// Caller holds the project lock, including for unsuccessful terminal reports.
export async function recordUsage(client: Client, project: string, agent: string, job: string,
  session: string | null, resume: string | null, reported: UsageReading, executor: string) {
  // The project lock serializes receipts. Persist that order independently
  // of agent clocks and job creation order. An unmetered gap does not turn a
  // previously measured thread back into a pre-upgrade session.
  type Receipt = {
    sample: UsageReading | null; known: string | null; unknown_start: boolean | null; unmetered: number | null;
  };
  const rows = session ? (await client.query<Receipt>(
    `SELECT coalesce(confirmed->'events', confirmed->'reported') AS sample, confirmed->>'known' AS known,
       (confirmed->>'unknown_start')::boolean AS unknown_start,
       (confirmed->>'unmetered')::int AS unmetered FROM public.jobs
     CROSS JOIN LATERAL (SELECT CASE WHEN session_id=$3 THEN token_usage END AS confirmed) evidence
     WHERE project_id=$1 AND assigned_agent_id=$2 AND id<>$4 AND (executor,coalesce(ai_profile->>'provider','')) =
       (SELECT executor,coalesce(ai_profile->>'provider','') FROM public.jobs WHERE id=$4) AND started_at IS NOT NULL
       AND NOT COALESCE((to_jsonb(jobs)->>'imported_history')::boolean,false)
       AND (session_id=$3 OR (session_id IS NULL AND resume_session_id=$3 AND finished_at IS NOT NULL))
     ORDER BY (confirmed->>'session_sequence')::bigint NULLS LAST, created_at, id`,
    [project, agent, session, job])).rows : [];
  const samples = rows.flatMap(row => row.sample ? [row.sample] : []);
  const unknown_start = rows[0]?.unknown_start ?? (rows[0]?.sample == null && (rows.length > 0 || !!resume));
  const prior: (UsageReading | null)[] = unknown_start ? [null, ...samples] : samples;
  const unmetered = rows.length - samples.length;
  const prior_gap = unmetered > (rows[samples.length - 1]?.unmetered ?? 0);
  if (samples.length && prior_gap) prior.push(null);
  const charged = rows.reduce<bigint | undefined>((sum, row) =>
    row.known === null ? sum : (sum ?? 0n) + BigInt(row.known), undefined);
  // Claude's result aggregates this invocation, even after --resume. Replaying
  // it as a cumulative thread reading would lose smaller subsequent turns.
  const reading = executor === 'claude' ? measure(reported, []) : measure(reported, prior, charged);
  if (executor === 'claude' && reading.known !== null)
    reading.session_known = amount((charged ?? 0n) + BigInt(reading.known));
  const usage = { ...reading, unknown_start, unmetered, session_sequence: samples.length + 1,
    ...(prior_gap && { prior_gap }) };
  // An unconfirmed resume may contain events from different threads.
  // Keep the observations for inspection without inferring any growth.
  if (resume && !session) {
    usage.known = usage.session_known = null;
    usage.complete = false;
    usage.delta = {};
    usage.unallocated_delta = {};
  }
  await client.query('UPDATE public.jobs SET token_usage=$2 WHERE id=$1', [job, usage]);
}

type Scope = {
  milestone: string | null; number: number | null; limit: number | null; used: string | null; reached: boolean; history_lost: boolean;
};
type BudgetEvent = { at: string } & (
  { event: 'stop'; job: string | null; scopes: Scope[] } |
  { event: 'limit'; milestone: string | null; limit: number | null }
);

async function budgets(client: Client, project: string, runs: boolean) {
  const { rows } = await client.query<Scope>(`WITH amounts AS (
    SELECT m.id, sum((j.token_usage->>'known')::numeric) AS used,
      bool_or(j.token_usage->>'history_lost'='true') AS lost ${usageJoins(runs)}
    WHERE j.project_id=$1 AND j.token_usage IS NOT NULL GROUP BY m.id
  ), scopes AS (
    SELECT NULL::uuid AS milestone, NULL::int AS number, token_limit, (SELECT sum(used) FROM amounts) AS used,
      (SELECT bool_or(lost) FROM amounts) AS lost
    FROM public.projects WHERE id=$1
    UNION ALL SELECT m.id, m.number, m.token_limit, a.used, a.lost FROM public.milestones m
    LEFT JOIN amounts a ON a.id=m.id WHERE m.project_id=$1
  ) SELECT milestone, number, token_limit::float8 AS "limit", used::text,
    coalesce(used>=token_limit,false) AS reached, coalesce(lost,false) AS history_lost FROM scopes ORDER BY number NULLS FIRST`, [project]);
  return rows;
}

export function changeBudget(project: string, input: unknown) {
  validateId(project, 'project');
  const parsed = z.strictObject({ milestone: z.string().nullable(), limit: z.int().positive().nullable() }).safeParse(input);
  if (!parsed.success) throw new ProjectError(400, 'Enter a positive whole token target or clear it.');
  const { milestone, limit } = parsed.data;
  if (milestone !== null) validateId(milestone, 'milestone');
  return withLockedProject(project, async (client, current) => {
    requireWritableProject(current);
    if (!await hasUsage(client)) throw new ProjectError(409, 'Token targets require migration 034.');
    const saved = milestone === null
      ? await client.query('UPDATE public.projects SET token_limit=$2 WHERE id=$1', [project, limit])
      : await client.query('UPDATE public.milestones SET token_limit=$2 WHERE project_id=$1 AND id=$3', [project, limit, milestone]);
    if (!saved.rowCount) throw new ProjectError(404, 'Milestone not found.');
    await client.query(`UPDATE public.projects SET budget_history=budget_history ||
      jsonb_build_object('at',clock_timestamp(),'event','limit','milestone',$2::uuid,'limit',$3::bigint)
      WHERE id=$1`, [project, milestone, limit]);
    return { milestone, limit };
  });
}

type Job = {
  executor: string; provider: string | null;
  id: string; revision: string | null; checkpoint: string | null; milestone: string; session_id: string | null;
  milestone_run_id: string | null; reserved_api_microusd: string | null;
  milestone_number: number; checkpoint_number: number | null;
  assigned_agent_id: string; job_type: string; status: string; parent_job_id: string | null;
  model: string | null; reasoning_effort: string | null; strategy: string | null;
  checkpoint_status: string | null; session_mode: string | null; source_review: string | null;
  start_resolution: Parameters<typeof usageIdentity>[1];
  identity: ReturnType<typeof usageIdentity>;
  checkpoint_version: string | null; product_version: string; version: string; version_sequence: number;
  retry: boolean; measurement_gap: boolean;
  duration_ms: number | null; token_usage: ReturnType<typeof measure> | null;
  manual_start: boolean; first_review: boolean; pass: boolean | null; cancelled_by_operator: boolean;
};

function summarize(jobs: Job[], allocatedOnly = false) {
  const sums: Record<string, number | string> = {};
  const samples: Counters = {};
  const unallocated: Record<string, number | string> = {};
  let known: number | string | null = null;
  let duration: number | null = null;
  let cached: number | string = 0;
  let uncached: number | string = 0;
  let cacheSamples = 0;
  for (const job of jobs) {
    const usage = job.token_usage;
    const total = usage && (allocatedOnly ? jobTokens(usage).total : usage.known);
    if (total != null) known = add(known ?? 0, total);
    if (job.duration_ms !== null) duration = (duration ?? 0) + job.duration_ms;
    const { input_tokens, cached_input_tokens } = usage?.delta ?? {};
    if (input_tokens !== undefined && cached_input_tokens !== undefined && cached_input_tokens <= input_tokens) {
      cached = add(cached, cached_input_tokens);
      uncached = add(uncached, input_tokens - cached_input_tokens);
      cacheSamples++;
    }
    const sessionGrowth = allocatedOnly ? {} : usage?.unallocated_delta;
    for (const [key, count] of Object.entries(sessionGrowth ?? {})) {
      unallocated[key] = add(unallocated[key] ?? 0, count);
    }
    for (const [key, count] of Object.entries({ ...usage?.delta, ...sessionGrowth })) {
      sums[key] = add(sums[key] ?? 0, count);
      samples[key] = (samples[key] ?? 0) + 1;
    }
  }
  const first = jobs.filter(j => j.first_review && j.pass !== null);
  const passed = first.filter(j => j.pass).length;
  return { jobs: jobs.length, known, incomplete: jobs.filter(j => !j.token_usage?.complete).length,
    tokens: sums, unallocated, samples, duration_ms: duration, timed: jobs.filter(j => j.duration_ms !== null).length,
    cache: { cached: cacheSamples ? cached : null, uncached: cacheSamples ? uncached : null, samples: cacheSamples },
    measurement_gaps: jobs.filter(j => j.measurement_gap).length, retries: jobs.filter(j => j.retry).length,
    code: jobs.filter(j => j.job_type === 'CODE').length, children: jobs.filter(j => j.parent_job_id).length,
    reviews: jobs.filter(j => j.job_type === 'REVIEW').length, passed: jobs.filter(j => j.pass).length,
    first_passes: passed, first_evaluated: first.length, first_pass_rate: first.length ? passed / first.length : null,
    manual_starts: jobs.filter(j => j.manual_start).length,
    cancel_requests: jobs.filter(j => j.cancelled_by_operator).length };
}

function group<T>(jobs: Job[], key: (job: Job) => T, allocatedOnly = false) {
  const groups = Map.groupBy(jobs, job => JSON.stringify(key(job)));
  return Array.from(groups.values(), members => ({ ...key(members[0]), ...summarize(members, allocatedOnly) }));
}

// One repeatable snapshot for the sidepanel and the downloadable experiment record.
export function usageReport(project: string) {
  validateId(project, 'project');
  return withDatabase(10000, async client => {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    if (!await hasUsage(client)) throw new ProjectError(409, 'Token statistics require migration 034.');
    const { rows: [projectState] } = await client.query<{
      id: string; at: Date; auto_workflow: boolean; budget_history: BudgetEvent[];
      has_resolution: boolean; has_turn_evidence: boolean; has_retries: boolean; runs: boolean;
    }>(
      `SELECT id, now() AS at, auto_workflow, budget_history,
         EXISTS (SELECT 1 FROM public.schema_migrations WHERE version=38) AS has_resolution,
         EXISTS (SELECT 1 FROM public.schema_migrations WHERE version=44) AS has_turn_evidence,
         EXISTS (SELECT 1 FROM public.schema_migrations WHERE version=35) AS has_retries,
         EXISTS (SELECT 1 FROM public.schema_migrations WHERE version=74) AS runs
       FROM public.projects WHERE id=$1`, [project]);
    if (!projectState) throw new ProjectError(404, 'Project not found.');
    const { has_resolution, has_turn_evidence, has_retries, runs, ...state } = projectState;
    const scopes = await budgets(client, project, runs);
    const { rows } = await client.query<Job & { result: string | null; snapshot: Parameters<typeof validateReview>[2]; package_plan: Parameters<typeof validateReview>[3];
      execution_id: string | null; turn_evidence: Parameters<typeof usageIdentity>[2] }>(
      `WITH automatic AS (${automaticJobIdsSql})
      SELECT NOT EXISTS (SELECT 1 FROM automatic WHERE job=j.id::text) AS manual_start,
        ${runs ? 'mr.id' : 'NULL::uuid'} AS milestone_run_id, ${runs ? reservedApi : 'NULL::text'} AS reserved_api_microusd,
        j.id, j.checkpoint_revision_id AS revision, cv.id AS checkpoint_version, cv.status AS checkpoint_status, c.id AS checkpoint,
        j.definition_snapshot->'session_binding'->>'mode' AS session_mode, j.definition_snapshot->>'source_review' AS source_review,
        ${has_resolution ? 'j.start_resolution' : 'NULL::jsonb'} AS start_resolution,
        ${has_turn_evidence ? 'j.turn_evidence' : 'NULL::jsonb'} AS turn_evidence, j.execution_id,
        pv.id AS product_version, pv.version, pv.sequence_number AS version_sequence,
        ${has_retries ? `(j.parent_job_id IS NOT NULL AND EXISTS (SELECT 1 FROM public.jobs review
          WHERE review.project_id=$1 AND review.checkpoint_revision_id=j.checkpoint_revision_id
            AND review.retry_decision ? 'child' AND review.retry_decision->>'child'=j.id::text))` : 'false'} AS retry,
        ${resumeGapSql('j.token_usage')} AS measurement_gap,
        m.id AS milestone, m.number AS milestone_number, c.number AS checkpoint_number, j.job_type, j.status,
        j.parent_job_id, j.assigned_agent_id, j.session_id, j.resume_session_id, j.model, j.reasoning_effort,
        j.executor, j.ai_profile->>'provider' AS provider, j.ai_profile->>'strategy' AS strategy, j.ai_profile->'version' AS profile_version, j.codex_profile,
        encode(sha256(convert_to(j.prompt,'UTF8')),'hex') AS prompt_sha256,
        j.created_at, j.started_at, j.finished_at, j.cancel_requested_at IS NOT NULL AS cancelled_by_operator,
        ${durationMs} AS duration_ms, j.token_usage,
        CASE WHEN j.job_type='REVIEW' THEN j.result END AS result, j.definition_snapshot->'review_snapshot' AS snapshot, j.definition_snapshot->'package_review' AS package_plan
       ${usageJoins(runs)} JOIN public.project_versions pv ON pv.project_id=j.project_id AND
         pv.id=${runs ? 'coalesce(mr.version_id,cv.project_version_id)' : 'cv.project_version_id'}
       WHERE j.project_id=$1 AND j.executor<>'shell' ORDER BY j.created_at,j.id`, [project]);
    const { rows: decisions } = await client.query(
      `SELECT g.revision_id, entry->'decision'->>'criterion' AS criterion, entry->'decision'->>'at' AS at
       FROM public.checkpoint_acceptances a JOIN public.git_operations g ON g.id=a.git_operation_id
       CROSS JOIN LATERAL jsonb_array_elements(a.criterion_state->'history') entry
       WHERE g.project_id=$1 AND entry ? 'decision' ORDER BY at,g.revision_id`, [project]);
    await client.query('COMMIT');
    const seen = new Set<string>();
    const jobs = rows.map(({ result, snapshot, ...job }) => {
      const scope = job.milestone_run_id ?? job.revision;
      job.first_review = job.job_type === 'REVIEW' && !!scope && !seen.has(scope);
      if (job.first_review && scope) seen.add(scope);
      const review = result && snapshot && job.status === 'completed' ? validateReview(result, job.id, snapshot, job.package_plan).data : null;
      job.pass = review ? review.criteria.every(item => item.verdict === 'PASS') &&
        (review.core_tests ?? []).every(item => item.status === 'pass') : null;
      return { ...job, identity: usageIdentity(job.execution_id, job.start_resolution, job.turn_evidence),
        measured: job.token_usage && jobTokens(job.token_usage) };
    });
    const checkpointKey = (j: Job) => ({ checkpoint: j.checkpoint, milestone_number: j.milestone_number,
      checkpoint_number: j.checkpoint_number });
    const roadmapOrder = (a: ReturnType<typeof checkpointKey>, b: ReturnType<typeof checkpointKey>) =>
      a.milestone_number - b.milestone_number || (a.checkpoint_number ?? 0) - (b.checkpoint_number ?? 0);
    const revisionJobs = jobs.filter(j => j.checkpoint !== null);
    const runJobs = Map.groupBy(jobs.filter(j => j.milestone_run_id), j => j.milestone_run_id!);
    const booked = summarize(jobs);
    const measured = summarize(jobs, true);
    // Session growth is booked once in the existing ledger, but neither a
    // checkpoint nor a model can claim growth without matching job boundaries.
    const sessionOnly = booked.known === null ? null : amount(BigInt(booked.known) - BigInt(measured.known ?? 0));
    return { version: 2, ...state, scopes, jobs, manual_decisions: decisions,
      project: { ...booked, measured_known: measured.known, session_only_known: sessionOnly, manual_decisions: decisions.length },
      milestones: group(jobs, j => ({ milestone: j.milestone })),
      milestone_runs: Array.from(runJobs, ([milestone_run_id, members]) => ({ milestone_run_id,
        milestone: members[0].milestone, product_version: members[0].product_version, ...runTotals(members) })),
      checkpoints: group(revisionJobs, checkpointKey, true).sort(roadmapOrder),
      checkpoint_versions: group(revisionJobs, j => ({ ...checkpointKey(j), checkpoint_version: j.checkpoint_version,
        product_version: j.product_version, version: j.version, version_sequence: j.version_sequence,
        status: j.checkpoint_status }), true).sort((a, b) => roadmapOrder(a, b) || a.version_sequence - b.version_sequence),
      models: group(jobs, j => ({ executor: j.executor, provider: j.provider, ...j.identity }), true),
      sessions: group(jobs.filter(j => j.session_id), j => ({ milestone_run_id: j.milestone_run_id, executor: j.executor, provider: j.provider, agent: j.assigned_agent_id, session: j.session_id })),
      profiles: group(jobs, j => ({ executor: j.executor, provider: j.provider, ...j.identity, strategy: j.strategy }), true) };
  });
}
