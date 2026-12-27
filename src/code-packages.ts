import { activeFixesBasis } from './fixes-consolidation.js';
import { currentMilestoneReview, hasCriticalReproduction } from './milestone-review-policy.js';
import { checkRunOperation, prepareFixesRepeat, recordRunFailure } from './development-runs.js';
import { checkReviewCandidate } from './roadmap.js';
import { createHash, randomUUID } from 'node:crypto';
import type { Client } from 'pg';
import { z } from 'zod';
import { readAcceptance, requireIdleDevelopment, requireNoAcceptance, type Acceptance } from './acceptance.js';
import { planHash, type CheckpointPlan, type PlanRelease } from './checkpoint-plans.js';
import { codeWorktree, validDevelopmentBinding } from './code-jobs.js';
import { jobAction } from './jobs.js';
import { requireNoRelease } from './product-releases.js';
import { ProjectError, requireWritableProject, type Project } from './projects.js';
import { enforceReserve } from './quota.js';
import { isDeepStrictEqual } from 'node:util';
import { packageText as text, type PackageRegression, type PackageReviewPlan } from './package-regressions.js';
import { newRegressions, packageCapacityIssue, packageCases, regressionId, reviewSnapshot, verifiedReview, type validateReview } from './review.js';

const caseId = z.string().regex(/^(?:[A-Za-z0-9][A-Za-z0-9_-]{0,63}|@package)$/);
const candidate = z.string().regex(/^(?:[a-f0-9]{40}:[a-f0-9]{40}|[a-f0-9]{64}:[a-f0-9]{64})$/);
export const packageCorrectionSchema = z.strictObject({
  source_job: z.uuid(), finding: text(1500), evidence: text(1500), scope: text(1500),
  review_job_id: z.uuid().optional(), recovery_candidate: candidate.optional(),
});
type Correction = z.infer<typeof packageCorrectionSchema>;
// A correction bound to the current slot of a stopped private run (M10.50).
// Only the Development run control path supplies it after operator approval.
export type RunCorrection = { run: string; generation: number; operation: string };

// One fingerprint for the operator order of a package correction. A replay
// with the same request and order returns the stored child.
export function correctionOrderHash(workspace: string, title: string, addition: unknown, documents: unknown[]) {
  return createHash('sha256').update(JSON.stringify([workspace, title, addition, documents])).digest('hex');
}

export function parsePackageCorrection(input: unknown) {
  if (input === undefined) return;
  const parsed = packageCorrectionSchema.safeParse(input);
  if (!parsed.success) throw new ProjectError(400, 'Specify the current package job, finding, evidence and correction scope.');
  const { source_job, review_job_id, ...fields } = parsed.data;
  return { ...fields, source_job: source_job.toLowerCase(), ...(review_job_id && { review_job_id: review_job_id.toLowerCase() }) };
}
const limitations = z.array(text(1000)).max(20);
const caseFields = { id: caseId, status: z.enum(['pass', 'fail', 'unavailable']), evidence: text(1000), limitations };
// Version 1: model-asserted case candidates plus CLI-observed marker commands.
// Read for stored historical receipts only. Version 2 (M10.40): the model
// declares one structured check per verification ID; the agent executes it.
const receiptSchema = z.discriminatedUnion('version', [
  z.strictObject({ version: z.literal(1), limitations,
    cases: z.array(z.strictObject({ ...caseFields, candidate: candidate.nullable() })).max(100) }),
  z.strictObject({ version: z.literal(2), limitations,
    checks: z.array(z.strictObject({ id: caseId, command: text(4096) })).max(101)
      .refine(rows => new Set(rows.map(row => row.id)).size === rows.length),
    cases: z.array(z.strictObject(caseFields)).max(100) }),
]);
type Receipt = z.infer<typeof receiptSchema>;
const commandsSchema = z.array(z.strictObject({ id: caseId, candidate: candidate.nullable(),
  command: text(4096), measured: z.int().nonnegative().optional(), exit_code: z.int().min(0).max(255),
  runner: z.literal('agent').optional(), package: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/).optional(),
  plan_hash: z.string().regex(/^[a-f0-9]{64}$/).optional(), start_candidate: candidate.optional(),
  end_candidate: candidate.optional(), expected_exit_code: z.literal(0).optional() })).min(1).max(101);
export type PackageCommands = z.infer<typeof commandsSchema>;

export function parsePackageCommands(input: unknown) {
  if (input === undefined) return null;
  const parsed = commandsSchema.safeParse(input);
  if (!parsed.success || Buffer.byteLength(JSON.stringify(parsed.data)) > 96 * 1024 ||
      new Set(parsed.data.map(row => row.id)).size !== parsed.data.length) {
    return null;
  }
  return parsed.data;
}

type Proof = NonNullable<Awaited<ReturnType<typeof codeWorktree>>>;
export type PackageBinding = {
  id: string; order: number; plan_hash: string; input_candidate: string | null;
  source_job: string | null; core_test_ids: string[];
  regression_ids?: string[];
  correction?: { request: Correction; order_hash?: string; tip_job: string; predecessor_job: string | null; run?: RunCorrection };
  recheck_job?: string;
};
type PackageJob = {
  id: string; parent_job_id: string | null; status: string; git_operation_id: string; project_id: string;
  checkpoint_revision_id: string; workspace_id: string; assigned_agent_id: string; working_directory: string;
  binding: PackageBinding; receipt: {
    state: string; output_candidate?: string; verified?: boolean; resume?: string; detail?: string; invalidated_by?: string;
    commands?: PackageCommands | null; report?: Receipt | null;
  };
};
const packageJobFields = `id, parent_job_id, status, git_operation_id, project_id, checkpoint_revision_id,
  workspace_id, assigned_agent_id, working_directory, definition_snapshot->'package_execution' AS binding,
  auto_review AS receipt`;

export async function hasPackageSchema(client: Client) {
  return Boolean((await client.query('SELECT 1 FROM public.schema_migrations WHERE version=54')).rowCount);
}

async function packageJobs(client: Client, revision: string, historical = false) {
  return (await client.query<PackageJob>(
    `SELECT DISTINCT ON ((definition_snapshot->'package_execution'->>'order')::int) ${packageJobFields}
       FROM public.jobs WHERE checkpoint_revision_id=$1 AND definition_snapshot ? 'package_execution'
       AND coalesce(auto_review ? 'invalidated_by', false)=$2
       ORDER BY (definition_snapshot->'package_execution'->>'order')::int, created_at DESC, id DESC`,
    [revision, historical])).rows;
}

function recordedSuccess(job: PackageJob | undefined) {
  return job?.status === 'completed' && job.receipt?.verified === true &&
    candidate.safeParse(job.receipt.output_candidate).success;
}

// A pre-upgrade success may lack @package. Keep the original receipt and
// allow an explicit correction, but never use it to authorize a new step.
function verifiedPackage(job: PackageJob) {
  const report = job.receipt.report;
  return recordedSuccess(job) && !commandIssue(job.binding, job.receipt.commands, job.receipt.output_candidate!,
    report?.version === 2 ? report.checks : undefined);
}

async function packageRegressions(client: Client, revision: string) {
  const { rows } = await client.query<{ regression: PackageRegression }>(
    `SELECT regression FROM public.jobs j
       CROSS JOIN LATERAL jsonb_array_elements(j.review_binding->'package_regressions')
         WITH ORDINALITY AS cases(regression, position)
       WHERE j.checkpoint_revision_id=$1 ORDER BY j.created_at, j.id, position`, [revision]);
  return [...new Map(rows.map(({ regression }) => [regression.id, regression])).values()];
}

// A replacement candidate must repeat the recorded reproduction before its run can continue.
async function criticalRegressions(client: Client, proof: Proof, plan: CheckpointPlan) {
  const snapshot = reviewSnapshot(proof.revision_id, String(proof.definition_snapshot.acceptance_criteria));
  const { rows } = await client.query<{ criterion_id: string; review_job_id: string; candidate: string;
    finding: { cause: string; regression: Omit<PackageRegression, 'id' | 'version' | 'reason' | 'review_job_id' | 'candidate'> } }>(
    `SELECT f.finding,f.review_job_id,f.candidate,f.criterion_id
     FROM public.milestone_review_findings f
     JOIN public.checkpoint_revisions old ON old.id=f.revision_id
     JOIN public.checkpoint_revisions current ON current.id=$1 AND current.checkpoint_version_id=old.checkpoint_version_id
     JOIN public.git_operations g ON g.id=$2 AND g.project_id=f.project_id
     WHERE f.revision_id<>current.id AND f.critical_confirmed
     ORDER BY f.created_at,f.id`, [proof.revision_id, proof.id]);
  const cases = new Map<string, PackageRegression>();
  for (const row of rows) {
    const { cause, regression } = row.finding;
    const criterion = snapshot.criteria.find(item => item.id === row.criterion_id);
    if (!criterion || !plan.work_packages.some(item => item.id === regression.work_package_id))
      throw new ProjectError(409, 'The replacement plan must retain the criterion and package for the Critical reproduction.');
    const id = regressionId({ ...regression, criterion_id: criterion.id });
    cases.set(id, { ...regression, id, criterion_id: criterion.id, version: 1, reason: cause,
      review_job_id: row.review_job_id, candidate: row.candidate });
  }
  return [...cases.values()];
}

async function assignedRegressions(client: Client, proof: Proof, plan: CheckpointPlan) {
  const local = await packageRegressions(client, proof.revision_id);
  if (!await hasCriticalReproduction(client, proof.revision_id)) return local;
  const inherited = await criticalRegressions(client, proof, plan);
  return [...new Map([...local, ...inherited].map(test => [test.id, test])).values()];
}

export async function recordPackageRegressions(client: Client, revision: string, job: string, observed: string,
  report: NonNullable<ReturnType<typeof validateReview>['data']>) {
  if (!report.findings.some(finding => finding.regression)) return;
  // Recheck the persisted set under the project lock. The assigned snapshot
  // also contains inherited cases that have no registration on this revision.
  const { rows: [source] } = await client.query<{ plan: CheckpointPlan; assigned: PackageRegression[] }>(
    `SELECT definition_snapshot->'development_plan' AS plan,
            definition_snapshot->'package_review'->'regressions' AS assigned FROM public.jobs
       WHERE id=$1 AND checkpoint_revision_id=$2 AND definition_snapshot ? 'package_review'
         AND review_binding->>'candidate'=$3`, [job, revision, observed]);
  if (!source?.plan) throw new ProjectError(409, 'Missing released plan for regression registration.');
  const local = await packageRegressions(client, revision);
  const known = [...new Map([...local, ...source.assigned].map(test => [test.id, test])).values()];
  const recorded = newRegressions(known, report.findings, job, observed);
  if (!recorded.length) return;
  requireCapacity(source.plan, [...known, ...recorded]);
  const saved = await client.query(
    `UPDATE public.jobs SET review_binding=review_binding || jsonb_build_object('package_regressions',$2::jsonb)
       WHERE id=$1 AND checkpoint_revision_id=$3 AND definition_snapshot ? 'package_review'
         AND review_binding->>'candidate'=$4 AND NOT (review_binding ? 'package_regressions')`,
    [job, JSON.stringify(recorded), revision, observed]);
  if (!saved.rowCount) throw new ProjectError(409, 'Regression registration no longer matches the bound REVIEW.');
}

function requireCapacity(plan: CheckpointPlan, regressions: PackageRegression[]) {
  const packages = plan.work_packages.map(item => item.id);
  const issue = packageCapacityIssue(packages, plan.core_tests, regressions);
  if (issue) throw new ProjectError(409, issue);
  return packages;
}

export async function packageReviewPlan(client: Client, proof: Proof, milestoneHash?: string): Promise<PackageReviewPlan> {
  const plan = proof.definition_snapshot.development_plan as CheckpointPlan;
  const release = proof.definition_snapshot.plan_release as PlanRelease;
  const regressions = release.package_execution === 1 ? await assignedRegressions(client, proof, plan) : [];
  return { package_ids: release.package_execution === 1 ? requireCapacity(plan, regressions) : [], regressions,
    ...(milestoneHash ? { milestone: { plan_hash: milestoneHash, core_tests: plan.core_tests } } :
      { core_plan: { plan_hash: release.plan_hash, core_tests: plan.core_tests } }) };
}

export async function replayPackageCorrection(client: Client, revision: string, parent: string, request: Correction, orderHash: string) {
  const { rows: [job] } = await client.query(
    `SELECT id, definition_snapshot->'package_execution'->'correction' AS correction
       FROM public.jobs WHERE checkpoint_revision_id=$1 AND parent_job_id=$2
       AND definition_snapshot->'package_execution'->'correction'->'request'->>'source_job'=$3`,
    [revision, parent, request.source_job]);
  if (!job) return;
  if (!isDeepStrictEqual(job.correction.request, request) || job.correction.order_hash !== orderHash)
    throw new ProjectError(409, 'This package attempt already has a correction. Refresh the job list.');
  return job.id as string;
}

export async function invalidatePackageSuffix(client: Client, revision: string, binding: PackageBinding, child: string) {
  if (!binding.correction) return;
  await client.query(
    `UPDATE public.jobs SET auto_review=auto_review || jsonb_build_object('invalidated_by',$3::text)
       WHERE checkpoint_revision_id=$1 AND id<>$3::uuid AND definition_snapshot ? 'package_execution'
         AND (definition_snapshot->'package_execution'->>'order')::int >= $2
         AND NOT (auto_review ? 'invalidated_by')`, [revision, binding.order, child]);
}

export async function packageReleaseEnabled(client: Client, revision: string) {
  return Boolean((await client.query(
    `SELECT 1 FROM public.checkpoint_revisions r WHERE id=$1
       AND to_jsonb(r)->'plan_release'->>'package_execution'='1'`, [revision])).rowCount);
}

export async function requireFinishedPackages(client: Client, revision: string) {
  return (await finishedPackageProof(client, revision))?.candidate ?? null;
}

export async function finishedPackageProof(client: Client, revision: string,
  binding?: { operation: string; plan_hash: string; fingerprint: string; provisional?: boolean; readOnly?: boolean }) {
  const lock = !binding?.readOnly;
  if (!await packageReleaseEnabled(client, revision)) return null;
  const jobs = await packageJobs(client, revision);
  const latest = jobs.at(-1);
  const { rows: [released] } = await client.query(
    `SELECT jsonb_array_length(development_plan->'work_packages') AS total,
      development_plan, plan_release FROM public.checkpoint_revisions WHERE id=$1`,
    [revision]);
  if (!latest || latest.receipt?.state !== 'finished' || jobs.length !== released?.total ||
      jobs.some((job, i) => {
        if (!verifiedPackage(job) || job.binding.order !== i + 1) return true;
        const { correction, recheck_job, source_job } = job.binding;
        if (job.parent_job_id && !correction && !recheck_job) return false; // M170.20 correction
        return (correction ? correction.predecessor_job : source_job) !== (jobs[i - 1]?.id ?? (i === 0 ? released.plan_release.fixes?.review.job ?? null : null));
      }) || !await validDevelopmentBinding(client, latest.id, lock, binding?.provisional))
    throw new ProjectError(409, 'Finish the released CODE packages with verified evidence first.');
  if (binding && (released.plan_release.plan_hash !== binding.plan_hash ||
      released.plan_release.target_fingerprint !== binding.fingerprint ||
      planHash(released.development_plan, revision) !== binding.plan_hash ||
      jobs.some(job => job.git_operation_id !== binding.operation || job.binding.plan_hash !== binding.plan_hash) ||
      !(await allBound()))) throw new ProjectError(409, 'The complete CODE package proof no longer matches the approved plan and Git operation.');
  return { candidate: latest.receipt.output_candidate!, jobs: jobs.map(job => job.id),
    evidence: jobs.map(job => ({ job: job.id, package: job.binding.id, receipt: job.receipt })), plan: released.development_plan as CheckpointPlan };

  async function allBound() {
    for (const job of jobs) if (!await validDevelopmentBinding(client, job.id, lock, binding?.provisional)) return false;
    return true;
  }
}

export async function requirePackageReview(client: Client, revision: string, acceptance: string, head: string, tree: string) {
  const { rows: [latest] } = await client.query<{ id: string; assigned: PackageRegression[] }>(
    `SELECT id, definition_snapshot->'package_review'->'regressions' AS assigned FROM public.jobs WHERE checkpoint_revision_id=$1 AND job_type='REVIEW'
       AND definition_snapshot ? 'package_review' ORDER BY created_at DESC, id DESC LIMIT 1`, [revision]);
  const regressions = await packageRegressions(client, revision);
  if (!latest && !regressions.length) return;
  const row: Acceptance | null = await readAcceptance(client, revision);
  const state = row?.criterion_state;
  if (row?.id !== acceptance || !latest || state?.review?.job !== latest.id || !state.verified ||
      state.snapshot?.head !== head || state.snapshot?.tree !== tree || state.review_blocked ||
      !isDeepStrictEqual(latest.assigned, regressions))
    throw new ProjectError(409, 'Finish the package REVIEW and resolve blocking or unverified technical evidence first.');
}

export async function packageAssignment(client: Client, proof: Proof, project: string, parent: string | null,
  automatic: boolean, source: string | undefined, request: Correction | undefined, bound?: RunCorrection) {
  const plan = proof.definition_snapshot.development_plan as CheckpointPlan | undefined;
  const release = proof.definition_snapshot.plan_release as PlanRelease | undefined;
  if (release?.package_execution !== 1 || !plan?.work_packages.length) return;
  const jobs = await packageJobs(client, proof.revision_id);
  const latest = jobs.at(-1);
  if (release.revision_id !== proof.revision_id || release.base_commit !== proof.base_commit ||
      release.plan_hash !== planHash(plan, proof.revision_id) || release.code_profile !== proof.code_profile)
    throw new ProjectError(409, 'The released package plan or workspace profile changed.');
  if (latest && (latest.git_operation_id !== proof.id || latest.assigned_agent_id !== proof.agent_id ||
      latest.workspace_id !== release.workspace_id || latest.working_directory !== proof.worktree ||
      latest.binding.plan_hash !== release.plan_hash)) throw new ProjectError(409, 'Package worktree binding changed.');

  await requireIdleDevelopment(client, project);
  let index = 0;
  const fixes = release.fixes && await activeFixesBasis(client, project, String(proof.definition_snapshot.checkpoint_id),
    proof.revision_id, release.fixes);
  if (release.fixes && (!fixes || fixes.approval?.released !== proof.id))
    throw new ProjectError(409, 'The approved Fixes candidate is stale.');
  let input: string | null = release.fixes?.review.candidate ?? null;
  let sourceJob = latest?.id ?? release.fixes?.review.job ?? null;
  let correction: PackageBinding['correction'];
  let recheck: PackageJob | undefined;
  const regressions = await assignedRegressions(client, proof, plan);
  if (source) {
    if (!automatic || latest?.id !== source || !jobs.every(verifiedPackage) ||
        !await validDevelopmentBinding(client, source))
      throw new ProjectError(409, 'The previous package has no current complete proof.');
    index = latest.binding.order;
    input = latest.receipt.output_candidate!;
    recheck = (await packageJobs(client, proof.revision_id, true)).find(job => job.binding.order === index + 1);
    if (parent !== (recheck ? recheck.parent_job_id ?? recheck.id : null))
      throw new ProjectError(409, 'The package recheck must belong to its original primary.');
  } else if (parent) {
    if (!request) throw new ProjectError(400, 'Specify the current package job, finding, evidence and correction scope.');
    const target = jobs.find(job => job.id === request.source_job);
    const blocked = target && (['failed', 'cancelled'].includes(target.status) || target.receipt?.state === 'blocked');
    if (automatic || !latest || !target || (target.parent_job_id ?? target.id) !== parent ||
        (!blocked && !recordedSuccess(target)))
      throw new ProjectError(409, 'Select a current package attempt and its original CODE primary for correction.');
    // The private run exception covers only its blocked current attempt, on
    // the recorded candidate, without REVIEW or recovery-candidate variants.
    if (bound && (bound.operation !== proof.id || target !== latest || !blocked ||
        ['queued', 'running'].includes(target.status) || request.review_job_id || request.recovery_candidate))
      throw new ProjectError(409, 'Only the blocked current package of this private run can be corrected here.');
    index = target.binding.order - 1;
    const predecessor = jobs[index - 1];
    if (index && (predecessor?.binding.order !== index || !jobs.slice(0, index).every(verifiedPackage)))
      throw new ProjectError(409, 'The preceding package must have current verified evidence.');
    const tip = latest.receipt?.output_candidate ?? latest.binding.input_candidate;
    if (request.recovery_candidate && (request.recovery_candidate.length !== proof.base_commit.length * 2 + 1 ||
        index > 0 && request.recovery_candidate !== tip))
      throw new ProjectError(409, 'Recovery to a different candidate requires rechecking from the first package.');
    input = request.recovery_candidate ?? tip;
    sourceJob = target.id;
    if (request.review_job_id) {
      const row = await readAcceptance(client, proof.revision_id, proof.id);
      const snapshot = reviewSnapshot(proof.revision_id, String(proof.definition_snapshot.acceptance_criteria),
        proof.definition_snapshot.advisory_visual_review);
      const reviewed = row?.state === 'ready' && tip === row.candidate_head + ':' + row.candidate_tree
        ? await verifiedReview(client, request.review_job_id, snapshot, proof, row,
          row.criterion_state?.review?.job === request.review_job_id ? row.criterion_state.review.attempt : row.attempt)
        : undefined;
      if (!reviewed || (request.recovery_candidate && request.recovery_candidate !== tip))
        throw new ProjectError(409, 'Use a current verified REVIEW of the same candidate.');
      if (!reviewed.findings.some(finding => finding.regression?.work_package_id === target.binding.id) &&
          !regressions.some(test => test.work_package_id === target.binding.id &&
            reviewed.regressions?.some(result => result.id === test.id && result.status !== 'pass')))
        throw new ProjectError(409, 'This REVIEW has no reproduced regression for the selected package.');
    }
    correction = { request, tip_job: latest.id, predecessor_job: predecessor?.id ?? null, ...(bound && { run: bound }) };
  } else if (!automatic || latest || request) {
    throw new ProjectError(409, 'Primary CODE packages are assigned in released order.');
  }
  if (bound && !correction) {
    throw new ProjectError(409, 'Only the blocked current package of this private run can be corrected here.');
  }
  const item = plan.work_packages[index];
  const profile = release.package_profiles[index];
  if (!item || profile?.id !== item.id) throw new ProjectError(409, 'No matching released package profile.');
  const packages = requireCapacity(plan, regressions);
  const { tests, regressionTests } = packageCases(packages, plan.core_tests, regressions, index);
  const criteria = reviewSnapshot(proof.revision_id, String(proof.definition_snapshot.acceptance_criteria)).criteria;
  const ids = new Set([...tests, ...regressionTests].map(test => test.criterion_id));
  const binding: PackageBinding = { id: item.id, order: item.order, plan_hash: release.plan_hash,
    input_candidate: input, source_job: sourceJob, core_test_ids: tests.map(test => test.id),
    ...(regressionTests.length && { regression_ids: regressionTests.map(test => test.id) }),
    ...(correction && { correction }), ...(recheck && { recheck_job: recheck.id }) };
  const predecessor = plan.work_packages[index - 1];
  const findings = fixes && fixes.approval?.consolidation.assignments.filter(assigned =>
    assigned.action === 'correct' && assigned.package === item.id ||
    assigned.action === 'investigate' && tests.some(test => test.id === assigned.test));
  return { binding, profile, item, tests, regressionTests, findings, criteria: criteria.filter(criterion => ids.has(criterion.id)),
    predecessor: predecessor && { id: predecessor.id, expected_artifacts: predecessor.expected_artifacts } };
}

export const packagePrompt = `Implement the assigned work package and run its released verification and core tests. Use the existing revision worktree and the files from the verified predecessor. Follow the released test actions, preconditions, expected results and evidence requirements. Record unavailable checks with the reason. Keep the approved tests and expectations intact. Leave Git metadata, main and integration commits untouched.

Run work_package.verification and every assigned core and regression test yourself while working. Then declare one structured check for every verification_command_ids entry: id is the approved ID (@package for work_package.verification) and command is one self-contained, non-interactive POSIX sh command, run from the revision worktree, that performs exactly that test and exits 0 only if the released expected result holds. For a test expecting failure, assert the expected outcome and exit 0 only if the assertion passes. Do not print markers or compute Git snapshots; the agent does this. After your turn the agent runs each declared check itself, in order, in this job's sandbox with the same permissions. It records the exit status and the Git HEAD and tree before and after each check. Missing, failing, unauthorized or candidate-changing checks block the package. Checks must not modify the candidate: keep temporary artifacts in TMPDIR or Git-ignored paths. Keep commands concise (4096 bytes each, 96 KiB total encoded check evidence). Leave no candidate edits after your final verification.

Return only a JSON object in your final message with version (2), limitations (an array of open limitations), checks (an array of objects with id and command, one per verification_command_ids entry) and cases (an array containing exactly the assigned core and regression test IDs). Each case has id, status (pass, fail or unavailable), evidence (concrete observed result) and limitations (array). Use empty arrays for no limitations. Keep @package out of cases. For no assigned tests return an empty cases array. The agent records executed commands, exit codes and candidates separately. Do not include secrets or sensitive data in commands or evidence.`;

function readReceipt(result: string | null) {
  if (!result) return null;
  try {
    const parsed = receiptSchema.safeParse(JSON.parse(result));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function verificationCommandIds(binding: PackageBinding) {
  return ['@package', ...binding.core_test_ids, ...(binding.regression_ids ?? [])];
}

function matchingIds(actual: string[], expected: string[]) {
  return actual.length === expected.length && new Set(actual).size === expected.length &&
    actual.every(id => expected.includes(id));
}

// With declared checks (receipt version 2) every command must be the
// agent's own execution of exactly the declared command under this package
// contract, with expectation exit 0 and an unchanged candidate around it.
// Without checks, a stored legacy receipt keeps its original validation.
export function commandIssue(binding: PackageBinding, commands: PackageCommands | null | undefined, candidate: string,
  checks?: { id: string; command: string }[]) {
  const own = commands?.find(command => command.id === '@package');
  if (!own) return 'Missing @package verification command.';
  if (own.exit_code !== 0) return `@package verification failed with exit code ${own.exit_code}.`;
  if (own.candidate !== candidate) return '@package verification refers to another candidate.';
  if (!commands || !matchingIds(commands.map(command => command.id), verificationCommandIds(binding)) ||
      commands.some(command => command.exit_code !== 0 || command.candidate !== candidate))
    return 'Missing, failed or mismatched agent command evidence.';
  if (checks && commands.some(command => command.runner !== 'agent' || command.package !== binding.id ||
      command.plan_hash !== binding.plan_hash || command.expected_exit_code !== 0 ||
      command.start_candidate !== candidate || command.end_candidate !== candidate ||
      checks.find(check => check.id === command.id)?.command !== command.command))
    return 'Agent check evidence is not bound to the package contract, the declared check or an unchanged candidate.';
  if (commands.some(command => command.runner === 'agent' &&
      (command.start_candidate !== candidate || command.end_candidate !== candidate)))
    return 'Agent check evidence refers to a changed candidate.';
}

export function packageEvidence(binding: PackageBinding, input: {
  result: string | null; candidate: string | null; commands: PackageCommands | null; session: string | null;
  resolved: { model?: { value?: string }; reasoning_effort?: { value?: string } } | null;
  identityMismatch: boolean; stopped: boolean; successful: boolean;
}) {
  const report = readReceipt(input.result);
  const ids = verificationCommandIds(binding).slice(1);
  let detail: string | undefined;
  if (input.stopped || !input.successful) detail = 'CODE package cancelled or failed.';
  else if (!input.session || !input.resolved?.model?.value || !input.resolved.reasoning_effort?.value || input.identityMismatch)
    detail = 'CODE package model, reasoning or session evidence is missing or inconsistent.';
  else if (!input.candidate) detail = 'Missing agent Git candidate observation.';
  else if (!report || !matchingIds(report.cases.map(test => test.id), ids))
    detail = 'Missing or inconsistent receipt for the assigned test IDs.';
  else if (report.version !== 2)
    detail = 'Legacy receipt without declared checks. New package evidence requires agent-executed version 2 checks.';
  else if (report.limitations.length || report.cases.some(test => test.status !== 'pass' || test.limitations.length))
    detail = 'An assigned test failed, has open limitations or refers to another candidate.';
  else detail = commandIssue(binding, input.commands, input.candidate, report.checks);
  return { verified: detail === undefined, detail, report, commands: input.commands };
}

async function advance(client: Client, project: Project, source: PackageJob) {
  requireWritableProject(project);
  await requireNoRelease(client, project.id);
  await requireNoAcceptance(client, project.id);
  const proof = await codeWorktree(client, project.id, source.checkpoint_revision_id, source.workspace_id, true);
  if (!proof || proof.id !== source.git_operation_id) throw new ProjectError(409, 'Package worktree changed.');
  const previous = (await packageJobs(client, source.checkpoint_revision_id, true))
    .find(job => job.binding.order === source.binding.order + 1);
  return jobAction(project.id, source.checkpoint_revision_id, {
    ...(previous && { parent_job_id: previous.parent_job_id ?? previous.id }),
    job_type: 'CODE', workspace_id: source.workspace_id, agent_id: source.assigned_agent_id,
    title: 'Implement next work package',
  }, false, true, undefined, undefined, source.id)(client, project);
}

// Under the same project lock and transaction as the authenticated finish.
export async function finishPackage(client: Client, job: string, evidence: ReturnType<typeof packageEvidence>) {
  const { rows: [source] } = await client.query<PackageJob & { total: number }>(
    `SELECT ${packageJobFields}, jsonb_array_length(definition_snapshot->'development_plan'->'work_packages') AS total
     FROM public.jobs WHERE id=$1`, [job]);
  const { rows: [project] } = await client.query<Project & { auto_workflow: boolean }>('SELECT * FROM public.projects WHERE id=$1', [source.project_id]);
  const save = (update: object) => client.query(
    'UPDATE public.jobs SET auto_review=auto_review || $2::jsonb WHERE id=$1', [job, update]);
  await save({ ...evidence, state: 'blocked' });
  const milestone = await currentMilestoneReview(client, source.git_operation_id);
  if (!evidence.verified) return;
  if (!await validDevelopmentBinding(client, job)) {
    await save({ verified: false, detail: 'The released package binding changed.' });
    return;
  }
  if (source.binding.order === source.total) {
    await save({ state: 'finished' });
    if (milestone) {
      const bounded = await checkRunOperation(client, source.git_operation_id);
      if (!bounded || bounded.problem) return;
      await client.query('SAVEPOINT package_inspection');
      try {
        await checkReviewCandidate(client, source.project_id, source.checkpoint_revision_id, 'before_review');
      } catch (error) {
        await client.query('ROLLBACK TO SAVEPOINT package_inspection');
        if (!(error instanceof ProjectError)) throw error;
        await recordRunFailure(client, source.git_operation_id, error.message);
      }
      await client.query('RELEASE SAVEPOINT package_inspection');
    }
    const fixes = (await codeWorktree(client, source.project_id, source.checkpoint_revision_id,
      source.workspace_id))?.definition_snapshot.plan_release as PlanRelease | undefined;
    if (fixes?.fixes) {
      await client.query('SAVEPOINT fixes_repeat');
      try {
        await prepareFixesRepeat(client, source.project_id, fixes.fixes.review);
      } catch (error) {
        await client.query('ROLLBACK TO SAVEPOINT fixes_repeat');
        if (!(error instanceof ProjectError)) throw error;
        await client.query(`UPDATE public.jobs SET auto_review=auto_review || jsonb_build_object('detail',$2::text) WHERE id=$1`,
          [job, error.message]);
      }
      await client.query('RELEASE SAVEPOINT fixes_repeat');
    }
    return;
  }

  if (milestone && (await checkRunOperation(client, source.git_operation_id))?.problem) return;
  const quota = !project.readonly && !project.archived && await enforceReserve(client, project);
  if (quota || !project.auto_workflow) {
    await save({ state: 'paused', resume: randomUUID(), detail: quota || 'Auto-Workflow paused after a verified CODE package.' });
    return;
  }
  await client.query('SAVEPOINT package_successor');
  try {
    const next = await advance(client, project, source);
    await save({ state: 'advanced', job_id: next.id });
  } catch (error) {
    await client.query('ROLLBACK TO SAVEPOINT package_successor');
    await save({ state: 'paused', resume: randomUUID(),
      detail: error instanceof ProjectError ? error.message : 'The verified package successor could not be queued.' });
  }
  await client.query('RELEASE SAVEPOINT package_successor');
}

export async function resumePackages(client: Client, project: Project & { auto_workflow: boolean }, revision: string, token: string) {
  if (!await hasPackageSchema(client)) return;
  const source = (await packageJobs(client, revision)).at(-1);
  if (!source) return;
  if (!project.auto_workflow || source.project_id !== project.id || !token || source.receipt?.resume !== token ||
    source.receipt.state !== 'paused' || source.receipt.verified !== true)
    throw new ProjectError(409, 'Package pause superseded or Auto-Workflow disabled.');
  const next = await advance(client, project, source);
  await client.query(`UPDATE public.jobs SET auto_review=auto_review ||
    jsonb_build_object('state','advanced','job_id',$2::text,'resumed_at',clock_timestamp()) WHERE id=$1`, [source.id, next.id]);
  return { revision, job_id: next.id, action: 'CODE' };
}
