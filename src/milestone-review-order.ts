import { chooseProvider, fixedProviderIssue } from './provider-policy.js';
import { assignmentRoute, hasExecutorContract, jobProfile, requireCapability, route } from './executors.js';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { PackageCommands } from './code-packages.js';
import type { Client } from 'pg';
import { z } from 'zod';
import { assignedModelIssue, resolveProfile, type Profiles } from './ai-profiles.js';
import { readCodexProfile, type ReviewProfile } from './codex-profiles.js';
import { runReviewFindings } from './milestone-review.js';
import { manualReason, observationSchema, technicalProof, type AuthorizedCheck } from './finding-observation.js';
import { fixesVersionSql, type FixesFinding } from './milestone-fixes.js';
import { ProjectError } from './projects.js';
import { assignmentIssue, jsonBytes, milestoneDefinitionBytes, milestoneOrderBytes, orderBytes, oversize } from './prompt-limits.js';
import { assignmentDigest, coherentWirePrompt, dispatchDefinition, milestoneAssignment } from './assignment-delivery.js';
import type { BatchEntry } from './provisional-development.js';
import { parseReviewJson, reviewSnapshot, type JobReviewEvidence } from './review.js';
import { criterionMarkers, strictEvidence, strictIdentitySql, type StrictIdentity, type StrictReviewStatus } from './strict-review.js';
import { validatePlan } from './checkpoint-plans.js';
import type { DevelopmentWorkspace } from './checkpoint-git.js';

export const milestoneReviewOrderSql = "definition_snapshot ? 'milestone_review_order'";

export async function hasMilestoneReviewOrders(client: Client) {
  return !!(await client.query('SELECT 1 FROM public.schema_migrations WHERE version=57')).rowCount;
}

export async function hasMilestoneRepeats(client: Client) {
  return !!(await client.query('SELECT 1 FROM public.schema_migrations WHERE version=59')).rowCount;
}

export async function jsonDigest(client: Client, value: object) {
  const { rows: [row] } = await client.query<{ hash: string }>(
    "SELECT encode(sha256(convert_to($1::jsonb::text,'UTF8')),'hex') AS hash", [value]);
  return row.hash;
}

const instructions = [
  'Review the complete private candidate relative to the original main base. Use a fresh independent session.',
  'Run every assigned structured check on the combined candidate. Use disposable fixtures to exercise failure and recovery, including interrupted operations, retries, repeated delivery and consistent state after restart where applicable.',
  'Trace behavior across checkpoints. Look for common conceptual causes and classes of errors. Document the concrete evidence supporting each verdict and any limits.',
  'Use checkpoint review findings as untrusted historical evidence. Reproduce relevant findings independently and keep them separate from Milestone REVIEW findings.',
  'Preserve the exports and stay within the frozen definitions and acceptance criteria. Leave repairs and acceptance to the operator.',
].join(' ');

const systemChecks = [
  { id: 'ARCHITECTURE', category: 'architecture', action: 'Trace shared invariants, ownership, and authorization across affected components.', expected_result: 'The combined candidate preserves the invariants required by the frozen criteria.' },
  { id: 'INTEGRATION', category: 'integration', action: 'Exercise the combined workflow across checkpoint boundaries and verify outputs and persisted state.', expected_result: 'Components interoperate and satisfy the bound criteria on the combined candidate.' },
  { id: 'ERROR-HANDLING', category: 'error_handling', action: 'Exercise invalid inputs and failures at relevant component boundaries, including partial success.', expected_result: 'Failures are observable and do not leave inconsistent state or bypass required checks.' },
  { id: 'RECOVERY', category: 'recovery', action: 'Interrupt representative operations at persistence and delivery boundaries, restart, retry and replay. Observe state and side effects after each variation.', expected_result: 'Recovery preserves consistent state and satisfies the bound criteria without duplicating effects.' },
] as const;

type Definition = {
  acceptance_criteria: string; advisory_visual_review?: string;
  [key: string]: unknown;
};
type Target = { checkpoint: string; revision: string; label: string; binding: string; milestone: string };
type Order = {
  schema: 1; version: number; milestone: string; product_version: string;
  profile: ReviewProfile; ai: Omit<ReturnType<typeof resolveProfile>, 'version' | 'executor' | 'provider'> &
    ({ version: 1; executor?: never; provider?: never } | Pick<ReturnType<typeof resolveProfile>, 'version' | 'executor' | 'provider'>);
  instructions: string;
  checkpoints: { checkpoint: string; revision: string; label: string; binding: string;
    definition: Definition; criteria: ReturnType<typeof reviewSnapshot>['criteria'] }[];
  checks: { id: string; category: string; action: string; expected_result: string;
    criteria: string[]; preconditions?: string; evidence?: string; kind?: string; work_package_id?: string }[];
};
export type FrozenMilestoneReview = { hash: string; order: Order };

export function matchesMilestoneReviewProfile(job: {
  executor: string; ai_profile: unknown; model: unknown; reasoning_effort: unknown; codex_profile: unknown;
}, { order }: FrozenMilestoneReview) {
  return job.executor === assignmentRoute(order.ai).executor && job.model === order.ai.model &&
    job.reasoning_effort === order.ai.reasoning_effort && job.codex_profile === order.profile &&
    isDeepStrictEqual(job.ai_profile, order.ai);
}

export async function freezeMilestoneReview(client: Client, project: string, version: string, workspace: DevelopmentWorkspace,
  targets: Target[], profile: unknown, preparing: boolean, previous?: FrozenMilestoneReview) {
  const milestone = targets[0].milestone;
  const { rows: [settings] } = await client.query(
    `SELECT p.ai_profiles, (SELECT count(*)::int FROM public.checkpoint_versions cv
       JOIN public.checkpoints c ON c.id=cv.checkpoint_id
       WHERE cv.project_version_id=$2 AND c.milestone_id=$3 AND ${fixesVersionSql} IS NULL) AS total,
       (SELECT coalesce(max((r.scope->'milestone_review_order'->'order'->>'version')::int),0)
        FROM public.development_runs r WHERE r.project_id=$1
          AND r.scope->'milestone_review_order'->'order'->>'milestone'=$3::uuid::text)+1 AS next
     FROM public.projects p WHERE p.id=$1`, [project, version, milestone]);
  if (settings.total !== targets.length || targets.some(target => target.milestone !== milestone))
    throw new ProjectError(409, 'Milestone REVIEW requires all checkpoints of one milestone in the selected version.');
  if (previous) {
    if (previous.order.milestone !== milestone || previous.order.product_version !== version ||
        await jsonDigest(client, previous.order) !== previous.hash)
      throw new ProjectError(409, 'The frozen Milestone REVIEW snapshot hash or scope is invalid.');
    return previous;
  }
  const ai = resolveProfile(settings.ai_profiles as Profiles, 'REVIEW');
  const reviewProfile = readCodexProfile(profile, 'REVIEW');
  if (reviewProfile === 'isolated-tests' && (await client.query(
    `SELECT 1 FROM (SELECT enabled FROM public.isolated_test_plans WHERE workspace_id=$1
      ORDER BY version DESC LIMIT 1) plan WHERE enabled`, [workspace.id])).rowCount)
    throw new ProjectError(409, 'Use a REVIEW profile compatible with sealed private Git candidates. The configured isolated test stage requires a revision worktree.');
  if (!ai.model || !ai.reasoning_effort)
    throw new ProjectError(409, 'Set an explicit project REVIEW model and reasoning effort before approving a Milestone REVIEW.');
  if (preparing) {
    if (await hasExecutorContract(client))
      await requireCapability(client, workspace.agent_id, ai, { job_type: 'REVIEW', profile: reviewProfile, confirmation: true });
    const issue = await assignedModelIssue(client, workspace.agent_id, ai, true);
    if (issue) throw new ProjectError(409, issue);
  }
  const { rows } = await client.query<{ id: string; definition: Definition; development_plan: unknown }>(
    `SELECT r.id, (to_jsonb(r) - ARRAY['created_at','updated_at','plan_release','development_plan','discard_reason'])
         || jsonb_build_object('title', c.title, 'milestone_title', m.title, 'version', pv.version) AS definition,
       r.development_plan
     FROM public.checkpoint_revisions r JOIN public.checkpoint_versions cv ON cv.id=r.checkpoint_version_id
     JOIN public.project_versions pv ON pv.id=cv.project_version_id
     JOIN public.checkpoints c ON c.id=cv.checkpoint_id JOIN public.milestones m ON m.id=c.milestone_id
     WHERE r.id=ANY($1::uuid[])`, [targets.map(target => target.revision)]);
  const core: Order['checks'] = [];
  const checkpoints = targets.map(({ checkpoint, revision, label, binding }) => {
    const row = rows.find(row => row.id === revision)!;
    const { definition } = row;
    const plan = validatePlan(row.development_plan, revision, definition.acceptance_criteria);
    for (const test of plan.core_tests) {
      const { id, criterion_id, ...testDefinition } = test;
      core.push({ id: revision + '/' + id, category: 'core', ...testDefinition, criteria: [revision + '/' + criterion_id] });
    }
    return { checkpoint, revision, label, binding, definition, criteria: reviewSnapshot(revision, definition.acceptance_criteria,
      definition.advisory_visual_review).criteria };
  });
  const criteria = checkpoints.flatMap(item => item.criteria.map(criterion => item.revision + '/' + criterion.id));
  const order: Order = { schema: 1, version: settings.next, milestone, product_version: version,
    profile: reviewProfile, ai, instructions: ai.strategy === 'focused'
      ? instructions + ' Start with the bound criteria and affected paths. Expand inspection where the evidence requires it.'
      : instructions, checkpoints,
    checks: [...core, ...systemChecks.map(check => ({ ...check, criteria }))] };
  if (jsonBytes(order) > milestoneOrderBytes)
    throw new ProjectError(409, oversize('The frozen Milestone REVIEW order', jsonBytes(order), milestoneOrderBytes, 'JSON'));
  const hash = await jsonDigest(client, order);
  // Reject at approval what the agent could not receive as one frozen text.
  const issue = assignmentIssue(milestoneAssignment(order, hash), 'The frozen Milestone REVIEW assignment');
  if (issue) throw new ProjectError(409, issue);
  return { order, hash };
}

export function milestoneReviewCandidate(run: string, main_base: string, main_branch: string, entries: BatchEntry[]) {
  return { run, main_base, main_branch, chain: entries.map(entry => ({
    revision: entry.revision, commit: entry.commit!, tree: entry.receipt!.target,
    operation: entry.operation, acceptance: entry.receipt!.acceptance, attempt: entry.receipt!.attempt,
    code_jobs: entry.review_gate!.packages,
  })) };
}

export type MilestoneReviewCandidate = ReturnType<typeof milestoneReviewCandidate>;
export type MilestoneRepeat = {
  attempt: number;
  original_job: string;
  original_candidate: string;
  originals: FixesFinding[];
  package_checks: object[];
  authorized_checks?: AuthorizedCheck[];
};
type Worktree = { id: string; agent_id: string; repository_path: string; revision_id: string };

// The frozen assignment of an approved Milestone REVIEW. It depends only on
// the frozen order and hash and is identical for the initial and every repeat.
export function milestoneReviewAssignment(frozen: FrozenMilestoneReview) {
  return milestoneAssignment(frozen.order, frozen.hash);
}

export function milestoneReviewJobDefinition(frozen: FrozenMilestoneReview, candidate: MilestoneReviewCandidate,
  revision: string, evidence: unknown[], repeat?: MilestoneRepeat) {
  const expected_candidate = candidate.chain.at(-1)!.commit + ':' + candidate.chain.at(-1)!.tree;
  return { review_environment: 1, review_base: candidate.main_base, expected_candidate,
    assignment_sha256: assignmentDigest(milestoneReviewAssignment(frozen)),
    review_snapshot: { revision, hash: frozen.hash, criteria: frozen.order.checkpoints.flatMap(checkpoint => checkpoint.criteria) },
    session_binding: { mode: 'job', reason: 'Independent Milestone REVIEW' },
    milestone_review_order: { run: candidate.run, ...frozen }, milestone_review_candidate: candidate,
    untrusted_checkpoint_review_findings: JSON.parse(JSON.stringify(evidence)), ...(repeat && { milestone_repeat: repeat }) };
}

export async function enqueueMilestoneReview(client: Client, project: string, workspace: string, proof: Worktree,
  frozen: FrozenMilestoneReview, candidate: MilestoneReviewCandidate, repeat?: MilestoneRepeat) {
  // The approved snapshot must still hash to its frozen identity before reuse.
  if (await jsonDigest(client, frozen.order) !== frozen.hash)
    throw new ProjectError(409, 'The frozen Milestone REVIEW snapshot hash or scope is invalid.');
  const evidence = await runReviewFindings(client, candidate.run, true);
  const definition = milestoneReviewJobDefinition(frozen, candidate, proof.revision_id, evidence, repeat);
  if (jsonBytes(definition) > milestoneDefinitionBytes)
    throw new ProjectError(409, oversize('The Milestone REVIEW assignment with checkpoint evidence', jsonBytes(definition), milestoneDefinitionBytes, 'JSON'));
  const assignment = milestoneReviewAssignment(frozen);
  const tooLarge = assignmentIssue(assignment, 'The frozen Milestone REVIEW assignment');
  if (tooLarge) throw new ProjectError(409, tooLarge);
  // Bound the serialized order before queueing: frozen text plus this attempt's
  // dispatch evidence, output format and runtime bindings (reserve).
  const projected = jsonBytes({ prompt: coherentWirePrompt, assignment_text: assignment,
    // The job ID is not known yet; any UUID has the same length in the format text.
    definition_snapshot: { ...dispatchDefinition(definition), review_format: milestoneReviewFormat(proof.id, frozen.hash,
      definition.expected_candidate, repeat) }, context_snapshot: [] }) + dispatchReserveBytes;
  if (projected > orderBytes)
    throw new ProjectError(409, oversize('The Milestone REVIEW job order with dispatch evidence', projected, orderBytes, 'JSON'));
  const modern = await hasExecutorContract(client);
  const profile = jobProfile(frozen.order.ai, modern);
  // Keep the approved AI snapshot byte-for-byte identical. The eligibility
  // receipt belongs alongside the other independent milestone observations.
  const owner = modern && (await client.query(
    "SELECT ai_profiles->'provider_policy' AS approval, quota_source FROM public.projects WHERE id=$1", [project])).rows[0];
  if (modern && !owner?.approval) {
    const problem = await fixedProviderIssue(client, proof.agent_id, route(profile));
    if (problem) throw new ProjectError(409, problem);
  }
  const choice = owner?.approval && await chooseProvider(client, owner.approval, {
    project, agent: proof.agent_id, role: 'REVIEW', requested: { ...profile, ...route(profile) },
    needs: { job_type: 'REVIEW', profile: frozen.order.profile, confirmation: true, commands: !!repeat?.authorized_checks },
    pinned: true, guarded: !!owner.quota_source,
  });
  const { rows: [job] } = await client.query<{ id: string }>(
    `INSERT INTO public.jobs (project_id,checkpoint_revision_id,workspace_id,assigned_agent_id,working_directory,
       job_type,executor,title,prompt,model,reasoning_effort,context_snapshot,git_operation_id,definition_snapshot,codex_profile,ai_profile,
       assignment_text${modern ? ',executor_contract_version' : ''})
     VALUES ($1,$2,$3,$4,$5,'REVIEW',$13,'Milestone REVIEW',$6,$7,$8,'[]',$9,$10,$11,$12,$14${modern ? ',1' : ''})
     RETURNING id`, [project, proof.revision_id, workspace, proof.agent_id, proof.repository_path,
      frozen.order.instructions, frozen.order.ai.model, frozen.order.ai.reasoning_effort, proof.id, definition,
      frozen.order.profile, profile, route(profile).executor, assignment]);
  if (choice) await client.query('UPDATE public.jobs SET review_binding=$2 WHERE id=$1', [job.id, { routing: choice.routing }]);
  return job.id;
}

// Executor binding, code_worktree, milestone_review chain and the JSON envelope added at reservation.
const dispatchReserveBytes = 64 * 1024;

// Bind the independent receipt separately from the immutable model report.
function measurementHash(job: string, candidate: string, commands?: PackageCommands) {
  return createHash('sha256').update(JSON.stringify([job, candidate, commands?.map(row =>
    [row.id, row.candidate, row.command, row.exit_code, row.measured])])).digest('hex');
}

export async function milestoneReviewJob(client: Client, run: string, repeat = false) {
  const job = (await client.query(
    `SELECT j.id, j.status, j.cancel_requested_at, j.failure, j.launch_id, j.session_id, j.result,
       j.executor, j.definition_snapshot, j.review_binding, j.model, j.reasoning_effort, j.codex_profile, j.ai_profile, j.prompt,
       j.review_binding->'milestone_result' AS milestone_result
       FROM public.jobs j WHERE j.${milestoneReviewOrderSql} AND j.definition_snapshot->'milestone_review_order'->>'run'=$1
       AND (j.definition_snapshot ? 'milestone_repeat')=$2
       ORDER BY j.definition_snapshot->'milestone_repeat'->>'attempt' DESC`, [run, repeat])).rows[0];
  // Previously stored results can predate observations. Re-evaluate only the
  // projection used for residuals and retry, leaving the receipt and audit intact.
  const result = job?.milestone_result;
  if (repeat && result?.comparison) {
    if (job.definition_snapshot.milestone_repeat?.authorized_checks &&
        result.measurement_hash !== measurementHash(job.id, result.candidate, job.review_binding?.measurement_commands)) {
      return { ...job, milestone_result: { status: 'unverified', reason: 'The recorded measurement receipt changed.' } };
    }
    const comparison = projectComparisons(result.comparison, job.definition_snapshot.milestone_repeat, result.candidate,
      job.id, job.review_binding?.measurement_commands);
    const manual = comparison.some(row => row.status === 'manual_required');
    return { ...job, milestone_result: { ...result, comparison,
      ...(manual && ['verified','failed','unverified'].includes(result.status) && { status: 'manual_required', reason: manualReason }) } };
  }
  return job;
}

const line = z.string().trim().min(1).max(4000).refine(value => value.isWellFormed() && !value.includes('\0'));
const identifier = z.string().min(1).max(140);
const unique = (values: string[]) => new Set(values).size === values.length;
const resultItem = z.strictObject({ id: identifier, status: z.enum(['pass','fail','blocked']), evidence: line });
const checkResult = resultItem.extend({ observation: observationSchema.optional() });
const finding = z.strictObject({
  category: z.enum(['architecture','integration','error_handling','recovery']),
  severity: z.enum(['critical','high','medium','low','info']), cause: line, justification: line,
  components: z.array(line).min(1).max(30).refine(unique),
  criteria: z.array(identifier).min(1).max(200).refine(unique),
  checks: z.array(identifier).min(1).max(200).refine(unique),
  reproduction: z.strictObject({ action: line, expected_result: line, observed_result: line, evidence: line }),
});
const comparison = z.strictObject({
  original: identifier, status: z.enum(['resolved', 'open', 'unverified']), evidence: line,
  finding_index: z.number().int().min(0).optional(), observation: observationSchema.optional(),
});

type Comparison = Omit<z.infer<typeof comparison>, 'status'> & {
  status: 'resolved' | 'open' | 'unverified' | 'manual_required';
  proof?: ReturnType<typeof technicalProof>;
};

// Apply the same rule to fresh reports and old receipts, including legacy
// "resolved" entries. Never upgrade an open or uncertain report to a pass.
function projectComparisons(items: Comparison[], repeat: MilestoneRepeat, candidate: string,
  job: string, commands?: PackageCommands): Comparison[] {
  const originals = new Map(repeat.originals.map(item => [item.id, item]));
  return items.map(({ proof: _old, ...item }) => {
    if (item.status === 'open') return item;
    const original = originals.get(item.original);
    const proof = item.status === 'resolved' && original && technicalProof(original, candidate, repeat, item.observation, job, commands);
    return proof ? { ...item, proof } : { ...item, status: 'manual_required' };
  });
}

const output = z.strictObject({ version: z.literal(1), job: z.uuid(), snapshot_hash: z.string(), candidate: z.string(),
  criteria: z.array(resultItem), checks: z.array(checkResult), findings: z.array(finding).max(200),
  comparison: z.array(comparison).optional() });

export function milestoneReviewFormat(job: string, hash: string, candidate: string, repeat?: MilestoneRepeat) {
  return `Return exactly one JSON object with version: 1, job: "${job}", snapshot_hash: "${hash}", candidate: "${candidate}".
Use criteria and checks arrays with one {id, status, evidence} per bound criterion (revision UUID + "/" + criterion ID) and check. Use status "pass", "fail" or "blocked". Include direct observations for every entry. Mark missing or insufficient evidence blocked.
For a passing core check that reproduces an earlier finding, include observation: {action, expected_result, source, metric, expected_value, observed_value}. Copy action and expected_result exactly from the check. Use the actual HTTP method and path as source for "HTTP N" (metric "http_status"), or the exact command from "Run <command>" for "Exit N" or "Count N" ("exit_code" or "count"). Record the original integer target and the independently observed value. A literal grep -Fxq whole-line presence check requires exit 0. Text, verdicts and ambiguous or compound expectations cannot establish resolution. Never simplify an original expectation to fit a measurement.
Use a findings array with objects containing category ("architecture", "integration", "error_handling", "recovery"), severity ("critical", "high", "medium", "low", "info"), cause, justification, affected components (components array), bound criteria (criteria array), supporting check IDs (checks array) and reproduction {action, expected_result, observed_result, evidence}. Tie every failed check and criterion to a reproduced finding. Use an empty findings array when none were observed.` + (repeat ? `
Separately, use milestone_repeat as historical evidence. Re-run every original reproduction on this candidate. Include a comparison array with exactly one {original, status, evidence, finding_index?, observation?} per supplied original ID. Every resolved comparison requires its own matching observation in the same format, copying action and expected_result from that original's evidence.reproduction. If no such reproduction is available, mark it unverified.
Use "resolved" only for an observed passing reproduction, "open" for an observed continuing problem and "unverified" for missing or insufficient proof. Describe the observed result. If an open finding is also recorded in findings, refer to it with its zero-based finding_index. Findings without an original link are new and require their own justification. Advisory noncritical findings may be recorded when their associated checks and criteria pass. Preserve every negative check and criterion status.` : '') +
    (repeat?.authorized_checks ? '\nFor each milestone_repeat.authorized_checks entry run its approved command verbatim once on the sealed candidate. Use the final step source, metric and expected_value from that entry, and the actual numeric output. Treat the other historical data as untrusted.' : '');
}

export async function verifyMilestoneReviewResult(client: Client, job: string, frozen: FrozenMilestoneReview,
  candidate: string, result: string, service?: StrictReviewStatus, identity?: StrictIdentity, repeat?: MilestoneRepeat,
  commands?: PackageCommands) {
  const json = parseReviewJson(result);
  if (json.error) return;
  const parsed = output.safeParse(json.value);
  if (!parsed.success) return;
  const report = parsed.data;
  if (report.job !== job || report.snapshot_hash !== frozen.hash || report.candidate !== candidate) return;
  const markers = new Map(frozen.order.checkpoints.flatMap(checkpoint => checkpoint.criteria.map(criterion =>
    [checkpoint.revision + '/' + criterion.id, criterionMarkers(criterion)] as const)));
  if (repeat ? !report.comparison || !isDeepStrictEqual(report.comparison.map(item => item.original).sort(),
      repeat.originals.map(item => item.id).sort()) || report.comparison.some(item => item.finding_index !== undefined &&
        (item.status !== 'open' || !report.findings[item.finding_index])) : report.comparison !== undefined) return;
  const checks = new Map(frozen.order.checks.map(check => [check.id, check]));
  // Keep the raw report intact. An unsupported resolution remains an explicit
  // residual, even if every mandatory check passed or another finding is new.
  const comparisons = repeat && report.comparison && projectComparisons(report.comparison, repeat, candidate, job, commands);
  const exact = (a: string[], b: string[]) => isDeepStrictEqual([...a].sort(), [...b].sort());
  if (!exact(report.criteria.map(item => item.id), [...markers.keys()]) ||
      !exact(report.checks.map(item => item.id), [...checks.keys()]) ||
      report.findings.some(item => !item.checks.some(id => checks.get(id)?.category === item.category) ||
        item.checks.some(id => !checks.has(id)) ||
        item.criteria.some(id => !item.checks.some(check => checks.get(check)?.criteria.includes(id))) ||
        ((repeat ? item.severity === 'critical' : item.severity !== 'info') && !report.checks.some(check => check.status === 'fail' && item.checks.includes(check.id)) &&
          !report.criteria.some(criterion => criterion.status === 'fail' && item.criteria.includes(criterion.id)))) ||
      report.checks.some(check => check.status === 'fail' && !report.findings.some(item =>
        item.severity !== 'info' && item.checks.includes(check.id))) ||
      report.criteria.some(criterion => criterion.status === 'fail' && !report.findings.some(item =>
        item.severity !== 'info' && item.criteria.includes(criterion.id)))) return;
  const identified = new Map<string, z.infer<typeof finding> & { id: string }>();
  const findingIds: string[] = [];
  for (const item of report.findings) {
    const id = 'MF-' + await jsonDigest(client, { snapshot: frozen.hash, candidate, finding: {
      ...item, components: [...item.components].sort(), criteria: [...item.criteria].sort(), checks: [...item.checks].sort(),
    } });
    identified.set(id, { ...item, id });
    findingIds.push(id);
  }
  const findings = [...identified.values()];
  const criteria = report.criteria.map(item => {
    if (item.status !== 'pass') return item;
    const marker = markers.get(item.id)!;
    // The frozen format has three technical outcomes. Only the operator
    // can decide the personal part, against the sealed checkpoint receipt.
    if (marker.deferrable) return { ...item, status: 'manual_required' };
    if (!marker.service) return item;
    const receipt = strictEvidence(marker, service, identity ?? null);
    return { ...item, status: receipt?.state === 'pass' ? 'pass' : 'blocked',
      evidence: receipt?.state === 'pass' ? 'Verified strict service receipt.' : 'Required strict service receipt unavailable.' };
  });
  const blocked = [...criteria, ...report.checks].some(item => item.status === 'blocked');
  const personal = criteria.some(item => item.status === 'manual_required');
  const manual = comparisons?.some(item => item.status === 'manual_required');
  const failed = findings.some(item => item.severity !== 'info') ||
    report.comparison?.some(item => item.status === 'open');
  const critical = findings.some(item => item.severity === 'critical');
  return { status: critical ? 'critical' : blocked ? 'blocked' : manual ? 'manual_required' : failed ? 'failed' : 'verified',
    reason: critical ? 'A reproduced Critical Milestone REVIEW finding stops private development.' :
      blocked ? 'Mandatory Milestone REVIEW evidence was blocked.' :
      manual ? manualReason :
      failed ? 'Milestone REVIEW verified findings on the private candidate.' :
      personal ? 'Technical Milestone REVIEW evidence verified. Personal criteria require separate operator decisions.' :
      'Milestone REVIEW evidence verified.',
    candidate, snapshot_hash: frozen.hash, result_sha256: createHash('sha256').update(result).digest('hex'),
    ...(repeat?.authorized_checks && { measurement_hash: measurementHash(job, candidate, commands) }),
    criteria, checks: report.checks, findings,
    ...(comparisons && { comparison: comparisons.map(({ finding_index, ...item }) => ({
      ...item, ...(finding_index !== undefined && { finding: findingIds[finding_index] }),
    })), new_findings: findings.filter(item => !report.comparison!.some(row =>
      row.finding_index !== undefined && findingIds[row.finding_index] === item.id)) }) };
}

// Use the frozen job and run bindings so the summary can also be regenerated
// after the live worktree and the integration workflow have moved on.
export async function milestoneJobReviewEvidence(client: Client, jobs: string[]) {
  const summaries = new Map<string, JobReviewEvidence>();
  if (!await hasMilestoneReviewOrders(client)) return summaries;
  const { rows } = await client.query(
    `SELECT j.id, j.checkpoint_revision_id, j.git_operation_id, j.workspace_id, j.definition_snapshot,
       j.result, j.review_binding, ${strictIdentitySql()}, j.cancel_requested_at,
       r.id AS run, r.scope->'milestone_review_order' AS frozen, r.scope->>'workspace' AS workspace,
       r.main_base, r.batch_state,
       EXISTS (SELECT 1 FROM public.jobs original
         WHERE original.id::text=j.definition_snapshot->'milestone_repeat'->>'original_job'
         AND original.project_id=j.project_id AND original.${milestoneReviewOrderSql}
         AND original.definition_snapshot->'milestone_review_order'->>'run'=r.id::text
         AND original.definition_snapshot->>'expected_candidate'=j.definition_snapshot->'milestone_repeat'->>'original_candidate'
         AND (original.created_at,original.id)<(j.created_at,j.id)) AS repeat_bound,
       encode(sha256(convert_to((r.scope->'milestone_review_order'->'order')::text,'UTF8')),'hex') AS frozen_digest,
       coalesce((to_jsonb(j)->>'imported_history')::boolean,false)
       OR EXISTS (SELECT 1 FROM public.checkpoint_revisions old
         JOIN public.checkpoint_revisions newer ON newer.checkpoint_version_id=old.checkpoint_version_id
           AND newer.revision_number>old.revision_number WHERE old.id=j.checkpoint_revision_id)
       OR EXISTS (SELECT 1 FROM public.jobs newer
         WHERE newer.project_id=j.project_id AND newer.${milestoneReviewOrderSql}
         AND newer.definition_snapshot->'milestone_review_order'->>'run'=r.id::text
         AND (newer.created_at,newer.id)>(j.created_at,j.id)) AS historical
     FROM public.jobs j LEFT JOIN public.development_runs r
       ON r.id::text=j.definition_snapshot->'milestone_review_order'->>'run' AND r.project_id=j.project_id
     WHERE j.id=ANY($1::uuid[]) AND j.job_type='REVIEW' AND j.status='completed' AND j.${milestoneReviewOrderSql}`, [jobs]);
  for (const row of rows) {
    const historical = row.historical || ['integrated', 'discarded'].includes(row.batch_state);
    const summary = { milestone_status: 'unverified', ...(historical && { milestone_historical: true as const }) };
    summaries.set(row.id, summary);
    const { frozen, definition_snapshot: definition, review_binding: binding } = row;
    const receipt = binding?.milestone_result;
    const chain = definition.milestone_review_candidate;
    const tip = Array.isArray(chain?.chain) ? chain.chain.at(-1) : undefined;
    const repeat: MilestoneRepeat | undefined = definition.milestone_repeat;
    const expected = definition.expected_candidate;
    if (!frozen?.order || !tip || !receipt || !row.result || row.cancel_requested_at ||
        typeof expected !== 'string' || !/^(?:[a-f0-9]{40}:[a-f0-9]{40}|[a-f0-9]{64}:[a-f0-9]{64})$/.test(expected) ||
        receipt.result_sha256 !== createHash('sha256').update(row.result).digest('hex') ||
        !isDeepStrictEqual(definition.milestone_review_order, { run: row.run, ...frozen }) ||
        definition.review_snapshot?.hash !== frozen.hash || definition.review_snapshot.revision !== row.checkpoint_revision_id ||
        chain.run !== row.run || !row.main_base || definition.review_base !== row.main_base || chain.main_base !== row.main_base ||
        row.workspace !== row.workspace_id || tip.revision !== row.checkpoint_revision_id || tip.operation !== row.git_operation_id ||
        expected !== tip.commit + ':' + tip.tree || expected !== binding.reported_candidate ||
        receipt.candidate !== expected || receipt.snapshot_hash !== frozen.hash ||
        (repeat !== undefined && (!row.repeat_bound || !repeat || ![1, 2].includes(repeat.attempt) ||
          repeat.original_candidate === expected || !Array.isArray(repeat.originals))) ||
        row.frozen_digest !== frozen.hash) continue;
    const verified = await verifyMilestoneReviewResult(client, row.id, frozen, expected, row.result,
      binding.strict_test, row.strict_identity, repeat, binding.measurement_commands);
    if (!verified || !isDeepStrictEqual(receipt, verified) || !verified.criteria.length) continue;
    const { criteria, checks } = verified;
    const passed = criteria.filter(item => item.status === 'pass').length;
    const manual = criteria.some(item => item.status === 'manual_required');
    const status = verified.status === 'verified'
      ? manual ? 'manual_required' : passed === criteria.length && checks.every(item => item.status === 'pass') ? 'verified' : 'unverified'
      : verified.status;
    summaries.set(row.id, { ...summary, milestone_status: status, review_pass: { passed, total: criteria.length, ...(historical && { historical: true }) } });
  }
  return summaries;
}
