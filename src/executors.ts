import { assignmentDigest } from './assignment-delivery.js';
import { executionDiagnostic, isExecutionProblem, storedExecutionProblem } from './execution-readiness.js';
import type { Client } from 'pg';
import { ollamaFailure, ollamaProvider, ollamaReading } from './ollama.js';
import { z } from 'zod';
import { codexModel, codexEffort } from './codex-identity.js';
import { ProjectError } from './project-error.js';

const identifier = z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/).refine(id => !id.startsWith('sk-'));
export const provider = identifier.nullable();
const role = z.enum(['CODE', 'REVIEW', 'HELPER', 'VALIDATE']);
const profile = z.enum(['restricted', 'isolated-tests', 'development', 'development-db', 'development-review', 'administrative-review']);
// Shell and sandbox profile names are reserved and cannot select an AI adapter.
export const aiExecutor = identifier.refine(id => id !== 'shell' && !profile.safeParse(id).success);
const reading = z.strictObject({
  queried_at: z.iso.datetime({ precision: 3 }), status: z.enum(['ok', 'error']),
  windows: z.array(z.strictObject({ slot: z.enum(['primary', 'secondary']), minutes: z.int().positive().max(2147483647),
    used_percent: z.number().min(0).max(100), resets_at: z.int().positive().max(253402300799).nullable() })).max(2),
}).refine(r => (r.status === 'ok' || !r.windows.length) && new Set(r.windows.map(w => w.slot)).size === r.windows.length);
export const claudeBlocker = z.enum(['approval_required', 'private_home_required', 'cli_missing', 'cli_mismatch',
  'sandbox_unavailable', 'login_required', 'account_unsupported']);
const capability = z.strictObject({
  ollama: ollamaReading.optional(),
  billing: z.union([z.strictObject({ kind: z.literal('local') }),
    z.strictObject({ kind: z.literal('api'), max_microusd: z.int().positive() })]).optional(),
  status: z.union([z.literal('ready'), claudeBlocker]).optional(),
  validate_private: z.literal(true).optional(),
  validate_version: z.int().positive().optional(),
  version: z.literal(1), executor: aiExecutor, provider, roles: z.array(role).min(1).max(4),
  profiles: z.array(profile).max(6),
  features: z.array(z.enum(['live', 'cancel', 'fresh', 'resume', 'extended', 'review_snapshot',
    'model', 'reasoning', 'confirmation', 'planner', 'commands', 'turns', 'context', 'catalog'])).max(14),
  tokens: z.enum(['events', 'unknown']), quota: z.enum(['windows', 'unknown']), quota_reading: reading.optional(),
  models: z.array(z.strictObject({ model: codexModel, efforts: z.array(codexEffort).max(8) })).max(256).nullable(),
}).refine(c => c.quota === 'windows' || !c.quota_reading)
  .refine(c => {
    if (c.executor !== 'ollama') return !c.ollama;
    const p = c.ollama?.profile;
    const efforts = c.models?.[0]?.efforts ?? [];
    const reasoning = c.features.includes('reasoning');
    return !!c.ollama && c.billing?.kind === 'local' && c.roles.every(r => r === 'CODE' || r === 'HELPER') &&
      c.profiles.every(s => s === 'restricted' || s === 'isolated-tests') &&
      c.features.every(f => ['fresh','live','cancel','model','reasoning'].includes(f)) &&
      (p ? c.provider === ollamaProvider(p) && c.models?.length === 1 && c.models[0].model === p.model &&
        reasoning === (efforts.length > 0) && new Set(efforts).size === efforts.length &&
        (!reasoning || c.ollama.status === 'ready' && c.ollama.version === '0.40.25') &&
        (c.ollama.status !== 'ready' || !p.default_reasoning_effort || efforts.includes(p.default_reasoning_effort))
        : c.ollama.status === 'approval_required' && c.provider === 'unconfigured' && !reasoning && c.models?.length === 0);
  })
  .refine(c => !c.billing || !['claude','codex'].includes(c.executor))
  .refine(c => c.billing?.kind !== 'local' || c.quota === 'unknown')
  .refine(c => c.executor === 'claude' ? c.provider === 'anthropic' && !!c.status : !c.status)
  .refine(c => c.executor === 'codex' || (c.provider !== null && !c.features.includes('catalog')));
export const capabilities = z.array(capability).max(16).refine(items =>
  new Set(items.map(item => JSON.stringify([item.executor, item.provider]))).size === items.length);
export type Matrix = z.infer<typeof capabilities>;

export const binding = z.strictObject({
  validation_sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  max_api_microusd: z.int().positive().optional(),
  version: z.literal(1), executor: aiExecutor, provider, agent_id: z.uuid(), job_type: role,
  model: codexModel.nullable(), reasoning_effort: codexEffort.nullable(), profile: profile.nullable(),
  resume_session_id: z.uuid().nullable(), session_key: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
  candidate: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64}):(?:[a-f0-9]{40}|[a-f0-9]{64})$/).nullable(),
}).refine(b => (b.job_type === 'VALIDATE') === !!b.validation_sha256);
export type Binding = z.infer<typeof binding>;
type Selection = { executor?: string; provider?: string | null; model: string | null; reasoning_effort: string | null };
export function route(values?: { executor?: string; provider?: string | null }) {
  return { executor: values?.executor ?? 'codex', provider: values?.provider ?? null };
}

export async function hasExecutorContract(client: Client) {
  return Boolean((await client.query('SELECT 1 FROM public.schema_migrations WHERE version=60')).rowCount);
}

export function jobProfile<T extends Selection & { version: number }>(profile: T, modern: boolean) {
  const selection = assignmentRoute(profile);
  if (!modern) requireLegacyRoute(selection);
  return profile;
}

function requireLegacyRoute(selection: ReturnType<typeof route>) {
  if (selection.executor !== 'codex' || selection.provider !== null)
    throw new ProjectError(409, 'Executor selection requires migration 060.');
}

// Project a route from the immutable assignment format. The start protocol
// is independent of that format, and a v1 snapshot can only name local Codex.
const profileRoute = z.discriminatedUnion('version', [
  z.object({ version: z.literal(1), executor: z.never().optional(), provider: z.never().optional() }),
  z.object({ version: z.literal(2), executor: aiExecutor, provider }),
]);

export function assignmentRoute(snapshot: unknown) {
  const parsed = profileRoute.safeParse(snapshot);
  if (!parsed.success) throw new ProjectError(409, 'Invalid executor profile binding.');
  const selection = route(parsed.data);
  if (selection.executor !== 'codex' && selection.provider === null)
    throw new ProjectError(409, 'Invalid executor profile binding.');
  return selection;
}

export async function matrixFor(client: Client, agent: string) {
  const { rows: [current] } = await client.query(
    `SELECT executors FROM public.agents WHERE id=$1 AND enabled AND last_seen_at > clock_timestamp()-interval '30 seconds' FOR SHARE`, [agent]);
  return capabilities.safeParse(current?.executors).data ?? [];
}

export type Needs = { privateCandidate?: boolean; job_type: string; profile?: string | null; persistent?: boolean; extended?: boolean;
  confirmation?: boolean; planner?: boolean; commands?: boolean };
export function matchingCapability(matrix: Matrix, values: Selection, needs: Needs) {
  const { executor, provider } = route(values);
  const c = matrix.find(c => c.executor === executor && c.provider === provider);
  if (!c || (executor === 'ollama' && (c.ollama?.status !== 'ready' || !values.model)) ||
      (executor === 'claude' && c.status !== 'ready') || !c.roles.some(r => r === needs.job_type) ||
      (needs.profile && !c.profiles.some(p => p === needs.profile)) ||
      !c.features.includes('live') || !c.features.includes('cancel') || !c.features.includes('fresh') ||
      (needs.job_type === 'VALIDATE' && (c.validate_version !== 1 || needs.privateCandidate && !c.validate_private || executor !== 'codex' || provider !== null ||
        needs.profile !== 'restricted' || needs.persistent || values.model != null || values.reasoning_effort != null)) ||
      (needs.job_type === 'REVIEW' && !c.features.includes('review_snapshot')) ||
      (needs.persistent && !c.features.includes('resume')) || (needs.extended && !c.features.includes('extended')) ||
      (needs.confirmation && !c.features.includes('confirmation')) ||
      (needs.planner && !c.features.includes('planner')) || (needs.commands && !c.features.includes('commands')) ||
      (values.model && !c.features.includes('model')) || (values.reasoning_effort && !c.features.includes('reasoning'))) return;
  // Codex has a separate, timestamped catalog for compatibility with older agents.
  if (executor !== 'codex' || c.models) {
    if ((values.model || values.reasoning_effort) && !c.models?.some(m =>
      m.model === values.model && (!values.reasoning_effort || m.efforts.some(e => e === values.reasoning_effort)))) return;
  }
  return c;
}

export function unsupportedOllamaEffort(local: Matrix[number] | undefined, values: Selection) {
  return local?.ollama?.status === 'ready' && values.model === local.ollama.profile?.model &&
    !!values.reasoning_effort && !local.models?.[0]?.efforts.some(e => e === values.reasoning_effort);
}

export async function requireCapability(client: Client, agent: string, values: Selection, needs: Needs) {
  const matrix = await matrixFor(client, agent);
  if (!matchingCapability(matrix, values, needs)) {
    if (values.executor === 'ollama') {
      const local = matrix.find(c => c.executor === 'ollama' && c.provider === values.provider);
      const state = local?.ollama?.status;
      throw new ProjectError(409, needs.job_type === 'REVIEW' ? 'Ollama REVIEW requires verified structured output. Choose a REVIEW-capable route.'
        : state !== 'ready' ? 'Ollama preflight · ' + (state ?? 'profile unavailable')
        : unsupportedOllamaEffort(local, values) ? 'Ollama reasoning effort is unsupported for the pinned model.'
        : 'Ollama requires the pinned model and a fresh job session in a restricted or isolated-tests workspace.');
    }
    if (values.executor === 'claude') {
      const state = matrix.find(c => c.executor === 'claude')?.status;
      if (state !== 'ready') throw new ProjectError(409, 'Claude Code preflight failed · ' + (state ?? 'not configured'));
    }
    throw new ProjectError(409, 'Assigned agent does not offer this executor, provider, model or required capability: ' +
      capabilityIssue(matrix, values, needs) + '.');
  }
}

// The concrete reason for a refused selection (M10.60). The order follows matchingCapability.
export function capabilityIssue(matrix: Matrix, values: Selection, needs: Needs) {
  const { executor, provider } = route(values);
  const name = executor + '/' + (provider ?? 'CLI default');
  const c = matrix.find(c => c.executor === executor && c.provider === provider);
  if (!c) return name + ' is not advertised by the assigned agent or the agent is offline';
  if (executor === 'claude' && c.status !== 'ready') return name + ' preflight is ' + (c.status ?? 'not configured');
  if (!c.roles.some(r => r === needs.job_type)) return name + ' does not offer ' + needs.job_type;
  if (needs.job_type === 'VALIDATE' && c.validate_version !== 1)
    return name + ' requires VALIDATE executor contract v1, advertised ' + (c.validate_version ?? 'none');
  if (needs.privateCandidate && !c.validate_private) return name + ' lacks private VALIDATE candidate support';
  if (needs.job_type === 'VALIDATE' && (executor !== 'codex' || provider !== null || needs.profile !== 'restricted' ||
      needs.persistent || values.model != null || values.reasoning_effort != null))
    return 'VALIDATE v1 requires restricted Codex with CLI defaults and a fresh session';
  if (needs.profile && !c.profiles.some(p => p === needs.profile)) return name + ' does not support the execution profile ' + needs.profile;
  const features: string[] = c.features;
  const missing = ['live', 'cancel', 'fresh', ...(needs.job_type === 'REVIEW' ? ['review_snapshot'] : []),
    ...(needs.confirmation ? ['confirmation'] : []), ...(needs.planner ? ['planner'] : []), ...(needs.commands ? ['commands'] : [])]
    .filter(feature => !features.includes(feature));
  if (missing.length) return name + ' lacks ' + missing.join(', ');
  if (needs.persistent && !features.includes('resume'))
    return name + ' cannot resume sessions. Choose the session lifetime New session per job for ' + needs.job_type;
  if (needs.extended && !features.includes('extended'))
    return name + ' keeps a session for at most one checkpoint revision. Choose the session lifetime New session per job or Per checkpoint revision for ' + needs.job_type;
  if (values.model && !features.includes('model')) return name + ' does not accept a model selection';
  if (values.reasoning_effort && !features.includes('reasoning')) return name + ' does not accept a reasoning effort';
  if ((values.model || values.reasoning_effort) && (executor !== 'codex' || c.models)) {
    const model = c.models?.find(m => m.model === values.model);
    if (!model) return name + ' does not report model ' + (values.model ?? 'CLI default');
    if (values.reasoning_effort && !model.efforts.some(e => e === values.reasoning_effort))
      return name + ' does not report reasoning effort ' + values.reasoning_effort + ' for ' + model.model;
  }
  if (executor === 'ollama') return name + ' requires its verified local profile';
  return name + ' does not meet the required capability';
}

// The same projection is checked at reservation and again under the launch lock.
// A legacy row never authorizes an alternative adapter.
export async function executionBinding(client: Client, id: string, agent: string) {
  const { rows: [j] } = await client.query(
    `SELECT executor, assigned_agent_id AS agent_id, job_type, model, reasoning_effort, resume_session_id,
       to_jsonb(j)->'ai_profile' AS ai, to_jsonb(j)->>'codex_profile' AS profile,
       coalesce(to_jsonb(j)->'ai_profile'->'routing',to_jsonb(j)->'review_binding'->'routing') AS routing,
       to_jsonb(j)->'executor_contract_version' AS contract,
       definition_snapshot->'session_binding' AS session,
       CASE WHEN job_type='VALIDATE' THEN definition_snapshot END AS validation,
       coalesce(to_jsonb(j)->'review_binding'->'assignment'->>'candidate', definition_snapshot->>'expected_candidate') AS candidate,
       definition_snapshot ? 'package_execution' OR (definition_snapshot->'milestone_repeat' ? 'authorized_checks' OR definition_snapshot->'milestone_repeat' ? 'recovery') AS commands,
       definition_snapshot ? 'milestone_review_order' AS milestone, context_snapshot->0->>'roadmap_planning'='1' AS planner
     FROM public.jobs j WHERE id=$1 AND assigned_agent_id=$2`, [id, agent]);
  if (!j || j.executor === 'shell') return;
  if (j.contract === null && j.ai === null && j.executor === 'codex') return;
  const selectionRoute = assignmentRoute(j.ai);
  // Legacy snapshots could omit model fields recorded separately on the job.
  const values = j.contract === null && j.ai.version === 1
    ? { model: j.model, reasoning_effort: j.reasoning_effort, ...j.ai } : j.ai;
  if (j.executor !== selectionRoute.executor || j.model !== values.model || j.reasoning_effort !== values.reasoning_effort)
    throw new ProjectError(409, 'Invalid executor profile binding.');
  if (j.contract === null) {
    requireLegacyRoute(selectionRoute);
    return;
  }
  const selection = binding.safeParse({ version: j.contract, ...selectionRoute, agent_id: agent,
    ...(j.validation && { validation_sha256: assignmentDigest(JSON.stringify(j.validation)) }),
    ...(j.routing?.billing === 'api' && { max_api_microusd: j.routing.api_microusd }),
    job_type: j.job_type, profile: j.profile, model: j.model, reasoning_effort: j.reasoning_effort,
    resume_session_id: j.resume_session_id, session_key: j.session?.key ?? null, candidate: j.candidate });
  if (!selection.success || (j.resume_session_id && !j.session?.key)) throw new ProjectError(409, 'Invalid executor session binding.');
  const matrix = await matrixFor(client, agent);
  const cap = matchingCapability(matrix, selection.data, {
    job_type: j.job_type, profile: j.profile, privateCandidate: !!j.validation?.private_candidate, persistent: !!j.session?.key, extended: !!j.session?.scope && j.session.mode !== 'checkpoint',
    planner: j.planner, commands: j.commands, confirmation: !!j.ai.escalation || j.milestone,
  });
  if (!cap) {
    if (j.job_type === 'VALIDATE') throw new ProjectError(409, 'VALIDATE unavailable · ' +
      capabilityIssue(matrix, selection.data, { job_type: j.job_type, profile: j.profile, privateCandidate: !!j.validation?.private_candidate }));
    if (j.executor === 'ollama') {
      const local = matrix.find(c => c.executor === j.executor && c.provider === selection.data.provider);
      const status = local?.ollama?.status;
      if (status && status !== 'ready') throw new ProjectError(409, 'Ollama · ' + status + '\n');
      if (unsupportedOllamaEffort(local, selection.data))
        throw new ProjectError(409, 'Ollama · reasoning_unsupported\n');
    }
    const state = matrix.find(c => c.executor === 'claude')?.status;
    if (j.executor === 'claude' && state && state !== 'ready') throw new ProjectError(409, 'Claude Code · ' + state + '\n');
    throw new ProjectError(409, 'Executor capabilities changed before launch.');
  }
  if (j.resume_session_id && !(await client.query(
    `SELECT 1 FROM public.jobs s JOIN public.jobs j ON j.id=$1
      WHERE s.id::text=j.definition_snapshot->'session_binding'->>'source_job'
        AND (s.project_id,s.assigned_agent_id,s.workspace_id,s.job_type,s.executor,s.session_id) =
            (j.project_id,j.assigned_agent_id,j.workspace_id,j.job_type,j.executor,j.resume_session_id)
        AND s.ai_profile->>'provider' IS NOT DISTINCT FROM j.ai_profile->>'provider'
        AND s.definition_snapshot->'session_binding'->>'key'=j.definition_snapshot->'session_binding'->>'key'
        AND s.status='completed' AND NOT s.imported_history`, [id])).rowCount)
    throw new ProjectError(409, 'Session origin does not match the executor binding.');
  return { selection: selection.data, cap };
}

export const executorFailures = z.enum(['workspace_unavailable', 'sandbox_start_failed', 'execution_interrupted',
  'codex_session_unavailable', 'codex_profile_unsupported', 'codex_profile_external_tools',
  'codex_profile_conflict', 'codex_protocol_error', 'codex_model_unavailable']);

// Keep the legacy failure field for existing clients. The versioned projection
// does not attribute another adapter's protocol or process failures to Codex.
const reason = {
  workspace_unavailable: 'workspace_unavailable', sandbox_start_failed: 'sandbox_start_failed',
  execution_interrupted: 'interrupted', codex_session_unavailable: 'session_unavailable',
  codex_profile_unsupported: 'unsupported', codex_profile_external_tools: 'external_tools',
  codex_profile_conflict: 'profile_conflict', codex_protocol_error: 'protocol',
  codex_model_unavailable: 'model_unavailable',
} as const satisfies Record<z.infer<typeof executorFailures>, string>;

export function executorError(row: { status: string; failure: unknown; exit_code: number | null; executor?: string; diagnostic?: Buffer | null }) {
  if (row.status !== 'failed' && row.status !== 'cancelled') return null;
  const failure = executorFailures.safeParse(row.failure);
  // Only the supervisor writes this first line. Never expose a raw CLI error.
  const diagnostic = row.executor === 'claude' ? row.diagnostic?.toString('utf8')
    .match(/^Claude Code · ([a-z_]+)\n/)?.[1] : undefined;
  const claude = diagnostic && (claudeBlocker.safeParse(diagnostic).success ||
    ['sandbox_start_failed','usage_limit','model_unavailable','provider_unavailable','incomplete_result',
      'review_schema_missing','review_output_missing','review_output_invalid','review_output_ambiguous'].includes(diagnostic)) && diagnostic;
  const local = row.executor === 'ollama' && ollamaFailure.safeParse(
    row.diagnostic?.toString('utf8').match(/^Ollama · ([a-z_]+)\n/m)?.[1]).data;
  // M140.40: written only by the agent before a model start (any executor).
  const testEnvironment = failure.success && failure.data === 'workspace_unavailable' &&
    !!row.diagnostic?.toString('utf8').startsWith('Test environment · ') && 'test_environment_unavailable';
  const workspace = testEnvironment && row.exit_code === null &&
    row.diagnostic?.toString('utf8').match(/^Test environment · (?:not_ready: REVIEW )?([a-z_]+)(?: · |\n$)/)?.[1];
  const execution = isExecutionProblem(workspace) ? workspace : row.executor === 'codex' && row.status === 'failed' && row.exit_code === null
    ? storedExecutionProblem(row.diagnostic) : undefined;
  const code = row.status === 'cancelled' ? 'cancelled' : execution || local || claude || testEnvironment || (failure.success ? reason[failure.data]
    : row.exit_code !== null && row.exit_code !== 0 ? 'exit' : 'unknown');
  return { version: 1 as const, code, exit_code: row.exit_code, ...(execution && { preflight: executionDiagnostic(execution) }) };
}
