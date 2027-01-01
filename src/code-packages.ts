import { decide, execution, executionBlock } from './result-decision.js';
import { reviewAttempt } from './test-attempts.js';
import { documentIssue } from './prompt-limits.js';
import { testRuntimes } from './test-requirements.js';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { type CheckpointPlan } from './checkpoint-plans.js';
import { ProjectError } from './projects.js';
import { packageText as text, packageScript } from './package-regressions.js';
import { parseReviewJson } from './review.js';

const caseId = z.string().regex(/^(?:[A-Za-z0-9][A-Za-z0-9_-]{0,63}|@package)$/);
const candidate = z.string().regex(/^(?:[a-f0-9]{40}:[a-f0-9]{40}|[a-f0-9]{64}:[a-f0-9]{64})$/);
export const packageCorrectionSchema = z.strictObject({
  supersede_export_test: caseId.optional(), test_runtimes: testRuntimes, source_job: z.uuid(), finding: text, evidence: text, scope: text,
  review_job_id: z.uuid().optional(), recovery_candidate: candidate.optional(),
});
type Correction = z.infer<typeof packageCorrectionSchema>;
// A correction bound to the current slot of a stopped private run (M10.50).
// Only the Development run control path supplies it after operator approval.
export type RunCorrection = { validation?: string; run: string; generation: number; operation: string };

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
const limitations = z.array(text);
const caseFields = { id: caseId, status: z.enum(['pass', 'fail', 'unavailable']), evidence: text, limitations };
// Version 1: model-asserted case candidates plus CLI-observed marker commands.
// Read for stored historical receipts only. Version 2 (M10.40): the model
// declares one structured check per verification ID; the agent executes it.
const receiptSchema = z.discriminatedUnion('version', [
  z.strictObject({ version: z.literal(1), limitations,
    cases: z.array(z.strictObject({ ...caseFields, candidate: candidate.nullable() })).max(100) }),
  z.strictObject({ version: z.literal(2), limitations,
    checks: z.array(z.union([z.strictObject({ id: caseId, command: packageScript }),
      z.strictObject({ id: caseId, same_as: caseId })])).max(101)
      .refine(rows => new Set(rows.map(row => row.id)).size === rows.length),
    cases: z.array(z.strictObject(caseFields)).max(100) }),
]);
type Receipt = z.infer<typeof receiptSchema>;
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const commonTest = z.strictObject({
  git_candidate: candidate.optional(), model_candidate_digest: sha256.optional(),
  candidate_digest: sha256, model_receipt_sha256: sha256, receipt_sha256: sha256, script_sha256: sha256,
});
const commandsSchema = z.array(z.strictObject({ id: caseId, candidate: candidate.nullable(),
  recovery_issue: z.enum(['timeout','infrastructure','runtime_missing','interrupted','cancelled','output_budget','incomparable',
    'program_aborted','invalid_measurement','original_not_reproduced','fix_failed']).optional(),
  execution: execution.optional(), attempt: reviewAttempt.optional(),
  recovery: z.strictObject({ finding: z.string().regex(/^FX-[a-f0-9]{64}$/), runs: z.array(z.strictObject({ receipt: text, values: z.array(z.int()).min(1).max(64) })).length(2) }).optional(),
  command: packageScript, measured: z.int().nonnegative().optional(), exit_code: z.int().min(0).max(255),
  common_test: commonTest.optional(), runner: z.literal('agent').optional(), package: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/).optional(),
  plan_hash: z.string().regex(/^[a-f0-9]{64}$/).optional(), start_candidate: candidate.optional(),
  end_candidate: candidate.optional(), expected_exit_code: z.literal(0).optional() })).min(1);
export type PackageCommands = z.infer<typeof commandsSchema>;

export function boundReviewAttempts(commands: PackageCommands | null | undefined, contract: unknown,
  job: string, execution: string, candidate: string | null) {
  return !commands?.some(row => row.attempt && (!contract || row.attempt.job !== job ||
    row.attempt.execution !== execution || row.candidate !== candidate));
}

// 128 KiB result, up to 2x for JSON separators on the Go wire, plus
// 101 records with 64-byte IDs, three Git observations and paired proofs.
// Shared with REVIEW measurements and paired recovery receipts.
export function parsePackageCommands(input: unknown, strict = false) {
  const invalid = (detail: string) => {
    if (strict) throw new ProjectError(400, detail);
    return null;
  };
  if (input === undefined) return null;
  if (!Array.isArray(input)) return invalid('package_commands must be an array.');
  if (input.length > 101 && input.filter(row => !row?.attempt).length > 101) return invalid(`package_commands has ${input.length} entries, maximum 101.`);
  const parsed = commandsSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return invalid('Invalid ' + ['package_commands', ...issue.path].join('.') + ' (' + issue.code + ').');
  }
  const size = documentIssue('package_commands', JSON.stringify(parsed.data), 416 * 1024);
  if (size) return invalid(size);
  const duplicate = parsed.data.findIndex((row, i, rows) => rows.findIndex(other => other.id === row.id) !== i);
  if (duplicate >= 0) return invalid(`Duplicate package_commands.${duplicate}.id.`);
  return parsed.data;
}

export type PackageBinding = {
  execution_profile?: string;
  verification_only?: true;
  verification_phase?: 'CODE' | 'VALIDATE';
  id: string; order: number; plan_hash: string; input_candidate: string | null;
  source_job: string | null; core_test_ids: string[];
  regression_ids?: string[]; test_runtimes?: string[]; shared_checks?: Record<string, string>;
  correction?: { request: Correction; order_hash?: string; tip_job: string; predecessor_job: string | null; run?: RunCorrection };
  export_correction?: { supersedes: string; replacement: 'EXPORT-PRESERVED'; finding: string;
    candidate: string; document_sha256: string; command: string };
  recheck_job?: string;
};
export function reviewPrefix(plan: CheckpointPlan, count: number) {
  const work_packages = plan.work_packages.slice(0, count);
  return { work_packages, core_tests: plan.core_tests.filter(test =>
    !test.work_package_id || work_packages.some(item => item.id === test.work_package_id)) };
}

const verificationInstructions = `

Verify only the CODE phase now. Even if a released test or criterion combines phases, perform and prove every CODE action, assertion and required local repeat. Apply its preconditions, expected results and evidence requirements to your own run. The later reviewer must independently repeat the checks and supply separate evidence. Never claim your run or the agent's recheck is an independent REVIEW. A future independent REVIEW is not a CODE limitation, globally or per case. Report every failed, skipped or unproven CODE check and its reason. These block the package. If no executable CODE check can be identified, report unavailable. Use pass only with direct evidence.

Runner defaults may differ by role. In each assigned script establish and assert reproducible inputs (child PATH, locale, fixtures, faults) before launch. Verify what the actual target inherits and keep it unchanged during the action. Record setup, observed values and equivalence in case evidence. Preserve frozen requirements and repeat the assigned check on this candidate. Extra tests cannot replace it. If the platform default itself is under test, equivalence is uncertain or infrastructure is missing, report unavailable with the blocker.

Run work_package.verification only when @package is assigned. Run every assigned local core and regression test yourself. VALIDATE items in the acceptance form remain pending for independent verification. Never run or report them as CODE checks. Then declare one structured check for every verification_command_ids entry: id is the approved ID (@package for work_package.verification) and command is one self-contained, non-interactive POSIX sh command, run from the revision worktree, that performs exactly that test and exits 0 only if the released CODE expectations hold. For a test expecting failure, assert the expected outcome and exit 0 only if the assertion passes. Do not print markers or compute Git snapshots; the agent does this. After your turn the agent runs each declared check itself, in order, in the common offline runner when supplied, otherwise in this job's CLI sandbox. With roadmapper-test, run each final command on stdin in a separate candidate invocation, then declare the identical script body without the wrapper or the one framing LF, preserving all other whitespace. Each invocation gets a fresh copy. Include any build, private service startup and cleanup in that command. It records the exit status and the Git HEAD and tree before and after each check. Missing, failing, unauthorized or candidate-changing checks block the package. Checks must not modify the candidate: keep temporary artifacts in TMPDIR or Git-ignored paths. Keep commands concise (128 KiB UTF-8 for the complete final JSON result including every command). Leave no candidate edits after your final verification.

Only where package_execution.shared_checks maps an ID to a leader, report {id, same_as: leader} for an identical check with no separate repetition purpose. Use this only when one invocation covers both purposes, preconditions and assertions. Run the leader once during the turn. Preserve each required repeat, separate observation and case. The agent still independently executes the leader at the end.
Return only a JSON object in your final message with version (2), limitations (an array of open CODE limitations), checks (an array with id and command or an authorized same_as, one per verification_command_ids entry) and cases (an array containing exactly the assigned core and regression test IDs). Each case has id, status (pass, fail or unavailable), evidence (concrete observed result) and limitations (array). Use empty arrays for no limitations. Keep @package out of cases. For no assigned tests return an empty cases array. The agent records executed commands, exit codes and candidates separately. Do not include secrets or sensitive data in commands or evidence.`;

export const packagePrompt = `Implement the assigned work package in the revision worktree. Preserve verified predecessor artifacts. Leave Git metadata, main and integration commits untouched.` + verificationInstructions;
export const preservedPackagePrompt = 'Verification only. The package is already implemented. Do not edit any candidate files or Git metadata. Report failures without fixing them.' + verificationInstructions;

function readReceipt(result: string | null): { report: Receipt | null; error?: string } {
  const invalid = (error: string) => ({ report: null, error });
  if (!result) return invalid('Missing CODE result.');
  const size = documentIssue('CODE result', result);
  if (size) return invalid(size);
  const json = parseReviewJson(result);
  if (json.error) return invalid('CODE result: ' + json.error);
  const parsed = receiptSchema.safeParse(json.value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return invalid('Invalid CODE result at ' + (issue.path.join('.') || 'receipt') + ' (' + issue.code + ').');
  }
  return { report: parsed.data };
}

export function verificationCommandIds(binding: PackageBinding) {
  const tests = [...binding.core_test_ids, ...(binding.regression_ids ?? [])];
  return binding.verification_phase === 'VALIDATE' ? tests : ['@package', ...tests];
}

type CheckDeclarations = Extract<Receipt, {version: 2}>['checks'];

function matchingIds(actual: string[], expected: string[]) {
  return actual.length === expected.length && new Set(actual).size === expected.length &&
    actual.every(id => expected.includes(id));
}

// With declared checks (receipt version 2) every command must be the
// agent's own execution of exactly the declared command under this package
// contract, with expectation exit 0 and an unchanged candidate around it.
// Without checks, a stored legacy receipt keeps its original validation.
export function commandIssue(binding: PackageBinding, commands: PackageCommands | null | undefined, candidate: string,
  checks?: CheckDeclarations, commonTests: boolean | 2 | 3 = false) {
  return checkCommands(binding, commands, candidate, checks, false, commonTests);
}

function checkCommands(binding: PackageBinding, commands: PackageCommands | null | undefined, candidate: string,
  checks: CheckDeclarations | undefined, allowFailure: boolean, commonTests: boolean | 2 | 3 = false) {
  if (binding.verification_phase === 'VALIDATE' && (!binding.core_test_ids.length || !checks))
    return 'Deferred package verification requires local agent-executed CODE checks.';
  const replacement = binding.export_correction;
  if (replacement && (candidate !== replacement.candidate || !checks || commands?.length !== 2 ||
      commands.some(row => row.command !== replacement.command || row.runner !== 'agent')))
    return 'Export correction requires both exact checks and the unchanged verified predecessor candidate.';
  const shared = new Set<string>();
  if (checks) {
    if (!matchingIds(checks.map(c => c.id), verificationCommandIds(binding))) return 'Missing or unauthorized checks.id in CODE result. Evidence is not bound to the assigned IDs.';
    for (const row of checks) {
      if (!('same_as' in row)) continue;
      if (row.id === '@package' || !Object.hasOwn(binding.shared_checks ?? {}, row.id) ||
          binding.shared_checks?.[row.id] !== row.same_as || !checks.some(c => c.id === row.same_as && 'command' in c))
        return 'Missing or unauthorized shared execution for ' + row.id;
      shared.add(row.id);
    }
  }
  for (const command of commands ?? []) {
    if (command.recovery || command.recovery_issue || command.attempt || command.execution && commonTests !== 3)
      return 'Unexpected package evidence contract.';
    const cause = executionBlock(command, commonTests === 3);
    if (cause) return `${command.id} verification blocked (${cause}, exit ${command.exit_code}).`;
  }
  if (binding.execution_profile === 'development' || binding.execution_profile === 'development-db') {
    if (!checks || commonTests || commands?.some(c => c.common_test))
      return 'Development checks require the bound native agent runner.';
  } else if (commonTests || binding.test_runtimes?.length || commands?.some(c => c.common_test)) {
    if (!checks || !commands?.length) return 'Missing common runner checks or package_commands.';
    const digest = commands[0].common_test?.candidate_digest;
    const receipts = new Set<string>();
    for (const [index, command] of commands.entries()) {
      const path = `package_commands.${index}.common_test`;
      const proof = command.common_test;
      if (!proof || !commonTest.safeParse(proof).success) return `Missing or invalid common runner proof at ${path}.`;
      if (commonTests === 3 || commonTests === 2 || proof.git_candidate !== undefined || proof.model_candidate_digest !== undefined) {
        if (proof.git_candidate !== candidate) return `${path}.git_candidate does not match the final Git candidate.`;
        if (proof.model_candidate_digest !== digest) return `${path}.model_candidate_digest does not match the private copy.`;
      }
      if (proof.candidate_digest !== digest) return `${path}.candidate_digest differs between checks.`;
      if (proof.script_sha256 !== createHash('sha256').update(command.command + '\n').digest('hex'))
        return `${path}.script_sha256 does not match the declared command bytes.`;
      for (const key of ['receipt_sha256','model_receipt_sha256'] as const) {
        if (receipts.has(proof[key])) return `Duplicate common runner receipt at ${path}.${key}.`;
        receipts.add(proof[key]);
      }
    }
  }
  const own = commands?.find(command => command.id === '@package');
  if (!own && binding.verification_phase !== 'VALIDATE') return 'Missing @package verification command.';
  if (own && own.candidate !== candidate) return '@package verification refers to another candidate.';
  const expected = verificationCommandIds(binding).filter(id => !shared.has(id));
  if (!commands || !matchingIds(commands.map(command => command.id), expected))
    return `Missing or unauthorized package_commands.id (${commands?.length ?? 0} received, ${expected.length} expected).`;
  const changed = commands.findIndex(command => command.candidate !== candidate);
  if (changed >= 0) return `package_commands.${changed}.candidate does not match the final Git candidate.`;
  if (checks && commands.some(command => command.runner !== 'agent' || command.package !== binding.id ||
      command.plan_hash !== binding.plan_hash || command.expected_exit_code !== 0 ||
      command.start_candidate !== candidate || command.end_candidate !== candidate ||
      !checks.some(check => check.id === command.id && 'command' in check && check.command === command.command)))
    return 'Agent check evidence is not bound to the package contract, the declared check or an unchanged candidate.';
  if (commands.some(command => command.runner === 'agent' &&
      (command.start_candidate !== candidate || command.end_candidate !== candidate)))
    return 'Agent check evidence refers to a changed candidate.';
  const failed = commands.find(command => command.exit_code !== 0);
  if (!allowFailure && failed) return failureDetail(failed);
}

function failureDetail(failed: PackageCommands[number]) {
  return `${failed.id} verification failed with exit code ${failed.exit_code}.`;
}

export function packageEvidence(binding: PackageBinding, input: {
  commonTests?: boolean | 2 | 3; result: string | null; candidate: string | null; commands: PackageCommands | null; session: string | null;
  resolved: { model?: { value?: string }; reasoning_effort?: { value?: string } } | null;
  identityMismatch: boolean; stopped: boolean; successful: boolean;
}) {
  const { report, error } = readReceipt(input.result);
  const ids = verificationCommandIds(binding).filter(id => id !== '@package');
  let detail: string | undefined;
  let retryable = false;
  if (input.stopped || !input.successful) detail = 'CODE package cancelled or failed.';
  else if (!input.session || !input.resolved?.model?.value || !input.resolved.reasoning_effort?.value || input.identityMismatch)
    detail = 'CODE package model, reasoning or session evidence is missing or inconsistent.';
  else if (!input.candidate) detail = 'Missing agent Git candidate observation.';
  else if (!report) detail = error;
  else if (!matchingIds(report.cases.map(test => test.id), ids))
    detail = `Missing or inconsistent receipt for the assigned test IDs at cases.id (${report.cases.length} received, ${ids.length} expected).`;
  else if (report.version === 2 && !matchingIds(report.checks.map(test => test.id), verificationCommandIds(binding)))
    detail = binding.verification_phase !== 'VALIDATE' && (!report.checks.some(c => c.id === '@package') || !input.commands)
      ? 'Missing @package verification or unauthorized checks.id in CODE result.'
      : 'Missing or unauthorized checks.id in CODE result.';
  else if (report.version !== 2)
    detail = 'Legacy receipt without declared checks. New package evidence requires agent-executed version 2 checks.';
  else {
    const issue = checkCommands(binding, input.commands, input.candidate, report.checks, true, input.commonTests);
    const failed = input.commands?.find(check => check.exit_code !== 0);
    detail = issue ?? (failed && failureDetail(failed));
    if (!detail && (report.limitations.length || report.cases.some(test => test.status !== 'pass' || test.limitations.length)))
      detail = 'An assigned test failed, has open limitations or refers to another candidate.' +
        (report.cases.some(test => test.status === 'unavailable') ?
          ' Check unavailable cases (' + report.cases.filter(test => test.status === 'unavailable').map(test => test.id).join(', ').slice(0,400) +
          '). Restore missing infrastructure or document equivalent process setup and rerun the assigned checks by package correction.' : '');
    retryable = !issue && !!failed && !report.limitations.length &&
      report.cases.every(test => ['pass','fail'].includes(test.status) && !test.limitations.length) &&
      !!input.commands?.every(check => check.execution || check.exit_code < 124);
  }
  const technical = input.commands?.map(c => executionBlock(c, input.commonTests === 3)).find(Boolean);
  const decision = decide(input.stopped ? 'cancelled' : retryable ? 'test_failed' : detail ? technical ?? 'evidence_missing' : undefined);
  return { decision, verified: decision.verdict === 'PASS', detail, report, commands: input.commands, ...(retryable && { retryable }) };
}
