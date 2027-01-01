import { createHash } from 'node:crypto';
import { z } from 'zod';
import { packageText } from './package-regressions.js';
import { declaredRuntimes, testRuntime } from './test-requirements.js';

const sha = z.string().regex(/^[0-9a-f]{64}$/);
export const reviewAttempt = z.strictObject({
  job: z.uuid(), execution: z.uuid(), candidate: packageText, exit_code: z.literal(0), checks: z.array(packageText).min(1),
  target: z.literal('candidate'), export_sha256: sha, script_sha256: sha, profile_sha256: sha,
  runtimes: z.array(testRuntime), path: packageText, duration_ms: z.int().nonnegative(),
  output_sha256: sha, stderr_sha256: sha, cleanup: z.literal(true), integrity: z.literal(true),
  receipt_sha256: sha,
});

export const proofFields = {
  receipt_sha256: sha.optional(),
  source: z.strictObject({
    file: packageText.refine(path => !path.startsWith('/') && !/[\r\n\\]/.test(path) &&
      path.split('/').every(part => !!part && part !== '.' && part !== '..')),
    line: z.int().positive(), reason: packageText,
  }).optional(),
};

export const proofInstructions = `
For each executable PASS run bash "$TMPDIR/review-test" candidate --requires=node --checks=ID with the script on stdin.
Choose the actual required runtimes. Use --checks=ID alone if the profile supplies everything. Assert all expectations, including expected failures, and exit zero only on success.
Include the returned receipt_sha256 on the matching result. A single invocation may name comma-separated IDs only when it actually checks each of them. Preserve required repetitions. An assigned passing check can support its linked criterion.
For a source-only judgment include source: {file: "relative/path", line: 1, reason: "why this location proves the requirement"} and the concrete observation in evidence. For a derived plan only CT-AC and CT-RI functional checks permit source judgments. Every practical step, negative, regression, added test and explicit executable check requires a receipt. Use the specified blocked or unavailable status for missing proof.`;

type Row = { id: string; receipt_sha256?: string; source?: {file: string; line: number; reason: string} };
type Record = { id: string; candidate: string | null; command: string; exit_code: number; attempt?: z.infer<typeof reviewAttempt> };

// The model can refer to a supervisor receipt, never supply one. The authenticated
// finish channel is scoped to the current agent, job, launch and execution.
export function reviewProof(job: string, candidate: string, commands?: Record[] | null, execution?: string, mandatory: string[] = []) {
  const proofs = new Map<string, z.infer<typeof reviewAttempt>>();
  for (const command of commands ?? []) {
    const a = reviewAttempt.safeParse(command.attempt).data;
    if (!a || a.job !== job || execution && a.execution !== execution || command.candidate !== candidate || a.candidate !== candidate ||
        command.exit_code !== 0 || command.command !== 'review/' + a.script_sha256 ||
        command.id !== 'RV-' + a.receipt_sha256.slice(0, 60)) continue;
    const digest = createHash('sha256').update(JSON.stringify([job, a.execution, candidate, a.checks, a.target,
      a.export_sha256, a.script_sha256, a.profile_sha256, a.runtimes, a.path, a.duration_ms,
      a.output_sha256, a.stderr_sha256, command.exit_code, a.integrity, a.cleanup])).digest('hex');
    if (digest === a.receipt_sha256) proofs.set(digest, a);
  }
  return (row: Row, sourceAllowed: boolean, required: string[] = [], issue?: (reason: string) => void) => {
    if (row.source) {
      if (sourceAllowed && !row.receipt_sha256) return true;
      issue?.('Source evidence cannot replace required execution or accompany a receipt.');
      return false;
    }
    const attempt = row.receipt_sha256 && proofs.get(row.receipt_sha256);
    if (!attempt || !attempt.checks.includes(row.id)) {
      issue?.(!attempt ? 'Missing or invalid execution evidence for this job and candidate.' :
        'Receipt is not bound to this ID or a supporting passing core check.');
      return false;
    }
    const missing = [...mandatory, ...required].find(name => !attempt.runtimes.some(r => r === name));
    if (missing !== undefined) issue?.('Receipt lacks a required runtime: ' + (testRuntime.safeParse(missing).data ?? 'unknown') + '.');
    return missing === undefined;
  };
}

export function testContract(rows: { test_runtimes?: string[] }[]) {
  const names = declaredRuntimes(rows);
  return { version: 1 as const, ...(names.length && { test_runtimes: names }) };
}
