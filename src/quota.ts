import type { Client } from 'pg';
import { withDatabase } from './database.js';
import { holdForQuota } from './development-runs.js';
import { automaticJobIdsSql } from './usage.js';
import { ProjectError } from './projects.js';

export type QuotaWindow = {
  slot: string; minutes: number; used_percent: number; resets_at: number | null;
};
export type QuotaSource = {
  id: string; name: string; hostname: string; queried_at: string | null;
  bucket: 'codex' | null; status: 'ok' | 'error' | null; windows: QuotaWindow[];
};
export const offlineReason = 'Weekly quota source offline.';
export const reserveReached = 'Weekly quota reserve reached. The remaining quota was at or below the fixed reserve.';
export const defaultWeeklyReserve = 20;

function invalid(): never { throw new ProjectError(400, 'Invalid Codex quota observation.'); }

export async function saveQuota(client: Client, agent: string, fields: Record<string, unknown>, received: number) {
  const { queried_at, bucket, status, windows } = fields;
  if (Object.keys(fields).some(k => !['event','agent_id','queried_at','bucket','status','windows'].includes(k)) ||
      typeof queried_at !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(queried_at) ||
      !Number.isFinite(Date.parse(queried_at)) || new Date(queried_at).toISOString() !== queried_at ||
      Date.parse(queried_at) > received + 60_000 || bucket !== 'codex' ||
      (status !== 'ok' && status !== 'error') || !Array.isArray(windows) ||
      windows.length > 2 || (status === 'error' && windows.length)) invalid();
  const slots = new Set<string>();
  for (const w of windows) {
    if (!w || typeof w !== 'object' || Object.keys(w).some(k => !['slot','minutes','used_percent','resets_at'].includes(k)) ||
        !['primary','secondary'].includes(w.slot) || slots.has(w.slot) ||
        !Number.isInteger(w.minutes) || w.minutes < 1 || w.minutes > 2147483647 ||
        !Number.isFinite(w.used_percent) || w.used_percent < 0 || w.used_percent > 100 ||
        (w.resets_at !== null && (!Number.isSafeInteger(w.resets_at) || w.resets_at < 1 || w.resets_at > 253402300799))) invalid();
    slots.add(w.slot);
  }
  const guarded = !!(await client.query('SELECT 1 FROM public.schema_migrations WHERE version=37')).rowCount;
  if (guarded) await lockQuotaSource(client, agent);
  // A report after expiry must not bridge an unobserved reset or freshness gap.
  const previous = guarded ? (await readReserve(client, agent)).reason : null;
  const key = [agent, bucket, queried_at];
  const saved = await client.query(`INSERT INTO public.codex_quota_snapshots(agent_id,bucket,queried_at,status${guarded ? ',received_at' : ''})
    VALUES ($1,$2,$3,$4${guarded ? ',$5' : ''}) ON CONFLICT DO NOTHING`, guarded ? [...key, status, new Date(received)] : [...key, status]);
  if (!saved.rowCount) return;
  for (const w of windows) {
    await client.query(`INSERT INTO public.codex_quota_windows(agent_id,bucket,queried_at,slot,minutes,used_percent,resets_at)
      VALUES ($1,$2,$3,$4,$5,$6,to_timestamp($7))`, [...key, w.slot, w.minutes, w.used_percent, w.resets_at]);
  }
  if (guarded) {
    const current = (await readReserve(client, agent)).reason;
    // An expired pre-disconnect sample must never mask actual exhaustion.
    const reason = current === reserveReached || previous === offlineReason ? current ?? previous : previous ?? current;
    if (reason) await recordSourceStop(client, agent, reason);
  }
}

export function quotaSources() {
  return withDatabase(2000, async client => {
    const schema = await client.query("SELECT to_regclass('public.codex_quota_snapshots') IS NOT NULL AS ready");
    if (!schema.rows[0].ready) return [];
    return (await client.query<QuotaSource>(sourcesSql() + ' ORDER BY a.name, a.hostname, a.id')).rows;
  });
}

const sourcesSql = (includeHeartbeat = false, requireWindows = false) => `
      SELECT a.id, a.name, a.hostname, ${includeHeartbeat ? 'a.last_seen_at, s.received_at,' : ''} s.bucket, s.queried_at, s.status,
        COALESCE((SELECT json_agg(json_build_object('slot',w.slot,'minutes',w.minutes,
            'used_percent',w.used_percent,'resets_at',extract(epoch FROM w.resets_at)) ORDER BY w.slot)
          FROM public.codex_quota_windows w WHERE (w.agent_id,w.bucket,w.queried_at) =
            (s.agent_id,s.bucket,s.queried_at)), '[]') AS windows
      FROM public.agents a LEFT JOIN LATERAL (
        SELECT agent_id,bucket,queried_at,status ${includeHeartbeat ? ',received_at' : ''} FROM public.codex_quota_snapshots sample
        WHERE agent_id=a.id AND bucket='codex' ${requireWindows ? `AND status='ok' AND EXISTS (
          SELECT 1 FROM public.codex_quota_windows w WHERE (w.agent_id,w.bucket,w.queried_at)=
          (sample.agent_id,sample.bucket,sample.queried_at))` : ''} ORDER BY queried_at DESC LIMIT 1
      ) s ON true WHERE a.enabled`;

// A settings update publishes its stops before automatic transitions or reports
// can proceed with the new reserve. It takes no project or source locks.
export function lockWeeklyReserve(client: Client, exclusive = false) {
  return client.query(exclusive ? 'SELECT pg_advisory_xact_lock(118986014, 47)'
    : 'SELECT pg_advisory_xact_lock_shared(118986014, 47)');
}

export async function lockQuotaSource(client: Client, source: string) {
  await lockWeeklyReserve(client);
  return client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 37))", [source.toLowerCase()]);
}

async function publishSourceStop(client: Client, source: string, reason: string) {
  await client.query(`INSERT INTO public.quota_source_stops(agent_id,reason) VALUES ($1,$2)
    ON CONFLICT (agent_id) DO UPDATE SET stop_id=excluded.stop_id, reason=excluded.reason`, [source, reason]);
}

// Publish the observation and its stop together. Busy projects consume the
// durable stop on their next transition, even if the source has since recovered.
async function recordSourceStop(client: Client, source: string, reason: string) {
  await publishSourceStop(client, source, reason);
  const { rows } = await client.query<GuardProject>(`
    SELECT id, quota_source, auto_workflow, quota_pause, ai_profiles FROM public.projects
    WHERE quota_source=$1 AND NOT readonly AND NOT archived ORDER BY id FOR UPDATE SKIP LOCKED`, [source]);
  for (const project of rows) await enforceReserve(client, project, reason);
}

export async function pauseOfflineSource(client: Client, source: string) {
  if (!(await client.query('SELECT 1 FROM public.schema_migrations WHERE version=37')).rowCount) return;
  await lockQuotaSource(client, source);
  await recordSourceStop(client, source, offlineReason);
}

type GuardProject = {
  ai_profiles?: { provider_policy?: unknown } | null;
  id: string; quota_source?: string | null; quota_pause?: string | null; auto_workflow?: boolean;
};

export function quotaSourceOffline(lastSeen: Date | null | undefined, now: number) {
  return !lastSeen || now - Number(lastSeen) >= 30_000;
}

type Observation = QuotaSource & { last_seen_at: Date | null; received_at: Date | null };
export function weeklyReserve(source: Observation | undefined, now: number, reserve: number) {
  const unknown = (reason: string) => ({ reason, remaining: null, reserve, difference: null, free: null });
  if (!source || quotaSourceOffline(source.last_seen_at, now))
    return unknown(offlineReason);
  if (source.status !== 'ok' || !source.queried_at) return unknown('Weekly quota measurement unavailable.');
  const checked = new Date(source.queried_at).getTime();
  // Legacy reports have no receipt time. Their query clock could lead the server by a minute.
  const received = source.received_at ? Number(source.received_at) : checked - 60_000;
  const observed = Math.min(checked, received);
  if (now - observed >= 600_000 || checked > now + 60_000) return unknown('Weekly quota measurement stale.');
  const weeks = source.windows.filter(w => w.minutes === 10080);
  const reset = weeks[0]?.resets_at;
  const day = 24 * 60 * 60_000;
  if (weeks.length !== 1 || !reset || reset * 1000 <= Math.max(now, checked) ||
      reset * 1000 - Math.min(observed, now) > 7 * day)
    return unknown('Weekly quota window missing, ambiguous or expired.');
  const remaining = 100 - weeks[0].used_percent;
  // Compare provider usage directly to the whole-percent usage threshold.
  const difference = (100 - reserve) - weeks[0].used_percent;
  const reason = difference <= 0 ? reserveReached : null;
  return { reason, remaining, reserve, difference, free: Math.max(0, difference) };
}

export async function readWeeklyReservePercent(client: Client) {
  const { rows } = await client.query<{ reserve: number | null }>(`
    SELECT (to_jsonb(s)->>'weekly_reserve_percent')::smallint AS reserve
    FROM public.instance_settings s WHERE singleton`);
  return rows[0]?.reserve ?? defaultWeeklyReserve;
}

export async function readCodexObservation(client: Client, source: string) {
  return (await client.query<Observation>(sourcesSql(true) + " AND a.id=$1", [source])).rows[0];
}

// An RPC failure does not invalidate a previously reported exhaustion. Only
// retain evidence of a block, never grant new work from an older observation.
export async function lastCodexWindows(client: Client, source: string) {
  const { rows } = await client.query<Observation>(sourcesSql(true, true) + ' AND a.id=$1', [source]);
  return rows[0];
}

export async function readReserve(client: Client, source: string) {
  const reserve = await readWeeklyReservePercent(client);
  const reading = await readCodexObservation(client, source);
  return weeklyReserve(reading, Date.now(), reserve);
}

// The exclusive settings lock keeps this snapshot consistent with quota reports.
// Persist newly reached stops even if a later settings change restores headroom
// before the sweep or the next project transition can latch the pause.
export async function stopSourcesAtNewReserve(client: Client, previous: number, reserve: number) {
  if (reserve <= previous) return;
  const { rows } = await client.query<Observation>(sourcesSql(true) + `
    AND EXISTS (SELECT 1 FROM public.projects p
      WHERE p.quota_source=a.id AND p.auto_workflow AND NOT p.readonly AND NOT p.archived)`);
  const now = Date.now();
  for (const source of rows) {
    if (weeklyReserve(source, now, previous).reason) continue;
    const { reason } = weeklyReserve(source, now, reserve);
    if (reason) await publishSourceStop(client, source.id, reason);
  }
}

export async function pendingQuotaStop(client: Client, project: string) {
  const { rows } = await client.query<{ reason: string }>(`
    SELECT s.reason FROM public.quota_source_stops s JOIN public.projects p ON p.quota_source=s.agent_id
    WHERE p.id=$1 AND p.ai_profiles->'provider_policy' IS NULL AND s.stop_id IS DISTINCT FROM p.quota_acknowledged_stop`, [project]);
  return rows[0]?.reason;
}

// Caller holds the project row lock. Persist the stop outside any successor savepoint.
export async function enforceReserve(client: Client, project: GuardProject, observedReason?: string) {
  // An explicit per-role policy applies this reserve only to the Codex route.
  if (!project.quota_source || project.ai_profiles?.provider_policy) return null;
  await lockWeeklyReserve(client);
  const latched = !project.auto_workflow && project.quota_pause;
  const reason = latched || observedReason || (await readReserve(client, project.quota_source)).reason ||
    await pendingQuotaStop(client, project.id);
  if (!reason) return null;
  if (project.auto_workflow && await holdForQuota(client, project.id, reason)) return reason;
  if (!latched) {
    await client.query('UPDATE public.projects SET auto_workflow=false, quota_pause=$2 WHERE id=$1', [project.id, reason]);
    project.auto_workflow = false;
    project.quota_pause = reason;
  }
  await holdForQuota(client, project.id, reason);
  // Reserved executions use the agent cancellation handshake until launch is authorized.
  await client.query(`WITH automatic AS (${automaticJobIdsSql})
      UPDATE public.jobs SET status=CASE WHEN execution_id IS NULL THEN 'cancelled' ELSE status END,
        finished_at=CASE WHEN execution_id IS NULL THEN clock_timestamp() ELSE finished_at END,
        cancel_requested_at=COALESCE(cancel_requested_at, clock_timestamp()),
        auto_review=auto_review || jsonb_build_object('state','blocked','detail',$2::text),
        retry_decision=retry_decision || jsonb_build_object('state','stopped','detail',$2::text)
      WHERE project_id=$1 AND status='queued' AND launch_id IS NULL AND cancel_requested_at IS NULL
        AND NOT COALESCE(definition_snapshot ? 'package_execution',false)
        AND id::text IN (SELECT job FROM automatic)`, [project.id, reason]);
  return reason;
}

// Expire idle projects too, even when their agent has stopped reporting.
// A busy project checks the same rule at its own workflow transition.
export function expireWeeklyReserves() {
  return withDatabase(2000, async client => {
    if (!(await client.query('SELECT 1 FROM public.schema_migrations WHERE version=37')).rowCount) return;
    await client.query('BEGIN');
    const { rows } = await client.query<GuardProject>(`
      SELECT id, quota_source, auto_workflow, ai_profiles FROM public.projects
      WHERE quota_source IS NOT NULL AND auto_workflow AND NOT readonly AND NOT archived
      ORDER BY id FOR UPDATE SKIP LOCKED`);
    for (const project of rows) {
      await enforceReserve(client, project);
    }
    await client.query('COMMIT');
  });
}
