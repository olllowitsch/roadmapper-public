import { resultBytes } from './prompt-limits.js';
import { packageText as text } from './package-regressions.js';
import { testRuntimes } from './test-requirements.js';
import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { criterionMarkers } from './strict-review.js';
import type { FrozenMilestoneReview } from './milestone-review-order.js';
import { z } from 'zod';
import type { PackageCommands } from './code-packages.js';
import type { MilestoneRepeat } from './milestone-review-order.js';
import type { FixesFinding } from './milestone-fixes.js';

// A verdict or a prose summary alone cannot close a reproduction. The enclosing
// REVIEW binds the measurement to its candidate and check or original ID.
const reproduction = z.object({ action: text, expected_result: text });
function measurement<M extends string, V extends z.ZodType>(metric: M, value: V) {
  return z.strictObject({ ...reproduction.shape, source: text, metric: z.literal(metric), expected_value: value, observed_value: value });
}
export const observationSchema = z.discriminatedUnion('metric', [
  measurement('exit_code', z.int().min(0).max(255)),
  measurement('http_status', z.int().min(100).max(599)),
  measurement('count', z.int().nonnegative()),
  measurement('text', text),
]);

// Only the operator can add a measurement when releasing a Fixes plan. Steps
// run in order. Only stdout from the last successful step is the measurement.
// No command or operand is extracted from a finding or REVIEW.
const step = z.strictObject({ source: text, argv: z.array(text).min(1).max(64) });
const steps = z.array(step).min(1).max(20).refine(rows => new Set(rows.map(row => row.source)).size === rows.length);
export const measurementSchema = z.discriminatedUnion('metric', [
  z.strictObject({ metric: z.literal('http_status'), expected_value: z.int().min(100).max(599), steps }),
  z.strictObject({ metric: z.literal('count'), expected_value: z.int().nonnegative(), steps }),
]);
type Measurement = z.infer<typeof measurementSchema>;
export const personalEvidence = z.strictObject({
  finding: z.string().regex(/^FX-[a-f0-9]{64}$/), binding: z.string().regex(/^[a-f0-9]{64}$/),
  reason: text, evidence: text,
}).refine(row => row.reason.trim() !== row.evidence.trim());
export type PersonalEvidence = z.infer<typeof personalEvidence>;

export function originalTest(original: FixesFinding) {
  return reproduction.safeParse((original.evidence as { reproduction?: unknown } | null)?.reproduction).data;
}

export const manualReason = 'No matching pre-authorized measurement and agent receipt. Assign this finding for correction or investigation.';

// This is the exact shell tool command expected in the existing authenticated
// REVIEW receipt. Roadmapper never executes the command itself.
export function measurementCommand(test: string, measurement: Measurement) {
  const commands = measurement.steps.map(step => step.argv.map(arg => "'" + arg.replaceAll("'", "'\\''") + "'").join(' '));
  const probe = commands.pop()!;
  return ['set -eu', '# ROADMAP-CASE:' + test, ...commands.map(command => command + ' >/dev/null 2>&1'),
    probe + ' 2>/dev/null'].join('\n');
}

export type AuthorizedCheck = {
  finding: string; test: string; command: string; measurement: Measurement;
  action: string; expected_result: string;
};

// The caller reconstructs the repeat from the approved release and the sealed
// package chain. Only command events from this sealed REVIEW are eligible.
export function technicalProof(original: FixesFinding, candidate: string, repeat: MilestoneRepeat,
  observation: z.infer<typeof observationSchema> | undefined, job: string,
  commands?: PackageCommands) {
  const authorized = repeat.authorized_checks ?? [];
  const checks = authorized.filter(row => row.finding === original.id);
  if (!observation || checks.length !== 1 || !job || !candidate || !original.candidate || !repeat.original_candidate ||
      original.severity === 'critical' || candidate === original.candidate || candidate === repeat.original_candidate) return;
  const check = checks[0];
  const test = originalTest(original);
  const spec = measurementSchema.safeParse(check.measurement).data;
  if (!test || !spec || check.action !== test.action || check.expected_result !== test.expected_result ||
      observation.action !== test.action || observation.expected_result !== test.expected_result ||
      observation.metric !== spec.metric || observation.source !== spec.steps.at(-1)!.source ||
      observation.expected_value !== spec.expected_value || observation.observed_value !== spec.expected_value ||
      authorized.filter(row => row.test === check.test).length !== 1) return;
  const matches = commands?.filter(row => row.id === check.test);
  if (matches?.length !== 1 || check.command !== measurementCommand(check.test, spec)) return;
  const [receipt] = matches;
  if (receipt.candidate !== candidate || receipt.command !== check.command ||
      receipt.exit_code !== 0 || receipt.measured !== spec.expected_value) return;
  return { job, test: check.test, candidate, measurement: spec, measured: receipt.measured, exit_code: 0 };
}

// The reviewer chooses deterministic observations, including any prerequisite
// checks. The two expected vectors are committed before either agent run.
export const regressionSchema = z.strictObject({
  script: z.string().refine(s => !!s.trim() && s.isWellFormed() && !s.includes('\0') && Buffer.byteLength(s) <= resultBytes),
  runtimes: testRuntimes.unwrap(),
  assertions: z.array(z.strictObject({ name: z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/),
    reproduced: z.int(), expected: z.int() })).min(1).max(64)
    .refine(rows => new Set(rows.map(r => r.name)).size === rows.length && rows.some(r => r.reproduced !== r.expected)),
});
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const digest = (fields: unknown[]) => sha(JSON.stringify(fields));
// Empty criteria can only describe a standalone systematic finding.
export function standaloneFinding(finding: { category?: string; checks?: string[] }, frozen: FrozenMilestoneReview) {
  const ids = finding.checks;
  return Array.isArray(ids) && ids.length > 0 && new Set(ids).size === ids.length &&
    ['architecture','integration','error_handling','recovery'].includes(finding.category ?? '') &&
    ids.every(id => frozen.order.checks.some(check => check.id === id && check.category === finding.category));
}

export function recoveryContract(original: FixesFinding, frozen: FrozenMilestoneReview, candidate: string, approval: string) {
  const finding = original.original as { criteria?: string[]; reproduction?: unknown; category?: string; checks?: string[] };
  const full = reproduction.extend({ observed_result: text });
  const test = full.safeParse((original.evidence as { reproduction?: unknown } | null)?.reproduction).data;
  if (!test || !isDeepStrictEqual(full.safeParse(finding.reproduction).data, test) ||
      original.source !== 'milestone' || original.status !== 'open' || original.severity === 'critical' ||
      original.original.severity === 'critical' || !original.candidate || original.candidate === candidate ||
      !Array.isArray(finding.criteria) || (!finding.criteria.length && !standaloneFinding(finding, frozen)) || !approval) return;
  const criteria = new Map(frozen.order.checkpoints.flatMap(row => row.criteria.map(c => [row.revision + '/' + c.id, c] as const)));
  for (const id of finding.criteria) {
    const criterion = criteria.get(id);
    if (!criterion || Object.values(criterionMarkers(criterion)).some(Boolean)) return;
  }
  const binding = digest([approval, frozen.hash, original.run_id, original.review_job_id, original.id, original.candidate,
    test.action, test.expected_result, test.observed_result, candidate]);
  return { test: 'AB-' + binding.slice(0, 60), binding, finding: original.id };
}

// Python manager canonical JSON. Recompute the file digest independently of
// the authenticated agent, including its private request and exact stdout.
function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (!value || typeof value !== 'object') return JSON.stringify(value);
  return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' +
    canonical((value as Record<string, unknown>)[k])).join(',') + '}';
}
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const manager = z.looseObject({
  format: z.literal(1), role: z.literal('REVIEW'), target: z.literal('candidate'), executor: text,
  cleanup: z.literal(true), integrity_failures: z.array(z.never()).length(0), exit_code: z.literal(0),
  sockets: z.literal(true), isolation: z.enum(['bwrap','inherited']),
  receipt_sha256: hash, policy_sha256: hash, profile_sha256: hash, candidate_digest: hash,
  runtimes: z.record(z.string(), z.looseObject({ smoke_exit: z.literal(0).optional() })),
});
export function recoveryProof(original: FixesFinding, candidate: string, repeat: MilestoneRepeat,
  job: string, regression: z.infer<typeof regressionSchema> | undefined, commands?: PackageCommands) {
  const spec = repeat.recovery?.cases.find(row => row.finding === original.id);
  if (!spec || !job || original.severity === 'critical' || !regression ||
      original.candidate !== repeat.original_candidate || candidate === original.candidate) return;
  const matches = commands?.filter(row => row.id === spec.test);
  if (matches?.length !== 1) return;
  const [command] = matches;
  const script = sha(regression.script);
  if (!command.recovery || command.recovery.finding !== original.id || command.exit_code !== 0 ||
      command.candidate !== candidate || command.command !== 'regression/' + script ||
      Object.keys(command).length !== 5) return;
  const { assertions, runtimes } = regression;
  const runs = command.recovery.runs;
  const proofs = [];
  for (const [i, tree] of [original.candidate, candidate].entries()) {
    const run = runs[i];
    if (!run || !isDeepStrictEqual(run.values, assertions.map(a => i ? a.expected : a.reproduced))) return;
    let raw;
    try { raw = JSON.parse(run.receipt); } catch { return; }
    const proof = manager.safeParse(raw).data;
    if (!proof || (proof.execution_version !== undefined || proof.execution_reason !== undefined || repeat.recovery?.version === 2) &&
        (proof.execution_version !== 2 || proof.execution_reason !== 'test')) return;
    const { receipt_sha256, ...body } = proof;
    if (sha(canonical(body)) !== receipt_sha256 || proof.git_candidate !== tree || proof.script_sha256 !== script ||
        proof.output_sha256 !== sha(JSON.stringify(run.values) + '\n') || runtimes.some(name => !Object.hasOwn(proof.runtimes, name)) ||
        proof.request_id !== digest([job, spec.binding, tree, script, runtimes,
          assertions.map(a => [a.name, a.reproduced, a.expected])])) return;
    proofs.push(proof);
  }
  const [a,b] = proofs;
  if (a.candidate_digest === b.candidate_digest || a.receipt_sha256 === b.receipt_sha256 ||
      ['executor','isolation','path','policy_sha256','profile_sha256','runtimes','fixtures','offline_generations','npm_cacache_digest']
        .some(key => !isDeepStrictEqual(a[key], b[key]))) return;
  return { job, candidate, test: spec.test, contract: spec, script_sha256: script, receipt: command.recovery,
    original_result: 'fail', result: 'pass' };
}
