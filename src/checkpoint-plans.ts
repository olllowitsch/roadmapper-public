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
const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);
const strategy = z.enum(['manual', 'coherent', 'focused']);
const inherited = <T extends z.ZodType>(schema: T) => z.union([schema, z.literal(''), z.null()]).optional()
  .transform(value => value === '' || value === null ? undefined : value);
const workPackage = z.strictObject({
  id, order: z.int().positive(),
  title: requiredText(200), goal: requiredText(4000), scope: requiredText(4000),
  out_of_scope: requiredText(4000), verification: requiredText(4000), expected_artifacts: requiredText(4000),
  model: inherited(codexModel), reasoning_effort: inherited(codexEffort), strategy: inherited(strategy),
});
const coreTest = z.strictObject({
  id, criterion_id: id, preconditions: requiredText(4000), action: requiredText(4000),
  expected_result: requiredText(4000), evidence: requiredText(4000), work_package_id: id.optional(),
  kind: z.enum(['functional', 'negative']).optional(),
});

export const planSchema = z.strictObject({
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
    `Invalid checkpoint plan at ${[prefix, ...issue.path].filter(part => part !== '').join('.') || 'plan'}: ${issue.message}`);
}

// One validator for Save, Load, release and the planning HELPER. It reports
// every structural and reference issue instead of repairing the input.
export function checkPlan(input: unknown, revision: string, acceptanceCriteria: string, prefix = ''): PlanCheck {
  const parsed = planSchema.safeParse(input);
  if (!parsed.success) return { issues: schemaIssues(parsed.error, prefix) };
  const plan = parsed.data;
  const issues: string[] = [];
  if (Buffer.byteLength(JSON.stringify(plan)) > planBytes) issues.push('Checkpoint plan exceeds 48 KiB.');
  const packages = new Set(plan.work_packages.map(item => item.id));
  if (packages.size !== plan.work_packages.length || plan.work_packages.some((item, index) => item.order !== index + 1))
    issues.push('Work packages require unique IDs and consecutive order starting at 1 in array order.');
  if (new Set(plan.core_tests.map(item => item.id)).size !== plan.core_tests.length)
    issues.push('Core tests require unique IDs.');
  const criteria = new Set(reviewSnapshot(revision, acceptanceCriteria).criteria.map(item => item.id));
  for (const test of plan.core_tests) {
    if (!criteria.has(test.criterion_id))
      issues.push(`Core test ${test.id} references an unknown acceptance criterion.`);
    if (test.work_package_id !== undefined && !packages.has(test.work_package_id))
      issues.push(`Core test ${test.id} references an unknown work package.`);
  }
  return issues.length ? { issues: issues.slice(0, issueLimit) } : { plan, issues };
}

export function validatePlan(input: unknown, revision: string, acceptanceCriteria: string) {
  const { plan, issues } = checkPlan(input, revision, acceptanceCriteria);
  if (!plan) throw new ProjectError(400, issues[0]);
  return plan;
}

// Mode rules shared by the planning HELPER and the development preflight.
export function planModeIssues(plan: CheckpointPlan, mode: PlanMode) {
  return mode === 'milestone' && !plan.work_packages.length
    ? ['Private Milestone mode needs at least one CODE work package.'] : [];
}

/** CODE runs a test without work_package_id in every package, beginning with the first. */
export function planCoverage(plan: CheckpointPlan, revision: string, acceptanceCriteria: string) {
  const covered = new Set(plan.core_tests.map(test => test.criterion_id));
  return {
    uncovered: reviewSnapshot(revision, acceptanceCriteria).criteria.filter(item => !covered.has(item.id)).map(item => item.id),
    every_package: plan.work_packages.length ? plan.core_tests.filter(test => !test.work_package_id).map(test => test.id) : [],
  };
}

export const planProposalVersion = 'roadmapper-checkpoint-plan/1';
const proposalPackage = workPackage.omit({ model: true, reasoning_effort: true, strategy: true });
const proposalTest = coreTest.extend({ kind: z.enum(['functional', 'negative']) });
export const planProposalSchema = z.strictObject({
  schema_version: z.literal(planProposalVersion),
  mode: z.enum(['checkpoint', 'milestone']),
  plan: z.strictObject({
    work_packages: z.array(proposalPackage).min(1).max(50),
    core_tests: z.array(proposalTest).min(1).max(100),
  }),
});

export function planProposalJsonSchema() {
  return z.toJSONSchema(planProposalSchema, { io: 'input', target: 'draft-07' });
}

export type PlanProposalRequest = { schema_version?: string; mode?: PlanMode };

// A versioned request must return the exact envelope. Older requests keep their
// earlier bare-plan contract. No text around the JSON is stripped or repaired.
export function readPlanProposal(raw: string | null | undefined, request: PlanProposalRequest,
  revision: string, acceptanceCriteria: string): PlanCheck {
  if (!raw?.trim()) return { issues: ['The planning job returned no result.'] };
  if (Buffer.byteLength(raw) > 160 * 1024) return { issues: ['The planning result exceeds 160 KiB.'] };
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
  if (request.schema_version !== planProposalVersion)
    return { issues: [`Unsupported planning schema ${request.schema_version}. Request a new proposal.`] };
  const parsed = planProposalSchema.safeParse(json.value);
  if (!parsed.success) return { issues: schemaIssues(parsed.error, '') };
  const issues: string[] = [];
  if (request.mode && parsed.data.mode !== request.mode)
    issues.push(`Invalid checkpoint plan at mode: expected "${request.mode}" as requested, received "${parsed.data.mode}".`);
  const checked = checkPlan(parsed.data.plan, revision, acceptanceCriteria, 'plan');
  issues.push(...checked.issues);
  const plan = checked.plan;
  if (plan) {
    issues.push(...planModeIssues(plan, parsed.data.mode));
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
