import { documentIssue } from './prompt-limits.js';
import { testRuntimes, packageRequirements } from './test-requirements.js';
import { requireCapability } from './executors.js';
import { createHash } from 'node:crypto';
import type { Client } from 'pg';
import { z } from 'zod';
import { assignedModelIssue, resolveProfile, type Profiles } from './ai-profiles.js';
import type { DevelopmentWorkspace } from './checkpoint-git.js';
import { codexEffort, codexModel } from './codex-identity.js';
import { ProjectError } from './projects.js';
import { parseReviewJson, reviewSnapshot } from './review.js';

const requiredText = (limit: number) => z.string().trim().min(1).max(limit)
  .refine(value => !value.includes('\0') && value.isWellFormed(), 'Invalid text.');
const prose = z.string().trim().min(1).refine(value => value.isWellFormed() && !value.includes('\0'));
const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);
const strategy = z.enum(['manual', 'coherent', 'focused']);
const inherited = <T extends z.ZodType>(schema: T) => z.union([schema, z.literal(''), z.null()]).optional()
  .transform(value => value === '' || value === null ? undefined : value);
const phase = z.enum(['CODE', 'VALIDATE']);
const workPackage = z.strictObject({
  id, order: z.int().positive(),
  title: requiredText(200), goal: prose, scope: prose,
  out_of_scope: prose, verification: prose, expected_artifacts: prose,
  test_runtimes: testRuntimes, verification_phase: phase.optional(),
  model: inherited(codexModel), reasoning_effort: inherited(codexEffort), strategy: inherited(strategy),
});
const coreTest = z.strictObject({
  id, criterion_id: id, preconditions: prose, action: prose,
  expected_result: prose, evidence: prose, work_package_id: id.optional(),
  test_runtimes: testRuntimes, phase: phase.optional(),
  kind: z.enum(['functional', 'negative']).optional(),
});

// Only declarations belong to a plan. The strict objects have no field for
// answers, secret values or grants.
const acceptanceMetadata = {
  criterion_targets: z.array(z.strictObject({ criterion_id: id, target: prose })).optional(),
  operator_requirements: z.array(z.strictObject({
    id, question: prose, type: z.enum(['text', 'connection_parameters', 'web_url', 'test_project', 'permission', 'secret']),
    required: z.boolean(), phase: z.enum(['CODE', 'VALIDATE']), purpose: prose,
    criterion_id: id.optional(), work_package_id: id.optional(),
  })).optional(),
};

const executionContext = z.strictObject({
  CODE: z.enum(['restricted', 'isolated-tests', 'development', 'development-db']),
  VALIDATE: z.enum(['restricted', 'development']),
});

export const planSchema = z.strictObject({
  execution_context: executionContext.optional(),
  ...acceptanceMetadata,
  plan_version: z.int().positive().optional(),
  work_packages: z.array(workPackage).max(50),
  core_tests: z.array(coreTest).min(1).max(100),
});
// Normalized plan JSON (JSON.stringify of the parsed plan) is limited to 48 KiB.
export const planBytes = 48 * 1024;
// HTTP body for PUT .../plan (M10.60). A JSON client may escape every non-ASCII
// character (\u00fc, surrogate pairs), at most three times its UTF-8 length.
// The 16 KiB reserve covers the target fields and formatting whitespace. The
// shipped nginx route uses the same value (config/roadmapper.nginx.conf).
export const planRequestBytes = 3 * planBytes + 16 * 1024;
export const commitSchema = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
export type CheckpointPlan = z.output<typeof planSchema>;
type AIProfile = Pick<ReturnType<typeof resolveProfile>, 'model' | 'reasoning_effort' | 'strategy'> & { executor?: string; provider?: string | null };
export type PlanRelease = {
  package_execution?: 1;
  fixes?: import('./fixes-consolidation.js').FixesBinding;
  revision_id: string;
  base_commit: string;
  workspace_id: string;
  workspace: DevelopmentWorkspace;
  code_profile: string | null;
  code_defaults: AIProfile;
  package_profiles: ({ id: string } & AIProfile)[];
  plan_hash: string;
  target_fingerprint: string;
};

export type PlanMode = 'checkpoint' | 'milestone';
type PlanCheck = { plan?: CheckpointPlan; issues: string[] };
const issueLimit = 20;

function schemaIssues(error: z.ZodError, prefix: string) {
  return error.issues.slice(0, issueLimit).map(issue =>
    `Invalid checkpoint plan at ${[prefix, ...issue.path].filter(part => part !== '').join('.') || 'plan'}: ${issue.code === 'unrecognized_keys' ? 'Unrecognized keys' : issue.message}`);
}

// One validator for Save, Load, release and the planning HELPER. It reports
// every structural and reference issue instead of repairing the input.
type PhasePolicy = 'explicit' | 'compatible' | 'stored';
export function checkPlan(input: unknown, revision: string, acceptanceCriteria: string, prefix = '',
  policy: PhasePolicy = 'compatible'): PlanCheck {
  const parsed = planSchema.safeParse(input);
  if (!parsed.success) return { issues: schemaIssues(parsed.error, prefix) };
  const plan = parsed.data;
  const issues: string[] = [];
  const bytes = Buffer.byteLength(JSON.stringify(plan));
  if (bytes > planBytes) issues.push(`Checkpoint plan exceeds 48 KiB. plan has ${bytes} UTF-8 bytes, maximum ${planBytes} bytes.`);
  const packages = new Set(plan.work_packages.map(item => item.id));
  if (packages.size !== plan.work_packages.length || plan.work_packages.some((item, index) => item.order !== index + 1))
    issues.push('Work packages require unique IDs and consecutive order starting at 1 in array order.');
  if (new Set(plan.core_tests.map(item => item.id)).size !== plan.core_tests.length)
    issues.push('Core tests require unique IDs.');
  const criteria = new Set(reviewSnapshot(revision, acceptanceCriteria).criteria.map(item => item.id));
  const targets = new Set<string>();
  for (const item of plan.criterion_targets ?? []) {
    if (!criteria.has(item.criterion_id) || targets.has(item.criterion_id))
      issues.push('Acceptance targets require unique, known criterion IDs.');
    targets.add(item.criterion_id);
  }
  const requirements = new Set<string>();
  for (const item of plan.operator_requirements ?? []) {
    if (requirements.has(item.id) || item.criterion_id && !criteria.has(item.criterion_id) ||
        item.work_package_id && !packages.has(item.work_package_id))
      issues.push('Operator requirements require unique IDs and known criterion and package references.');
    requirements.add(item.id);
  }
  for (const test of plan.core_tests) {
    if (!criteria.has(test.criterion_id))
      issues.push(`Core test ${test.id} references an unknown acceptance criterion.`);
    if (test.work_package_id !== undefined && !packages.has(test.work_package_id))
      issues.push(`Core test ${test.id} references an unknown work package.`);
  }
  if (policy !== 'stored') issues.push(...phaseIssues(plan, policy === 'explicit'));
  return issues.length ? { issues: issues.slice(0, issueLimit) } : { plan, issues };
}

export function validatePlan(input: unknown, revision: string, acceptanceCriteria: string, policy: PhasePolicy = 'compatible') {
  const { plan, issues } = checkPlan(input, revision, acceptanceCriteria, '', policy);
  if (!plan) throw new ProjectError(400, issues[0]);
  return plan;
}

// Mode rules shared by the planning HELPER and the development preflight.
export function planModeIssues(plan: CheckpointPlan, mode: PlanMode) {
  return mode === 'milestone' && !plan.work_packages.length
    ? ['Private Milestone mode needs at least one CODE work package.'] : [];
}

// Absence is the original CODE contract. Never materialize defaults in old hashes or forms.
export function needsValidation(plan: CheckpointPlan) {
  return plan.work_packages.some(item => item.verification_phase === 'VALIDATE') ||
    plan.core_tests.some(test => test.phase === 'VALIDATE');
}

export function codeTests(plan: CheckpointPlan, id: string) {
  return plan.core_tests.filter(test => test.phase !== 'VALIDATE' && (!test.work_package_id || test.work_package_id === id));
}

// Apply at authoring and before a new launch. Reading, hashing and replaying
// released orders (including approved legacy phase corrections) stay lossless.
function phaseIssues(plan: CheckpointPlan, explicit: boolean) {
  if (!explicit && !plan.execution_context && !plan.work_packages.some(p => p.verification_phase) && !plan.core_tests.some(t => t.phase)) return [];
  const issues: string[] = [];
  if (plan.execution_context?.VALIDATE === 'development') {
    const permission = plan.operator_requirements?.find(r => r.id === 'development' && r.phase === 'VALIDATE' &&
      r.type === 'permission' && r.required && !r.criterion_id && !r.work_package_id);
    if (plan.execution_context.CODE !== 'development' || !permission)
      issues.push('Development VALIDATE requires a development workspace and an explicit, required VALIDATE permission named development for this checkpoint.');
    else if (plan.operator_requirements?.some(r => r.phase === 'VALIDATE' && r.type === 'secret' &&
      !r.work_package_id && !r.criterion_id && r.purpose === permission.purpose))
      issues.push('Use a separate permission and purpose for protected database access.');
  }
  for (const item of plan.work_packages) {
    if (item.verification_phase !== 'CODE') issues.push(`Package ${item.id} requires verification_phase CODE.`);
    if (!codeTests(plan, item.id).length) issues.push('No executable CODE test for ' + item.id + '.');
  }
  for (const test of plan.core_tests) {
    if (!test.phase) issues.push(`Core test ${test.id} requires an explicit phase.`);
    if (test.phase === 'VALIDATE' && test.work_package_id)
      issues.push(`Independent VALIDATE test ${test.id} cannot have a CODE work_package_id.`);
  }
  for (const input of plan.operator_requirements ?? []) {
    if (input.phase !== 'CODE') continue;
    if (input.type !== 'text' || input.criterion_id && !plan.core_tests.some(t =>
      t.phase === 'CODE' && t.criterion_id === input.criterion_id &&
      (!input.work_package_id || !t.work_package_id || t.work_package_id === input.work_package_id)))
      issues.push(`Operator requirement ${input.id} cannot gate CODE. Use VALIDATE for external prerequisites.`);
  }
  return issues;
}

export function checkVerificationPath(plan: CheckpointPlan, validate: boolean) {
  if (!needsValidation(plan)) return;
  if (!validate) throw new ProjectError(409, 'VALIDATE checks require a milestone workflow with independent VALIDATE.');
  for (const item of plan.work_packages) {
    if (item.verification_phase === 'VALIDATE' && !codeTests(plan, item.id).length)
      throw new ProjectError(409, 'No executable CODE check remains for ' + item.id + '.');
  }
}

export function planCoverage(plan: CheckpointPlan, revision: string, acceptanceCriteria: string) {
  const covered = new Set(plan.core_tests.map(test => test.criterion_id));
  return {
    uncovered: reviewSnapshot(revision, acceptanceCriteria).criteria.filter(item => !covered.has(item.id)).map(item => item.id),
    every_package: plan.work_packages.length ? plan.core_tests.filter(test => test.phase !== 'VALIDATE' && !test.work_package_id).map(test => test.id) : [],
  };
}

export const planProposalVersion = 'roadmapper-checkpoint-plan/1';
export const automaticProposalVersion = 'roadmapper-checkpoint-plan/2';
export const validationProposalVersion = 'roadmapper-checkpoint-plan/3';
const proposalPackage = workPackage.omit({ verification_phase: true, model: true, reasoning_effort: true, strategy: true });
const proposalTest = coreTest.omit({ phase: true }).extend({ kind: z.enum(['functional', 'negative']) });
export const planProposalSchema = z.strictObject({
  schema_version: z.literal(planProposalVersion),
  mode: z.enum(['checkpoint', 'milestone']),
  plan: z.strictObject({
    work_packages: z.array(proposalPackage).min(1).max(50),
    core_tests: z.array(proposalTest).min(1).max(100),
  }),
});

// Preserve the v2 projection for already queued requests and legacy REVIEW.
const automaticProposalSchema = planProposalSchema.extend({
  schema_version: z.literal(automaticProposalVersion),
  plan: z.strictObject({
    ...acceptanceMetadata,
    work_packages: z.array(proposalPackage.extend({ verification_phase: z.literal('CODE') })
      .transform(({ verification_phase, ...item }) => item)).min(1).max(50),
    core_tests: z.array(proposalTest.extend({ phase: z.literal('CODE') })
      .transform(({ phase, ...test }) => test)).min(1).max(100),
  }),
});

const validationProposalSchema = automaticProposalSchema.extend({
  schema_version: z.literal(validationProposalVersion), mode: z.literal('milestone'),
  plan: automaticProposalSchema.shape.plan.extend({
    execution_context: executionContext.optional(),
    work_packages: z.array(proposalPackage.extend({ verification_phase: z.literal('CODE') })).min(1).max(50),
    core_tests: z.array(proposalTest.extend({ phase })).min(1).max(100),
  }),
});

export function planProposalJsonSchema(automatic = false, validate = false) {
  return z.toJSONSchema(validate ? validationProposalSchema : automatic ? automaticProposalSchema : planProposalSchema, { io: 'input', target: 'draft-07' });
}

export type PlanProposalRequest = { schema_version?: string; mode?: PlanMode; code_profile?: NonNullable<CheckpointPlan['execution_context']>['CODE'] };

// A versioned request must return the exact envelope. Older requests keep their
// earlier bare-plan contract. No text around the JSON is stripped or repaired.
export function readPlanProposal(raw: string | null | undefined, request: PlanProposalRequest,
  revision: string, acceptanceCriteria: string): PlanCheck {
  if (!raw?.trim()) return { issues: ['The planning job returned no result.'] };
  const size = documentIssue('planning.result', raw);
  if (size) return { issues: [size] };
  if (request.schema_version === undefined) {
    let legacy: unknown;
    try { legacy = JSON.parse(raw); } catch { return { issues: ['The planning job did not return valid JSON.'] }; }
    const checked = checkPlan(legacy, revision, acceptanceCriteria);
    if (!checked.plan) return checked;
    if (!checked.plan.core_tests.some(test => test.kind === 'negative') ||
        (checked.plan.work_packages.length > 1 && !checked.plan.core_tests.some(test => !test.work_package_id)))
      return { issues: ['The proposal is missing a negative case or a required checkpoint-wide test.'] };
    return checked;
  }
  const json = parseReviewJson(raw.trim());
  if (json.error) return { issues: [`The result is not one bare JSON object: ${json.error} Text or Markdown around the JSON is not accepted.`] };
  const automatic = request.schema_version === automaticProposalVersion;
  const validate = request.schema_version === validationProposalVersion;
  if (!validate && !automatic && request.schema_version !== planProposalVersion)
    return { issues: [`Unsupported planning schema ${request.schema_version}. Request a new proposal.`] };
  const parsed = (validate ? validationProposalSchema : automatic ? automaticProposalSchema : planProposalSchema).safeParse(json.value);
  if (!parsed.success) return { issues: schemaIssues(parsed.error, '') };
  const issues: string[] = [];
  if (request.mode && parsed.data.mode !== request.mode)
    issues.push(`Invalid checkpoint plan at mode: expected "${request.mode}" as requested, received "${parsed.data.mode}".`);
  const proposal: typeof parsed.data.plan & Pick<CheckpointPlan, 'execution_context'> = parsed.data.plan;
  if (validate && request.code_profile) {
    proposal.execution_context ??= {CODE:request.code_profile, VALIDATE:'restricted'};
    if (proposal.execution_context.CODE !== request.code_profile)
      issues.push('execution_context.CODE differs from the selected workspace profile.');
  }
  const checked = checkPlan(proposal, revision, acceptanceCriteria, 'plan', validate ? 'explicit' : 'compatible');
  issues.push(...checked.issues);
  const plan = checked.plan;
  if (plan) {
    issues.push(...planModeIssues(plan, parsed.data.mode));
    for (const item of plan.work_packages) {
      const checks = codeTests(plan, item.id);
      const { needsProfile } = packageRequirements(item, checks);
      // A Development client may connect to an existing service without installing its server tools.
      if (plan.execution_context?.CODE.startsWith('development') && item.test_runtimes?.length) continue;
      if (needsProfile.length) issues.push(`Declare test_runtimes for ${item.id}: ${needsProfile.join(', ')}. Resolve conflicting verification, result or evidence requirements before release.`);
    }
    if (!plan.core_tests.some(test => test.kind === 'negative')) issues.push('The proposal needs at least one negative core test.');
    const last = plan.work_packages.at(-1);
    if (plan.work_packages.length > 1 && !plan.core_tests.some(test => test.work_package_id === last?.id))
      issues.push(`Assign the test of the package interaction to the final package ${last?.id}.`);
  }
  return issues.length ? { issues: issues.slice(0, issueLimit) } : { plan, issues };
}

export function planHash(plan: CheckpointPlan, revision: string) {
  // Schema parsing fixes property order after a PostgreSQL jsonb round-trip.
  return createHash('sha256').update(JSON.stringify([revision, planSchema.parse(plan)])).digest('hex');
}

export async function planProfiles(client: Client, project: string, workspace: DevelopmentWorkspace, plan: CheckpointPlan, revision?: string) {
  const { rows: [settings] } = await client.query<{ ai_profiles: Profiles | null; code_profile: string | null }>(
    `SELECT p.ai_profiles, w.code_profile FROM public.projects p JOIN public.workspaces w
       ON w.project_id=p.id WHERE p.id=$1 AND w.id=$2`, [project, workspace.id]);
  if (plan.execution_context && plan.execution_context.CODE !== settings.code_profile)
    throw new ProjectError(409, 'PLAN execution_context.CODE differs from the selected workspace profile.');
  const profile = (input?: CheckpointPlan['work_packages'][number]): AIProfile => {
    const profiles = settings.ai_profiles;
    const { model, reasoning_effort, strategy, executor, provider } = resolveProfile(
      { ...profiles, ...(revision && profiles?.checkpoints?.[revision]) }, 'CODE', input);
    return { model, reasoning_effort, strategy, executor, provider };
  };
  const code_defaults = profile();
  const package_profiles = [];
  for (const item of plan.work_packages) {
    const values = profile(item);
    if (values.executor !== 'codex' || values.provider) await requireCapability(client, workspace.agent_id, values,
      { job_type: 'CODE', profile: settings.code_profile, commands: true });
    const issue = await assignedModelIssue(client, workspace.agent_id, values, item.model !== undefined || item.reasoning_effort !== undefined);
    if (issue) throw new ProjectError(400, `Work package ${item.id}: ${issue}`);
    package_profiles.push({ id: item.id, ...values });
  }
  return { code_profile: settings.code_profile, code_defaults, package_profiles };
}
