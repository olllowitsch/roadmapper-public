import { z } from 'zod';
import type { PackageCommands } from './code-packages.js';
import type { MilestoneRepeat } from './milestone-review-order.js';
import type { FixesFinding } from './milestone-fixes.js';

// A verdict or a prose summary alone cannot close a reproduction. The enclosing
// REVIEW binds the measurement to its candidate and check or original ID.
const text = z.string().max(4000).refine(value => value.trim().length > 0 && value.isWellFormed() && !value.includes('\0'));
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

export const manualReason = 'MANUAL_REQUIRED · No matching pre-authorized measurement and agent receipt. Record personal evidence for this finding on the current candidate.';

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
