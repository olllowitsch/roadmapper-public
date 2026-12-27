import { randomUUID } from 'node:crypto';
import type { Client } from 'pg';
import { z } from 'zod';
import { codexEffort, codexModel } from './codex-identity.js';
import { aiExecutor, capabilities, hasExecutorContract, matchingCapability, provider, unsupportedOllamaEffort, type Matrix, type Needs } from './executors.js';
import { assignedModelIssue } from './ai-profiles.js';
import { lastCodexWindows, lockQuotaSource, readCodexObservation, readWeeklyReservePercent } from './quota.js';
import { requireWritableProject, validateId, withLockedProject } from './projects.js';
import { ProjectError } from './project-error.js';

export class ProviderPause extends ProjectError {}

const amount = z.int().nonnegative();
const percent = z.int().min(0).max(100);
const profile = z.strictObject({
  executor: aiExecutor, provider, model: codexModel.nullable(), reasoning_effort: codexEffort.nullable(),
  data_approved: z.boolean(), quality: percent, reserve_percent: percent, unknown: z.enum(['block', 'allow']),
  billing: z.enum(['included', 'local', 'api']), max_api_microusd: amount,
}).refine(p => p.provider !== null, 'Choose a named provider. CLI defaults cannot authorize data transfer.')
  .refine(p => p.billing === 'api' || p.max_api_microusd === 0)
  .refine(p => p.executor !== 'ollama' || p.billing === 'local' && !!p.model &&
    /^(local|remote)-[a-f0-9]{24}$/.test(p.provider ?? ''))
  .refine(p => p.executor !== 'claude' || p.provider === 'anthropic' && p.billing === 'included')
  .refine(p => p.executor !== 'codex' || p.billing === 'included' && p.provider === 'openai');
const rolePolicy = z.strictObject({
  min_quality: percent, required_features: z.array(z.enum(['confirmation','commands','turns','context','resume','extended'])).max(6),
  profiles: z.array(profile).max(16),
}).refine(r => r.profiles.every((p, i) => !i || p.provider && p.model) &&
  new Set(r.profiles.map(p => p.provider)).size === r.profiles.length,
  'Use distinct providers and name each fallback provider and model.');
export const providerPolicy = z.strictObject({
  confirmed_claude_reset: z.uuid().optional(),
  agent_id: z.uuid(), CODE: rolePolicy, REVIEW: rolePolicy,
  limits: z.strictObject({ tokens: amount.nullable(), seconds: amount.nullable(), api_microusd: amount,
    local_min_memory_bytes: amount.positive(), local_max_cpu_percent: percent }),
});
type Policy = z.infer<typeof providerPolicy>;
type Profile = z.infer<typeof profile>;
export type Selection = Pick<Profile, 'executor' | 'provider' | 'model' | 'reasoning_effort'>;
export type Approval = { id: string; at: string; policy: Policy };
type Role = 'CODE' | 'REVIEW';
type Reading = Matrix[number]['quota_reading'];
type Host = { executors: unknown; online: boolean; observed_at: Date | null; cpu_percent: number | null;
  memory_available: string | null; current: boolean };

export function saveProviderPolicy(project: string, input: unknown) {
  validateId(project, 'project');
  const parsed = z.strictObject({ previous: z.uuid().nullable(), policy: providerPolicy.nullable() }).safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new ProjectError(400, 'Invalid provider policy · ' + issue.path.join('.') + ' · ' + issue.message);
  }
  const { previous, policy } = parsed.data;
  return withLockedProject(project, async (client, state) => {
    requireWritableProject(state);
    if (!await hasExecutorContract(client)) throw new ProjectError(409, 'Provider policy requires schema 060.');
    if (previous !== (state.ai_profiles?.provider_policy?.id ?? null))
      throw new ProjectError(409, 'Provider policy changed. Reload before approving.');
    if (policy && (!(await client.query(`SELECT 1 FROM public.workspaces w JOIN public.agents a ON a.id=w.agent_id
      WHERE w.project_id=$1 AND w.primary_workspace AND a.enabled AND a.id=$2 FOR SHARE OF a,w`,
    [project, policy.agent_id])).rowCount || state.quota_source && state.quota_source !== policy.agent_id))
      throw new ProjectError(409, 'Use the primary workspace agent and the same weekly quota source.');
    const approval = policy && { id: randomUUID(), at: new Date().toISOString(), policy };
    // Never let an outstanding order inherit new permissions (even after disable/re-enable).
    await client.query(`UPDATE public.projects SET ai_profiles=(coalesce(ai_profiles,'{}') - 'provider_policy') || $2::jsonb
      WHERE id=$1`, [project, approval ? { provider_policy: approval } : {}]);
    return { approval };
  });
}

// The authenticated agent and the exact installed route identify one account slot.
// Neither a login identifier nor a selectable account is part of an order.
export function windowStatus(reading: Reading, now: number, reserve: number, weekly: number | null, received?: number) {
  const queried = reading ? Date.parse(reading.queried_at) : NaN;
  const observed = Math.min(queried, received ?? queried);
  const windows = (reading?.windows ?? []).map(w => {
    const floor = w.minutes === 10080 && weekly !== null ? Math.max(weekly, reserve) : reserve;
    const reset = (w.resets_at ?? 0) * 1000;
    const valid = reset > Math.max(queried, now) && reset <= Math.min(observed, now) + w.minutes * 60_000;
    return { ...w, reserve_percent: floor, valid, remaining_percent: 100 - w.used_percent };
  });
  const weeks = windows.filter(w => w.minutes === 10080);
  const expires = observed + 600_000;
  const unavailable = !reading || reading.status !== 'ok' || queried > now + 60_000 || !Number.isFinite(observed);
  const stale = expires <= now;
  const exhausted = !unavailable && windows.some(w => (w.valid || !stale && w.resets_at === null) &&
    w.used_percent >= 100 - w.reserve_percent);
  const reason = exhausted ? 'Reserve reached' : unavailable ? 'Measurement unavailable' : stale ? 'Measurement stale' :
    !windows.length || windows.some(w => !w.valid) || weekly !== null && weeks.length !== 1
      ? 'Missing, ambiguous or expired window' : null;
  return { status: exhausted ? 'blocked' : reason ? 'unknown' : 'available', reason,
    queried_at: reading?.queried_at ?? null, valid_until: unavailable ? null :
      new Date(Math.min(expires, ...windows.map(w => w.resets_at ? w.resets_at * 1000 : expires))).toISOString(), windows };
}

// A cost reservation is the agent-enforced upper bound, never a price inferred
// from tokens. Keep it after launch, even on failure or a lost receipt.
async function consumption(client: Client, project: string, exclude?: string) {
  const { rows: [row] } = await client.query<{
    tokens: string; seconds: string; api_microusd: string; tokens_incomplete: boolean; time_incomplete: boolean;
  }>(`SELECT coalesce(sum((token_usage->>'known')::numeric),0)::text AS tokens,
      coalesce(bool_or(started_at IS NOT NULL AND (token_usage->>'complete' IS DISTINCT FROM 'true'
        OR token_usage->>'history_lost'='true')),false) AS tokens_incomplete,
      coalesce(sum(greatest(0,extract(epoch FROM coalesce(finished_at,clock_timestamp())-started_at))),0)::text AS seconds,
      coalesce(bool_or(launch_id IS NOT NULL AND finished_at IS NOT NULL AND started_at IS NULL
        AND failure='execution_interrupted'),false) AS time_incomplete,
      coalesce(sum((coalesce(ai_profile->'routing',review_binding->'routing')->>'api_microusd')::numeric)
        FILTER (WHERE launch_id IS NOT NULL OR status IN ('queued','running')),0)::text AS api_microusd
    FROM public.jobs WHERE project_id=$1 AND job_type IN ('CODE','REVIEW') AND NOT imported_history
      AND id IS DISTINCT FROM $2::uuid`, [project, exclude ?? null]);
  return row;
}

async function observations(client: Client, agent: string, applyWeeklyReserve = true) {
  const { rows: [host] } = await client.query<Host>(`SELECT a.executors,
    a.last_seen_at>clock_timestamp()-interval '30 seconds' AS online, h.observed_at, h.memory_available, h.cpu_percent,
    h.observed_at>clock_timestamp()-interval '30 seconds' AND h.observed_at<=clock_timestamp()
      AND h.system_info->>'agent_version'=a.agent_version AS current
    FROM public.agents a LEFT JOIN public.agent_health h ON h.agent_id=a.id WHERE a.id=$1 AND a.enabled FOR SHARE OF a`, [agent]);
  await lockQuotaSource(client, agent);
  const weekly = applyWeeklyReserve ? await readWeeklyReservePercent(client) : 0;
  const source = await readCodexObservation(client, agent);
  const previous = source?.queried_at && !source.windows.length ? await lastCodexWindows(client, agent) : undefined;
  const matrix = capabilities.safeParse(host?.executors).data ?? [];
  const { rows: [claude] } = await client.query<{ id: string; finished_at: Date; exhausted: boolean }>(
    `SELECT id, finished_at, status='failed' AND substring(stderr for length($2::bytea))=$2 AS exhausted
      FROM public.jobs WHERE assigned_agent_id=$1 AND executor='claude' AND NOT imported_history
        AND (status='completed' OR status='failed' AND substring(stderr for length($2::bytea))=$2)
      ORDER BY finished_at DESC,id DESC LIMIT 1`, [agent, Buffer.from('Claude Code · usage_limit\n')]);
  const now = Date.now();
  function observe(p: Pick<Profile, 'executor' | 'provider' | 'reserve_percent'>, confirmedReset?: string) {
    const cap = matrix.find(c => c.executor === p.executor && c.provider === p.provider);
    const codex = p.executor === 'codex' && (!p.provider || p.provider === 'openai');
    const local = cap?.billing?.kind === 'local';
    const reading = codex && source?.queried_at && source.status
      ? { queried_at: new Date(source.queried_at).toISOString(), status: source.status,
          windows: source.windows as NonNullable<Reading>['windows'] }
      : cap?.quota_reading;
    let result = windowStatus(reading, now, p.reserve_percent, codex ? weekly : null,
      codex && source?.received_at ? +source.received_at : undefined);
    if (codex && previous?.queried_at) {
      const last = windowStatus({ status: 'ok', queried_at: new Date(previous.queried_at).toISOString(),
        windows: previous.windows as NonNullable<Reading>['windows'] }, now, p.reserve_percent, weekly,
        previous.received_at ? +previous.received_at : undefined);
      if (last.status === 'blocked') result = { ...last, reason: 'Reserve reached · latest measurement unavailable' };
    }
    const unavailable = !host?.online || !cap;
    const limit = p.executor === 'claude' && claude?.exhausted && confirmedReset !== claude.id &&
      !(result.status === 'available' && result.queried_at && Date.parse(result.queried_at) > +claude.finished_at);
    return { executor: p.executor, provider: p.provider, agent_id: agent,
      source: local ? 'Agent health' : codex ? 'Codex account/rateLimits/read · codex' :
        cap?.quota === 'windows' ? 'Executor quota_reading' : 'No quota interface',
      reserve_percent: p.reserve_percent, ...result,
      ...(local && { status: host.current && host.memory_available !== null && host.cpu_percent !== null ? 'local' : 'unknown',
        reason: host.current ? null : 'Host health stale or missing', queried_at: host.observed_at?.toISOString() ?? null,
        valid_until: host.observed_at ? new Date(+host.observed_at + 30_000).toISOString() : null,
        memory_available: host.current ? host.memory_available : null, cpu_percent: host.current ? host.cpu_percent : null }),
      ...(cap?.ollama && { ollama: cap.ollama }),
      ...(cap?.ollama && cap.ollama.status !== 'ready' && { status: 'blocked', reason: 'Ollama · ' + cap.ollama.status }),
      ...(limit && { status: 'blocked', source: 'Claude Code · usage_limit', limit_id: claude.id,
        queried_at: claude.finished_at.toISOString(), valid_until: null, reason: 'Limit reported. Confirm reset before reuse.' }),
      ...(unavailable && !limit && { status: 'unknown', reason: 'Agent offline or route unavailable' }) };
  }
  return { matrix, host, observe };
}

export async function providerStatus(client: Client, project: string, agent: string, approval?: Approval) {
  const { matrix, observe } = await observations(client, agent);
  const used = await consumption(client, project);
  const assigned = approval?.policy.agent_id === agent ? approval.policy : undefined;
  const roles = (['CODE','REVIEW'] as const).flatMap(role => (assigned?.[role].profiles ?? [])
    .map(p => ({ role, model: p.model, unknown: p.unknown, ...observe(p, assigned?.confirmed_claude_reset) })));
  const others = matrix.filter(c => !roles.some(p => p.executor === c.executor && p.provider === c.provider))
    .map(c => observe({ ...c, reserve_percent: 0 }));
  return { approval: approval ?? null, used, sources: [...roles, ...others] };
}

const select = ({ executor, provider, model, reasoning_effort }: Selection) => ({ executor, provider, model, reasoning_effort });
const matches = (p: Selection, s: Selection) => p.executor === s.executor && p.provider === s.provider &&
  p.model === s.model && p.reasoning_effort === s.reasoning_effort;
type Options = { project: string; agent: string; role: Role; requested: Selection; needs: Needs; pinned: boolean;
  guarded: boolean; job?: string };

// Caller owns the project row. Preview, enqueue and pre-launch use identical
// eligibility rules. Once an ID exists only its exact immutable route is tested.
export async function chooseProvider(client: Client, approval: Approval, options: Options) {
  const { project, agent, role, requested, needs, guarded, job } = options;
  const { policy } = approval;
  const rule = policy[role];
  if (agent !== policy.agent_id || !rule.profiles.some(p => matches(p, requested)))
    throw new ProjectError(409, role + ' · Agent or requested profile is outside the approved provider policy.');
  const { matrix, host, observe } = await observations(client, agent);
  if (requested.executor === 'ollama' &&
      unsupportedOllamaEffort(matrix.find(c => c.executor === 'ollama' && c.provider === requested.provider), requested))
    throw new ProviderPause(409, 'Ollama reasoning effort is unsupported for the pinned model.');
  const used = await consumption(client, project, job);
  const limits = policy.limits;

  async function ineligible(p: Profile, cap: Matrix[number] | undefined, api: number, measurement: ReturnType<typeof observe>) {
    if (!p.data_approved) return 'Project data not approved';
    if (p.quality < rule.min_quality) return 'Quality below minimum';
    if (measurement.ollama && measurement.ollama.status !== 'ready') return measurement.reason;
    if (p.executor === 'ollama' &&
        unsupportedOllamaEffort(matrix.find(c => c.executor === p.executor && c.provider === p.provider), p))
      return 'Ollama reasoning effort is unsupported for the pinned model';
    if (!host?.online || !cap || rule.required_features.some(f => !cap.features.includes(f)))
      return 'Missing capability, model or agent readiness';
    const billing = cap.billing?.kind ?? (['codex','claude'].includes(p.executor) ? 'included' : null);
    if (p.billing !== billing) return 'Unconfirmed billing mode';
    if (api > p.max_api_microusd || BigInt(used.api_microusd) + BigInt(api) > BigInt(limits.api_microusd))
      return 'API cost ceiling exceeded';
    if (limits.tokens !== null && (cap.tokens !== 'events' || used.tokens_incomplete || BigInt(used.tokens) >= BigInt(limits.tokens)))
      return 'Token limit reached or usage incomplete';
    if (limits.seconds !== null && (used.time_incomplete || Number(used.seconds) >= limits.seconds))
      return 'Time limit reached or usage incomplete';
    if (p.billing === 'local' && (!host.current || !host.memory_available || host.cpu_percent === null ||
        Number(host.memory_available) < limits.local_min_memory_bytes || host.cpu_percent > limits.local_max_cpu_percent))
      return 'Local resources unavailable or insufficient';
    if (measurement.status === 'blocked' || measurement.status === 'unknown' &&
        (p.unknown === 'block' || guarded && p.executor === 'codex'))
      return measurement.reason ?? 'Quota unavailable';
    return assignedModelIssue(client, agent, p, true);
  }

  const attempts = [];
  const candidates = options.pinned || !matches(rule.profiles[0], requested)
    ? rule.profiles.filter(p => matches(p, requested)) : rule.profiles;
  for (const p of candidates) {
    const cap = matchingCapability(matrix, p, matches(p, requested) ? needs : { ...needs, persistent: false, extended: false });
    const measurement = observe(p, policy.confirmed_claude_reset);
    const api = cap?.billing?.kind === 'api' ? cap.billing.max_microusd : 0;
    const reason = await ineligible(p, cap, api, measurement);
    attempts.push({ ...select(p), measurement, api_microusd: api, max_api_microusd: p.max_api_microusd,
      data_approved: p.data_approved, quality: p.quality, unknown: p.unknown, reason: reason ?? null });
    if (!reason) return { ...select(p), routing: { approval: approval.id, requested: select(requested),
      switched: !matches(p, requested), attempts, api_microusd: api, billing: p.billing, used, limits,
      approved_at: approval.at, required_features: rule.required_features, min_quality: rule.min_quality, quality: p.quality, unknown: p.unknown, data_approved: p.data_approved } };
  }
  throw new ProviderPause(409, role + ' paused · ' + attempts
    .map(a => a.executor + '/' + (a.provider ?? 'default') + ' · ' + a.reason).join(' · '));
}

export type Routing = Awaited<ReturnType<typeof chooseProvider>>['routing'];

// Projects without switching retain their existing handling of missing data.
// A positive exhaustion signal or a newly advertised paid route is never an
// implicit authorization. Only an approved CODE/REVIEW policy can reserve API cost.
export async function fixedProviderIssue(client: Client, agent: string, selected: Pick<Selection, 'executor' | 'provider'>) {
  const { matrix, observe } = await observations(client, agent, false);
  const cap = matrix.find(c => c.executor === selected.executor && c.provider === selected.provider);
  if (cap?.billing?.kind === 'api') return 'An explicit provider policy and API ceiling are required.';
  const current = observe({ ...selected, reserve_percent: 0 });
  if (current.status === 'blocked') return selected.executor + ' · ' + current.reason;
}

// Called under the same project/agent locks as dispatch. A replay of an
// already authorized launch must never create a second reservation.
export async function providerIssue(client: Client, job: string) {
  const { rows: [j] } = await client.query(`SELECT j.job_type, j.project_id, j.assigned_agent_id, j.codex_profile,
      j.executor, j.model, j.reasoning_effort, j.ai_profile->>'provider' AS provider,
      coalesce(j.ai_profile->'routing', j.review_binding->'routing') AS receipt,
      p.ai_profiles->'provider_policy' AS approval, p.quota_source IS NOT NULL AS guarded
    FROM public.jobs j JOIN public.projects p ON p.id=j.project_id WHERE j.id=$1`, [job]);
  if (!j.approval && !j.receipt) return fixedProviderIssue(client, j.assigned_agent_id, j);
  if (!j.receipt || j.receipt.approval !== j.approval?.id) return 'Provider approval changed before launch.';
  try {
    const current = await chooseProvider(client, j.approval, { project: j.project_id, agent: j.assigned_agent_id,
      role: j.job_type, requested: j, pinned: true, job, guarded: j.guarded,
      needs: { job_type: j.job_type, profile: j.codex_profile } });
    if (current.routing.api_microusd !== j.receipt.api_microusd) return 'Approved API cost changed before launch.';
  } catch (error) {
    if (error instanceof ProjectError) return error.message;
    throw error;
  }
}
