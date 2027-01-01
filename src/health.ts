import { parseLastTest, parseTestProbe, readTestProbe, parseExecutionReadiness, readExecutionReadiness } from './execution-readiness.js';
import { capabilities } from './executors.js';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import type { Client } from 'pg';
import { withDatabase } from './database.js';

const targets = ['root', 'workspace', 'spool'] as const;
type Target = typeof targets[number];
type Disk = { targets: Target[]; total: number; available: number };
export type HealthStatus = 'Healthy' | 'Unknown' | 'Warning' | 'Critical';
const priority: HealthStatus[] = ['Healthy', 'Unknown', 'Warning', 'Critical'];

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function bytes(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function capacity(total: unknown, available: unknown) {
  const size = bytes(total) || null;
  const free = bytes(available);
  return { total: size, available: free !== null && size !== null && free <= size ? free : null };
}

const codexStatuses = ['cli_missing', 'home_invalid', 'not_logged_in', 'login_present', 'probe_failed'] as const;
const codexRuns = ['execution_failed', 'succeeded'] as const;
const codexProbeLifetime = 120_000;
const codexRunLifetime = 900_000;

function member<T extends string>(options: readonly T[], value: unknown): T | undefined {
  return options.find(option => option === value);
}

function codexPath(value: unknown): string | undefined {
  return typeof value === 'string' && value.startsWith('/') && value.length <= 768 && value.isWellFormed() &&
    !/[\u0000-\u001f\u007f]/.test(value) ? value : undefined;
}

function parseCodex(value: unknown) {
  const entry = record(value);
  const status = member(codexStatuses, entry.status);
  const uid = bytes(entry.uid);
  const home = codexPath(entry.home);
  const age_ms = bytes(entry.age_ms);
  if (!status || uid === null || uid > 0xffff_ffff || !home || age_ms === null || age_ms >= codexProbeLifetime) return null;
  const account = typeof entry.account === 'string' && /^[a-zA-Z0-9_.@$-]{1,64}$/.test(entry.account)
    ? entry.account : undefined;
  const alternate = codexPath(entry.alternate_home);
  const alternate_home = alternate === home ? undefined : alternate;
  const run = record(entry.run);
  const runStatus = member(codexRuns, run.status);
  const runAge = bytes(run.age_ms);
  return { status, uid, account, home, alternate_home, age_ms,
    run: runStatus && runAge !== null && runAge < codexRunLifetime ? { status: runStatus, age_ms: runAge } : null };
}

function readCodex(value: unknown, receivedAt: Date | null, now: Date) {
  const sample = parseCodex(value);
  if (!sample || !receivedAt) return null;
  const { age_ms, run, ...probe } = sample;
  const checkedAt = +receivedAt - age_ms;
  if (checkedAt > +now || +now - checkedAt >= codexProbeLifetime) return null;
  const finishedAt = +receivedAt - (run?.age_ms ?? 0);
  return { ...probe, checked_at: new Date(checkedAt),
    run: run && finishedAt <= +now && +now - finishedAt < codexRunLifetime
      ? { status: run.status, finished_at: new Date(finishedAt) } : null };
}

function parseHealth(value: unknown) {
  const { cpu_percent, memory_total, memory_available, disks, age_ms, storage, codex, execution_readiness } = record(value);
  const memory = capacity(memory_total, memory_available);
  const filesystems: Disk[] = [];
  if (Array.isArray(disks) && disks.length <= targets.length) {
    const seen = new Set<Target>();
    for (const disk of disks) {
      const entry = record(disk);
      const { total, available } = capacity(entry.total, entry.available);
      if (total === null || available === null || !Array.isArray(entry.targets)) continue;
      const reportedTargets = entry.targets;
      const names = targets.filter(target => reportedTargets.includes(target));
      if (!names.length || names.length !== entry.targets.length || names.some(target => seen.has(target))) continue;
      names.forEach(target => seen.add(target));
      filesystems.push({ targets: names, total, available });
    }
  }
  const measurements = record(storage);
  const workspaces = Object.fromEntries(Object.entries(record(measurements.workspaces)).slice(0, 20)
    .filter(([path, value]) => path.startsWith('/') && path.length <= 2048 && bytes(value) !== null));
  return {
    codex: parseCodex(codex),
    execution_readiness: parseExecutionReadiness(execution_readiness),
    storage: { spool_bytes: bytes(measurements.spool_bytes), workspaces },
    age: typeof age_ms === 'number' && Number.isInteger(age_ms) && age_ms >= 0 && age_ms < 20_000 ? age_ms : null,
    cpu: typeof cpu_percent === 'number' && cpu_percent >= 0 && cpu_percent <= 100 ? cpu_percent : null,
    memory,
    filesystems,
  };
}

export async function saveHealth(client: Client, id: string, version: string, value: unknown): Promise<void> {
  const parsed = parseHealth(value);
  const probe = parseTestProbe(record(value).test_probe);
  const last = parseLastTest(record(value).last_test);
  const sample = parsed.age === null ? parseHealth(null) : parsed;
  await client.query('SAVEPOINT agent_health_write');
  try {
    // Limit contention with the optional health table independently of job processing.
    await client.query("SET LOCAL lock_timeout = '50ms'; SET LOCAL statement_timeout = '250ms'");
    if (parsed.age === null && (parsed.execution_readiness.length || probe || last)) {
      await client.query(`
        INSERT INTO public.agent_health (agent_id, observed_at, disk_info, system_info) VALUES ($1, transaction_timestamp(), '[]'::jsonb,
          CASE WHEN $2::jsonb = '[]'::jsonb THEN '{}'::jsonb ELSE jsonb_build_object('execution_readiness',$2::jsonb,'execution_received_at',transaction_timestamp(),'execution_agent_version',$3::text) END)
        ON CONFLICT (agent_id) DO UPDATE SET system_info = coalesce(agent_health.system_info, '{}'::jsonb) || EXCLUDED.system_info`,
      [id, JSON.stringify(parsed.execution_readiness), version]);
    } else await client.query(`
      INSERT INTO public.agent_health (agent_id, observed_at, cpu_percent, memory_total, memory_available, disk_info, system_info)
      VALUES ($1, transaction_timestamp() - $2::integer * interval '1 millisecond', $3, $4, $5, $6,
        $7::jsonb || CASE WHEN $8::jsonb = '[]'::jsonb THEN '{}'::jsonb ELSE
          jsonb_build_object('execution_readiness',$8::jsonb,'execution_received_at',transaction_timestamp(),'execution_agent_version',$9::text) END)
      ON CONFLICT (agent_id) DO UPDATE SET observed_at = EXCLUDED.observed_at, cpu_percent = EXCLUDED.cpu_percent,
        memory_total = EXCLUDED.memory_total, memory_available = EXCLUDED.memory_available,
        disk_info = EXCLUDED.disk_info, system_info = jsonb_strip_nulls(jsonb_build_object(
          'test_probe',agent_health.system_info->'test_probe','test_received_at',agent_health.system_info->'test_received_at',
          'test_agent_version',agent_health.system_info->'test_agent_version','last_test',agent_health.system_info->'last_test',
          'execution_readiness',agent_health.system_info->'execution_readiness',
          'execution_received_at',agent_health.system_info->'execution_received_at',
          'execution_agent_version',agent_health.system_info->'execution_agent_version')) || EXCLUDED.system_info
      WHERE agent_health.observed_at <= EXCLUDED.observed_at`,
    [id, sample.age ?? 0, sample.cpu, sample.memory.total, sample.memory.available,
      JSON.stringify(sample.filesystems), { agent_version: version, scope: 'linux_agent_view', storage: sample.storage, codex: sample.codex,
        health_age_ms: sample.age ?? 0 }, JSON.stringify(parsed.execution_readiness), version]);
    if (probe || last) await client.query(`
      UPDATE public.agent_health SET system_info = coalesce(system_info,'{}'::jsonb)
        || CASE WHEN $2::jsonb IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('test_probe',$2::jsonb,
          'test_received_at',transaction_timestamp(),'test_agent_version',$3::text) END
        || CASE WHEN $4::jsonb IS NULL OR system_info->'last_test'->>'finished_at' >= $4::jsonb->>'finished_at'
          THEN '{}'::jsonb ELSE jsonb_build_object('last_test',$4::jsonb) END WHERE agent_id=$1`,
    [id, probe ?? null, version, last ?? null]);
    await client.query('SET LOCAL statement_timeout = DEFAULT; SET LOCAL lock_timeout = DEFAULT');
  } catch {
    // A missing schema or a failed observation must leave the authenticated pull usable.
    await client.query('ROLLBACK TO SAVEPOINT agent_health_write');
  }
  await client.query('RELEASE SAVEPOINT agent_health_write');
}

function utilization(total: number | null, available: number | null): number | null {
  return total === null || available === null ? null : 100 * (total - available) / total;
}

function evaluate(percent: number | null): HealthStatus {
  if (percent === null) return 'Unknown';
  if (percent >= 95) return 'Critical';
  return percent >= 85 ? 'Warning' : 'Healthy';
}

export function worstHealth(statuses: HealthStatus[]): HealthStatus {
  return statuses.reduce((worst, status) => priority.indexOf(status) > priority.indexOf(worst) ? status : worst,
    statuses[0] ?? 'Unknown');
}

type HostRow = {
  administrative_test_capability: boolean | null;
  executors: import('./executors.js').Matrix;
  id: string; name: string; hostname: string; agent_version: string;
  last_seen_at: Date | null; enabled: boolean; online: boolean; heartbeat_fresh: boolean; observed_at: Date | null; current: boolean;
  cpu_percent: number | null; memory_total: string | null; memory_available: string | null;
  disk_info: Disk[] | null; project_host: boolean;
  codex: unknown; health_age_ms: unknown; read_at: Date;
  test_probe: unknown; test_received_at: string | null; test_agent_version: string | null; last_test: unknown;
  execution_readiness: unknown; execution_received_at: string | null; execution_agent_version: string | null;
};

export async function readHostHealth(client: Client, projectId?: string, onlyProject = false, observedAt?: Date) {
  const { rows } = await client.query<HostRow>(`
    WITH observation AS (SELECT COALESCE($3::timestamptz, statement_timestamp()) AS at)
    SELECT a.id, a.name, a.hostname, a.agent_version, a.executors, a.enabled, a.last_seen_at,
      (to_jsonb(a)->>'administrative_test_capability')::boolean AS administrative_test_capability,
      COALESCE(a.enabled AND a.last_seen_at > observation.at - interval '30 seconds', false) AS online,
      COALESCE(a.last_seen_at > observation.at - interval '30 seconds', false) AS heartbeat_fresh,
      h.observed_at, h.cpu_percent, h.memory_total, h.memory_available, h.disk_info,
      h.system_info->'test_probe' AS test_probe, h.system_info->>'test_received_at' AS test_received_at,
      h.system_info->>'test_agent_version' AS test_agent_version, h.system_info->'last_test' AS last_test,
      h.system_info->'execution_readiness' AS execution_readiness,
      h.system_info->>'execution_received_at' AS execution_received_at,
      h.system_info->>'execution_agent_version' AS execution_agent_version,
      h.system_info->'codex' AS codex, h.system_info->'health_age_ms' AS health_age_ms, observation.at AS read_at,
      COALESCE(a.enabled AND a.last_seen_at > observation.at - interval '30 seconds'
        AND h.observed_at > observation.at - interval '30 seconds' AND h.observed_at <= observation.at
        AND h.system_info->>'agent_version' = a.agent_version, false) AS current,
      EXISTS (SELECT 1 FROM public.workspaces w WHERE w.project_id = $1 AND w.agent_id = a.id) AS project_host
    FROM public.agents a CROSS JOIN observation
    LEFT JOIN public.agent_health h ON h.agent_id = a.id
    WHERE NOT $2::boolean OR EXISTS (SELECT 1 FROM public.workspaces w WHERE w.project_id = $1 AND w.agent_id = a.id)
    ORDER BY a.name, a.hostname, a.id`,
  [projectId ?? null, onlyProject, observedAt ?? null]);
  return rows.map(({ current, cpu_percent, memory_total, memory_available, disk_info, codex, health_age_ms, read_at, test_probe, test_received_at, test_agent_version, last_test, execution_readiness, execution_received_at, execution_agent_version, ...host }) => {
    const cpu = current ? cpu_percent : null;
    const memory = capacity(memory_total === null || !current ? null : Number(memory_total),
      memory_available === null || !current ? null : Number(memory_available));
    const disks = current ? disk_info ?? [] : [];
    const missing_disks = targets.filter(target => !disks.some(disk => disk.targets.includes(target)));
    const status = worstHealth([
      evaluate(cpu), evaluate(utilization(memory.total, memory.available)),
      ...disks.map(disk => evaluate(utilization(disk.total, disk.available))),
      ...missing_disks.map(() => 'Unknown' as const),
    ]);
    const receivedAt = current && host.observed_at && typeof health_age_ms === 'number' && health_age_ms >= 0 &&
      health_age_ms < 20_000 ? new Date(+host.observed_at + health_age_ms) : null;
    const readiness = readExecutionReadiness(execution_readiness, execution_received_at ? new Date(execution_received_at) : null,
      read_at, host.online && execution_agent_version === host.agent_version);
    const bundle = readTestProbe(test_probe, test_received_at ? new Date(test_received_at) : null, read_at,
      host.online && test_agent_version === host.agent_version);
    const last = parseLastTest(last_test);
    return { ...host, executors: capabilities.safeParse(host.executors).data ?? [], current, cpu_percent: cpu, memory, disks, missing_disks, status,
      codex_readiness: readCodex(codex, receivedAt, read_at),
      execution_readiness: { status: readiness.length || bundle ? 'Observed' as const : 'Unknown' as const, profiles: readiness,
        ...(bundle && { test_bundle: bundle }), ...(last && Date.parse(last.finished_at) <= +read_at && { last_test: last }) } };
  });
}

async function readBackupCompletedAt(): Promise<string | null> {
  try {
    const file = await open('/var/lib/roadmapper/backup-status.json',
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.uid !== 0 || info.nlink !== 1 || (info.mode & 0o777) !== 0o640 ||
          info.size > 256) return null;
      const { format, completed_at } = record(JSON.parse(await file.readFile('utf8')));
      if (format !== 1 || typeof completed_at !== 'string' ||
          !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(completed_at)) return null;
      const time = new Date(completed_at);
      if (!Number.isFinite(+time) || +time > Date.now() ||
          time.toISOString().replace('.000Z', 'Z') !== completed_at) return null;
      return completed_at;
    } finally {
      await file.close();
    }
  } catch {
    return null;
  }
}

export async function storagePaths(client: Client, agent: string, health: unknown) {
  if (!Object.hasOwn(record(health), 'storage')) return undefined;
  const { rows } = await client.query<{ working_directory: string }>(
    `SELECT DISTINCT working_directory FROM public.workspaces
     WHERE agent_id = $1 AND length(working_directory) <= 2048 ORDER BY working_directory LIMIT 20`, [agent]);
  return rows.map(row => row.working_directory);
}

async function projectStorage(client: Client, project: string) {
  const { rows: [stored] } = await client.query<{ stdout: string; stderr: string; results: string; live: string }>(
    `SELECT COALESCE(sum(octet_length(stdout)), 0)::text AS stdout,
       COALESCE(sum(octet_length(stderr)), 0)::text AS stderr,
       COALESCE(sum(octet_length(result)), 0)::text AS results,
       COALESCE((SELECT sum(octet_length(o.content)) FROM public.job_outputs o
         JOIN public.jobs j ON j.id = o.job_id WHERE j.project_id = $1), 0)::text AS live
     FROM public.jobs WHERE project_id = $1`, [project]);
  const { rows: paths } = await client.query<{
    agent_id: string; path: string; workspace_bytes: unknown; spool_bytes: unknown;
  }>(
    `SELECT DISTINCT w.agent_id, w.working_directory AS path,
       h.system_info->'storage'->'workspaces'->w.working_directory AS workspace_bytes,
       h.system_info->'storage'->'spool_bytes' AS spool_bytes
     FROM public.workspaces w JOIN public.agents a ON a.id = w.agent_id
     LEFT JOIN public.agent_health h ON h.agent_id = a.id AND a.enabled
       AND a.last_seen_at > statement_timestamp() - interval '30 seconds'
       AND h.observed_at > statement_timestamp() - interval '30 seconds'
       AND h.observed_at <= statement_timestamp() AND h.system_info->>'agent_version' = a.agent_version
     WHERE w.project_id = $1 ORDER BY w.agent_id, w.working_directory`, [project]);
  return {
    stored,
    paths: paths.map(row => ({ ...row, workspace_bytes: bytes(row.workspace_bytes), spool_bytes: bytes(row.spool_bytes) })),
  };
}

export function getSystemHealth(projectId?: string) {
  return withDatabase(2000, async client => {
    const [rows, last_backup_completed_at] = await Promise.all([readHostHealth(client, projectId), readBackupCompletedAt()]);
    return {
      status: worstHealth(rows.map(host => host.status)),
      project_status: projectId ? worstHealth(rows.filter(host => host.project_host).map(host => host.status)) : null,
      hosts: rows,
      last_backup_completed_at,
      project_storage: projectId ? await projectStorage(client, projectId) : null,
    };
  });
}
