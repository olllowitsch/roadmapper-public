import { providerStatus, type Approval } from './provider-policy.js';
import { aiExecutor, provider, requireCapability, route, capabilities } from './executors.js';
import { createHash, randomUUID } from 'node:crypto';
import type { Client } from 'pg';
import { z } from 'zod';
import { codexModel as model, codexEffort as effort } from './codex-identity.js';
import { type Project, ProjectError, requireWritableProject, validateId, withLockedProject } from './projects.js';
import { canonicalJson } from './assignment-delivery.js';
import { withDatabase } from './database.js';

export const sessionMode = z.enum(['job', 'checkpoint', 'milestone', 'product_version', 'project']);
export type SessionMode = z.infer<typeof sessionMode>;
export const preferences = {
  executor: aiExecutor.optional(), provider: provider.optional(),
  model: model.nullable(), reasoning_effort: effort.nullable(), strategy: z.enum(['manual', 'coherent', 'focused']),
};
const overrides = z.object(preferences).partial();
const settings = z.strictObject({ job_type: z.enum(['CODE', 'REVIEW']), ...preferences });
type Defaults = Omit<z.infer<typeof settings>, 'job_type'>;
const target = { workspace_id: z.uuid().optional(), agent_id: z.uuid().optional() };
const escalationFields = { retry: z.int().positive(), model, reasoning_effort: effort };
export type Escalation = z.infer<z.ZodObject<typeof escalationFields>>;
export type EscalatedRetry = Omit<Escalation, 'model' | 'reasoning_effort'> & { reason: string };
const escalationSettings = z.union([
  z.strictObject({ job_type: z.literal('ESCALATION'), ...target, enabled: z.literal(false) }),
  z.strictObject({ job_type: z.literal('ESCALATION'), ...target, enabled: z.literal(true), ...escalationFields }),
]);
export type Profiles = Partial<Record<'CODE' | 'REVIEW', Defaults>> & {
  provider_policy?: Approval;
  checkpoints?: Record<string, Partial<Record<'CODE' | 'REVIEW', Defaults>>>;
  escalation?: Escalation & { enabled: boolean };
};
const initial: Defaults = { model: null, reasoning_effort: null, strategy: 'manual' };

export async function hasAI(client: Client) {
  return Boolean((await client.query('SELECT 1 FROM public.schema_migrations WHERE version=31')).rowCount);
}

const profileChange = z.union([settings.extend({
  ...target, revision_id: z.uuid().optional(), session_mode: sessionMode.optional(), reset_context: z.boolean().optional(),
}), escalationSettings]);
export const profileBatch = z.strictObject({
  workspace_id: z.uuid(), agent_id: z.uuid(), expected: z.string().length(64),
  changes: z.array(profileChange).min(1).max(3),
});
type Owner = Project & { ai_profiles?: Profiles | null };

function profileBinding(state: Owner) {
  const { CODE, REVIEW, escalation } = state.ai_profiles ?? {};
  return createHash('sha256').update(canonicalJson([state.id, CODE ?? null, REVIEW ?? null,
    escalation ?? null, state.session_modes ?? null])).digest('hex');
}

export function savePreferences(project: string, input: unknown) {
  validateId(project, 'project');
  const data = z.union([profileChange, profileBatch]).safeParse(input);
  if (!data.success) throw new ProjectError(400, 'Invalid AI project defaults.');
  const change = data.data;
  return withLockedProject(project, async (client, state) => {
    requireWritableProject(state);
    if (!await hasAI(client)) throw new ProjectError(409, 'Project defaults require migration 031.');
    if (!('changes' in change)) return saveProfile(client, state, change);
    if (change.expected !== profileBinding(state))
      throw new ProjectError(409, 'Project defaults changed. Reload AI defaults before saving.');
    const { workspace_id, agent_id, changes } = change;
    if (changes.some(item => item.agent_id || item.workspace_id || 'revision_id' in item) ||
        new Set(changes.map(item => item.job_type)).size !== changes.length)
      throw new ProjectError(400, 'Choose each project role only once.');
    const agent = await workspaceCatalog(client, project, workspace_id, true);
    if (agent.agent_id !== agent_id.toLowerCase()) throw new ProjectError(409, 'Workspace agent changed.');
    for (const role of ['CODE', 'REVIEW', 'ESCALATION']) {
      const item = changes.find(row => row.job_type === role);
      if (item) await saveProfile(client, state, { ...item, workspace_id, agent_id });
    }
    const { rows: [updated] } = await client.query<Owner>('SELECT * FROM public.projects WHERE id=$1', [project]);
    return { binding: profileBinding(updated) };
  });
}

async function saveProfile(client: Client, state: Owner, change: z.infer<typeof profileChange>) {
  const project = state.id;
  const { workspace_id, agent_id, ...input } = change;
  const update = (values: Profiles) => client.query(`UPDATE public.projects SET ai_profiles = COALESCE(ai_profiles, '{}') || $2::jsonb
    WHERE id=$1`, [project, values]);
  if (input.job_type === 'ESCALATION') {
    if (!('automatic_code_retries' in state)) throw new ProjectError(409, 'Model escalation requires migration 035.');
    if (!input.enabled) {
      const previous = state.ai_profiles?.escalation;
      if (previous) await update({ escalation: { ...previous, enabled: false } });
      return { enabled: false };
    }
    if (!(await client.query('SELECT 1 FROM public.schema_migrations WHERE version=38')).rowCount)
      throw new ProjectError(409, 'Model escalation requires migration 038 for start resolution.');
    const { job_type, ...values } = input;
    if (values.retry > Number(state.automatic_code_retries)) {
      throw new ProjectError(400, 'Escalation retry must be within the automatic CODE retry limit.');
    }
    const selected = route(state.ai_profiles?.CODE);
    if (selected.executor !== 'codex' || selected.provider) {
      const agent = await workspaceCatalog(client, project, workspace_id, true);
      if (agent_id && agent.agent_id !== agent_id.toLowerCase()) throw new ProjectError(409, 'Workspace agent changed.');
      await requireCapability(client, agent.agent_id, { ...values, ...selected }, { job_type: 'CODE', confirmation: true });
    }
    if (selected.executor === 'codex') await checkModelSelection(client, project, workspace_id, agent_id, values);
    await update({ escalation: values });
    return values;
  }
  const { job_type, session_mode, reset_context, revision_id, ...submitted } = input;
  const revision = revision_id?.toLowerCase();
  const previous = (revision ? state.ai_profiles?.checkpoints?.[revision]?.[job_type] : undefined) ?? state.ai_profiles?.[job_type];
  const values = submitted.executor === undefined && submitted.provider === undefined && previous?.executor
    ? { ...submitted, ...route(previous) } : submitted;
  if (revision) {
    if (session_mode || reset_context || !(await client.query('SELECT 1 FROM public.schema_migrations WHERE version=60')).rowCount ||
        !(await client.query(
      `SELECT 1 FROM public.checkpoint_revisions r JOIN public.checkpoint_versions cv ON cv.id=r.checkpoint_version_id
        JOIN public.project_versions pv ON pv.id=cv.project_version_id
        WHERE r.id=$1 AND pv.project_id=$2 AND pv.released_at IS NULL`, [revision, project])).rowCount)
      throw new ProjectError(409, 'Choose an unpublished revision. Session lifetime is a project setting.');
  }
  if (values.executor !== undefined || values.provider !== undefined) {
    if (!values.executor || (values.executor !== 'codex' && !values.provider) ||
        !(await client.query('SELECT 1 FROM public.schema_migrations WHERE version=60')).rowCount)
      throw new ProjectError(409, 'Choose an advertised executor and provider on schema 060.');
    const agent = await workspaceCatalog(client, project, workspace_id, true);
    if (agent_id && agent.agent_id !== agent_id.toLowerCase()) throw new ProjectError(409, 'Workspace agent changed.');
    const mode = session_mode ?? state.session_modes?.[job_type]?.mode ?? 'job';
    await requireCapability(client, agent.agent_id, values, { job_type, persistent: mode !== 'job',
      extended: !['job','checkpoint'].includes(mode) });
    Object.assign(values, route(values), { version: 2 });
  }
  if (route(values).executor === 'codex') await checkModelSelection(client, project, workspace_id, agent_id, values);
  if (session_mode || reset_context) {
    if (!state.session_modes) throw new ProjectError(409, 'Session settings require migration 039.');
    if (session_mode && !['job', 'checkpoint'].includes(session_mode) &&
        !(await client.query('SELECT 1 FROM public.schema_migrations WHERE version=40')).rowCount)
      throw new ProjectError(409, 'Extended session lifetimes require migration 040.');
    const previous = state.session_modes[job_type];
    const mode = session_mode ?? previous?.mode ?? 'job';
    if (reset_context || mode !== (previous?.mode ?? 'job')) {
      await client.query('UPDATE public.projects SET session_modes=session_modes || $2::jsonb WHERE id=$1',
        [project, { [job_type]: { mode, generation: randomUUID() } }]);
    }
  }
  if (revision) {
    const checkpoints = state.ai_profiles?.checkpoints ?? {};
    await update({ checkpoints: { ...checkpoints, [revision]: { ...checkpoints[revision], [job_type]: values } } });
  } else {
    await update({ [job_type]: values });
    // A following escalation must validate against the new CODE route.
    state.ai_profiles = { ...state.ai_profiles, [job_type]: values };
  }
  return values;
}

const catalog = z.array(z.strictObject({ model, efforts: z.array(z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/)).max(32) })).max(256);
export async function saveCatalog(client: Client, agent: string, input: unknown) {
  const result = catalog.nullable().safeParse(input);
  if (!result.success) throw new ProjectError(400, 'Invalid model catalog.');
  if (await hasAI(client)) await client.query(
    'UPDATE public.agents SET model_catalog=$2::jsonb, catalog_at=clock_timestamp() WHERE id=$1',
    [agent, JSON.stringify(result.data)]);
}

type ModelCatalog = {
  executors: unknown; agent_id: string; name: string; models: z.infer<typeof catalog> | null; catalog_at: Date | null; stale: boolean | null;
};

async function workspaceCatalog(client: Client, project: string, workspace: string | undefined, enabled: boolean) {
  const { rows: [agent] } = await client.query<ModelCatalog>(`SELECT a.id AS agent_id, a.name, a.executors,
      ${enabled ? "a.model_catalog AS models, a.catalog_at, a.catalog_at <= clock_timestamp() - interval '2 minutes' AS stale"
        : 'NULL AS models, NULL AS catalog_at, NULL AS stale'}
      FROM public.workspaces w JOIN public.agents a ON a.id=w.agent_id AND a.enabled
      WHERE w.project_id=$1 AND (w.id=$2 OR ($2 IS NULL AND w.primary_workspace))`, [project, workspace ?? null]);
  if (!agent) throw new ProjectError(404, 'Workspace with an enabled agent not found.');
  return agent;
}

function modelSelectionIssue(agent: Pick<ModelCatalog, 'models' | 'catalog_at' | 'stale'>,
  values: Pick<Defaults, 'model' | 'reasoning_effort'>, requireCatalog: boolean) {
  if (!values.model) return;
  if (!agent.models || !agent.catalog_at || agent.stale) {
    if (requireCatalog) return agent.stale ? 'Workspace agent model catalog is stale. Refresh it before choosing an explicit model.'
      : 'Workspace agent model catalog is unavailable. Wait for the agent to report it.';
    return;
  }
  const matches = agent.models.filter(item => item.model === values.model);
  if (!matches.length) return 'Workspace agent catalog does not report model ' + values.model + '.';
  const effort = values.reasoning_effort;
  if (effort && !matches.some(item => item.efforts.includes(effort))) {
    return 'Workspace agent catalog does not report reasoning effort ' + values.reasoning_effort + ' for ' + values.model + '.';
  }
}

async function checkModelSelection(client: Client, project: string, workspace: string | undefined, expectedAgent: string | undefined,
  values: Pick<Defaults, 'model' | 'reasoning_effort'>) {
  if (!values.model && !workspace && !expectedAgent) return;
  const agent = await workspaceCatalog(client, project, workspace, true);
  if (expectedAgent && agent.agent_id !== expectedAgent.toLowerCase()) throw new ProjectError(409, 'Workspace agent changed. Reopen project defaults.');
  const issue = modelSelectionIssue(agent, values, true);
  if (issue) throw new ProjectError(!agent.models || !agent.catalog_at || agent.stale ? 409 : 400, issue);
}

export async function assignedModelIssue(client: Client, agent: string, values: Pick<Defaults, 'model' | 'reasoning_effort' | 'executor' | 'provider'>,
  requireCatalog: boolean) {
  if (values.executor && values.executor !== 'codex') return;
  if (!values.model || !await hasAI(client)) return;
  const { rows: [current] } = await client.query<ModelCatalog>(
    `SELECT model_catalog AS models, catalog_at, catalog_at <= clock_timestamp() - interval '2 minutes' AS stale
     FROM public.agents WHERE id=$1 AND enabled`, [agent]);
  return current ? modelSelectionIssue(current, values, requireCatalog) : 'Assigned workspace agent is unavailable.';
}

export function getPreferences(project: string, workspace: string) {
  validateId(project, 'project');
  validateId(workspace, 'workspace');
  return withLockedProject(project, async (client, state) => {
    const enabled = await hasAI(client);
    const agent = await workspaceCatalog(client, project, workspace, enabled);
    const { escalation, checkpoints, provider_policy, ...defaults } = state.ai_profiles ?? {};
    const executor_contract = !!(await client.query('SELECT 1 FROM public.schema_migrations WHERE version=60')).rowCount;
    return { enabled, binding: profileBinding(state), checkpoints: checkpoints ?? {}, executor_contract,
      ...(executor_contract && { providers: await providerStatus(client, project, agent.agent_id, provider_policy) }), ...(state.session_modes && { session_modes: {
      CODE: state.session_modes.CODE?.mode ?? 'job', REVIEW: state.session_modes.REVIEW?.mode ?? 'job',
    } }), defaults: { CODE: initial, REVIEW: initial, ...defaults },
      escalation: escalation ?? null,
      retry_limit: 'automatic_code_retries' in state ? Number(state.automatic_code_retries) : null,
      catalog: { ...agent, executors: capabilities.safeParse(agent.executors).data ?? [], catalog_at: agent.catalog_at?.toISOString() ?? null, source: 'Codex app-server model/list' } };
  });
}

// Independent read of the persisted role profiles and session lifetimes for
// read-after-write checks (M10.60). It needs no workspace or agent catalog.
export function profileState(project: string, revision?: string) {
  validateId(project, 'project');
  if (revision !== undefined) validateId(revision, 'revision');
  return withDatabase(2000, async client => {
    const { rows: [row] } = await client.query<{ ai_profiles: Profiles | null; session_modes: Record<string, { mode?: SessionMode }> | null }>(
      `SELECT to_jsonb(p)->'ai_profiles' AS ai_profiles, to_jsonb(p)->'session_modes' AS session_modes FROM public.projects p WHERE id=$1`, [project]);
    if (!row) throw new ProjectError(404, 'Project not found.');
    const profiles = row.ai_profiles ?? {};
    return {
      defaults: { CODE: profiles.CODE ?? initial, REVIEW: profiles.REVIEW ?? initial },
      ...(row.session_modes && { session_modes: {
        CODE: row.session_modes.CODE?.mode ?? 'job', REVIEW: row.session_modes.REVIEW?.mode ?? 'job' } }),
      ...(revision && { checkpoint: profiles.checkpoints?.[revision.toLowerCase()] ?? {} }),
    };
  });
}

// Manual and future automatic callers resolve from the project row under the same lock.
// Omission inherits, explicit null requests the CLI default independently per field.
export function resolveProfile(profiles: Profiles | null | undefined, type: 'CODE' | 'REVIEW' | 'HELPER',
  input: Record<string, unknown> = {}) {
  const parsed = overrides.safeParse(input);
  if (!parsed.success) throw new ProjectError(400, parsed.error.issues[0].path[0] === 'model'
    ? 'Invalid model.' : 'Invalid reasoning effort or strategy.');
  const defaults = type === 'HELPER' ? undefined : profiles?.[type];
  const source = (key: keyof Defaults) => parsed.data[key] !== undefined ? 'override' : defaults ? 'project' : 'default';
  const values = { ...(defaults ?? initial) };
  if (input.expected_defaults !== undefined) {
    const expected = z.strictObject({ ...preferences, version: z.literal(2).optional() }).safeParse(input.expected_defaults);
    if (!expected.success || expected.data.model !== values.model || expected.data.reasoning_effort !== values.reasoning_effort ||
        expected.data.strategy !== values.strategy || route(expected.data).executor !== route(values).executor ||
        route(expected.data).provider !== route(values).provider) throw new ProjectError(409, 'Project defaults changed. Reopen the job form.');
  }
  for (const key of ['model', 'reasoning_effort', 'strategy'] as const) {
    if (parsed.data[key] !== undefined) Object.assign(values, { [key]: parsed.data[key] });
  }
  const executor = parsed.data.executor ?? defaults?.executor ?? 'codex';
  const selectedProvider = parsed.data.provider === undefined ? defaults?.provider ?? null : parsed.data.provider;
  if (executor !== 'codex' && !selectedProvider || executor !== route(defaults).executor && parsed.data.provider === undefined)
    throw new ProjectError(400, 'Select an explicit provider when changing executor.');
  return { ...values, executor, provider: selectedProvider, version: 2 as const, source: { model: source('model'), reasoning_effort: source('reasoning_effort'), strategy: source('strategy') } };
}

export function coherentTask(type: 'CODE' | 'REVIEW', child: boolean, addition: string) {
  return [
    type === 'REVIEW'
      ? 'Independently verify the candidate against every acceptance criterion and the review instructions. Run the practical test yourself. Report evidence, limitations and regressions relative to the base. Do not repair or accept.\n' +
        'Execute the bound core check plan independently. Your search for defects is not limited to it. CODE self-check reports are claims, not evidence.'
      : (child ? 'Address only the requested follow-up in this revision. Recheck affected criteria and regressions.'
        : 'Implement the released checkpoint as one cohesive change. Bundle related work and verify the whole result.') +
        '\nComplete the CODE self-check of the definition before finishing.',
    'Use the supplied definition for the goal, initial situation, scope, exclusions and expected result. Stay within this checkpoint.',
    'Follow applicable architecture and UI conventions in the workspace and explicitly selected documents. Preserve authorization boundaries.',
    'Check the acceptance criteria and practical test. Document results and any checks you could not run.',
    addition && 'Operator additions:\n' + addition,
  ].filter(Boolean).join('\n\n');
}

// This block is persisted verbatim. Keep job-specific REVIEW output binding and
// sandbox instructions outside it so comparisons can use an identical order.
export function renderAssignment(definition: Record<string, unknown>, context: unknown[], task: string,
  strategy: 'coherent' | 'focused' = 'coherent') {
  const sections = [
    ['goal', 'Goal'], ['initial_situation', 'Initial situation'], ['scope', 'Scope'],
    ['out_of_scope', 'Out of scope'], ['expected_result', 'Expected result'],
    ['acceptance_criteria', 'Acceptance criteria'], ['practical_test', 'Practical test'],
    ['review_instructions', 'Review instructions'],
    // M150.100: shared core check plan and the proportional CODE self-check.
    ['core_check_plan', 'Core check plan (canonical JSON)'], ['carried_review_tests', 'Carried REVIEW checks (canonical JSON)'],
    ['self_check_instructions', 'CODE self-check before completion'],
  ];
  const metadata = Object.fromEntries(Object.entries(definition).filter(([key]) => !sections.some(([field]) => key === field)));
  return [
    'Checkpoint definition (JSON):\n' + JSON.stringify(metadata),
    ...sections.flatMap(([field, title]) => definition[field] ? ['## ' + title + '\n' +
      (typeof definition[field] === 'string' ? definition[field] : canonicalJson(definition[field]))] : []),
    'Selected project context (JSON document array):\n' + JSON.stringify(context),
    ...(strategy === 'focused' ? [
      'Working with context',
      'Start from the checkpoint criteria and affected paths. Search for entry points and read matching passages with enough surrounding code to verify their behavior. Expand the search when the evidence requires it.',
      'Group related changes and independent inspections. Keep verbose test logs local. Report the commands, exit status, relevant failures and evidence for each criterion. Run all required builds, independent checks and practical tests, and broaden testing when findings warrant it.',
    ] : []),
    'Task:\n' + task,
  ].join('\n\n');
}

function startValue<T extends z.ZodType>(value: T) {
  return z.union([
    z.strictObject({ source: z.literal('unknown') }),
    z.strictObject({ source: z.enum(['override', 'config', 'catalog']), value }),
  ]);
}
const resolution = z.strictObject({
  provider: provider.unwrap().optional(),
  model: startValue(model), reasoning_effort: startValue(effort),
  cli_version: z.string().regex(/^[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}(?:[-+][0-9A-Za-z.-]{1,32})?$/).optional(),
});

export function parseStartResolution(input: unknown) {
  const parsed = resolution.safeParse(input);
  if (!parsed.success) throw new ProjectError(400, 'Invalid executor start resolution.');
  return parsed.data;
}
