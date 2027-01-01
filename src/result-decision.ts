import { z } from 'zod';

export const execution = z.strictObject({
  version: z.literal(2),
  reason: z.enum(['test','timeout','runtime_missing','infrastructure','interrupted','output_budget','receipt_missing','cancelled']),
  exit_code: z.int().min(0).max(255),
  receipt_sha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
}).refine(row => row.reason === 'test' ? !!row.receipt_sha256 :
  row.reason === 'timeout' ? row.exit_code === 124 : row.exit_code === 125);

type Cause = Exclude<z.infer<typeof execution>['reason'], 'test'> | 'agent_incompatible' | 'binding_invalid' | 'legacy_ambiguous' |
  'evidence_missing' | 'comparison_missing' | 'mandatory_blocked' | 'test_failed' | 'finding_open' | 'critical_finding';

export function decide(cause?: Cause, personal = false) {
  const verdict = !cause ? 'PASS' : ['test_failed','finding_open','critical_finding'].includes(cause) ? 'FAIL' : 'BLOCKED';
  return { version: 1 as const, verdict, cause: cause ?? 'verified', personal };
}

// Only the authenticated finish payload may supply execution. Correlate
// it with the paired manager proof before interpreting a completed exit.
export function executionBlock(command: { exit_code: number; execution?: z.infer<typeof execution>;
  common_test?: { receipt_sha256: string } }, required: boolean): Cause | undefined {
  const proof = command.execution;
  if (!proof) return required ? 'receipt_missing' : [124,125].includes(command.exit_code) ? 'legacy_ambiguous' : undefined;
  if (!execution.safeParse(proof).success || proof.exit_code !== command.exit_code) return 'binding_invalid';
  if (proof.reason !== 'test') return proof.reason;
  if (proof.receipt_sha256 !== command.common_test?.receipt_sha256) return 'binding_invalid';
}

type Item = { status: string };
export function milestoneDecision(criteria: Item[], checks: Item[], findings: {severity:string}[], comparisons: Item[] = []) {
  const personal = criteria.some(item => item.status === 'manual_required');
  const manual = comparisons.some(item => item.status === 'manual_required');
  const critical = findings.some(item => item.severity === 'critical');
  const blocked = [...criteria,...checks].some(item => item.status === 'blocked');
  const missing = comparisons.some(item => item.status === 'blocked');
  const failed = [...criteria,...checks].some(item => item.status === 'fail') ||
    findings.some(item => item.severity !== 'info') || comparisons.some(item => item.status === 'open');
  const decision = decide(critical ? 'critical_finding' : blocked ? 'mandatory_blocked' :
    missing ? 'comparison_missing' : failed ? 'finding_open' : undefined, personal || manual);
  return { decision,
    status: critical ? 'critical' : decision.verdict === 'BLOCKED' ? 'blocked' : failed ? 'failed' : manual ? 'manual_required' : 'verified',
    reason: critical ? 'A reproduced Critical Milestone REVIEW finding stops private development.' :
      blocked ? 'Mandatory Milestone REVIEW evidence was blocked.' :
      missing ? 'Missing bound reproduction evidence. Recheck the blocked comparisons on the sealed candidate.' :
      failed ? 'Milestone REVIEW verified findings on the private candidate.' :
      personal || manual ? 'Technical Milestone REVIEW evidence verified. Personal criteria require separate operator decisions.' :
      'Milestone REVIEW evidence verified.' };
}
