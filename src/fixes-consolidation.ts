import { documentIssue, resultBytes } from './prompt-limits.js';
import { packageText as explanation } from './package-regressions.js';
import { packageRequirements } from './test-requirements.js';
import { z } from 'zod';
import { planProfiles, planSchema } from './checkpoint-plans.js';
import { measurementCommand, measurementSchema, personalEvidence, type AuthorizedCheck } from './finding-observation.js';
import { type FixesReview } from './milestone-fixes.js';
import { ProjectError } from './projects.js';
import { parseReviewJson } from './review.js';

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const finding = z.string().regex(/^FX-[a-f0-9]{64}$/);
const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);
const personalAssignment = personalEvidence.safeExtend({ action: z.literal('manual') });
const assignment = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('review'), finding }),
  z.strictObject({ action: z.literal('correct'), finding, package: id }),
  z.strictObject({ action: z.literal('investigate'), finding, test: id, measurement: measurementSchema.optional() }),
  personalAssignment,
  z.strictObject({ action: z.literal('resolved'), finding, check: z.string().min(1).max(140) }),
  z.strictObject({ action: z.literal('defer'), finding, reason: explanation }),
]);
function consolidationSchema() {
  return z.strictObject({
    plan: planSchema.extend({ core_tests: z.array(planSchema.shape.core_tests.element).max(100) }),
    assignments: z.array(assignment).min(1),
    code_inputs: z.strictObject({ basis_hash: hash, phase: z.literal('CODE'),
      artifacts: z.tuple([z.literal('candidate')]) }).optional(),
  });
}
type Consolidation = z.infer<ReturnType<typeof consolidationSchema>>;

// Compatibility is confined to freshly decoded HELPER JSON. Operator input
// and persisted releases must continue to satisfy the original strict schema.
export function readFixesProposal(text: string) {
  const size = documentIssue('fixes.result', text);
  if (size) throw new ProjectError(409, size);
  const raw = parseReviewJson(text.trim());
  if (raw.error) throw new ProjectError(409, 'Invalid Fixes planning JSON.');
  const value = raw.value;
  if (value && typeof value === 'object' && 'plan' in value && value.plan && typeof value.plan === 'object' &&
      'work_packages' in value.plan && Array.isArray(value.plan.work_packages)) {
    for (const pkg of value.plan.work_packages) {
      if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) continue;
      for (const field of ['scope','out_of_scope','verification','expected_artifacts'] as const) {
        const lines = pkg[field];
        if (Array.isArray(lines) && lines.length &&
            lines.every(line => planSchema.shape.work_packages.element.shape[field].safeParse(line).success))
          pkg[field] = lines.join('\n');
      }
    }
  }
  const parsed = consolidationSchema().safeParse(value);
  if (!parsed.success) {
    if (parsed.error.issues.some(issue => issue.path[0] === 'code_inputs'))
      throw new FixesInputError(409, 'Invalid code_inputs. Only CODE and the bound candidate artifact are available.');
    // Strict object schemas supply only known field names and array indices.
    // Zod messages and unknown keys may contain arbitrary model output.
    const paths = parsed.error.issues.slice(0, 5).map(issue =>
      (issue.path.join('.') || 'proposal') + ' (' + issue.code + ')');
    throw new ProjectError(409, 'Invalid Fixes proposal at ' + paths.join(', ') +
      '. Inspect the HELPER result. A corrected proposal requires new approval.');
  }
  checkCodeInputs(parsed.data);
  return parsed.data;
}

// CODE has only the private candidate. The original comparison and the
// acceptance ledger belong to REVIEW. Prose can veto a contradictory
// declaration, never authorize access or establish provenance.
export class FixesInputError extends ProjectError {}

export function checkCodeInputs(value: Consolidation, basis?: string, runtimes?: string[]) {
  if (!value.plan.work_packages.length) return;
  for (const pkg of value.plan.work_packages) {
    const tests = value.plan.core_tests.filter(t => !t.work_package_id || t.work_package_id === pkg.id);
    for (const row of [...tests, pkg]) {
      const prose = Object.entries(row).filter(([key,v]) => key !== 'out_of_scope' && typeof v === 'string').map(([,v])=>v).join('\n');
      if (/comparison\.json|\bsealed (?:review )?(?:comparison|exports?)|source\/export history|\broadmapper-acceptance\.md|\$TMPDIR\/review-test/i.test(prose))
        throw new FixesInputError(409, row.id + ': comparison.json, acceptance exports and their history are REVIEW-only. Plan candidate-local CODE checks.');
    }
    const requirements = packageRequirements(pkg, tests);
    const missing = [...requirements.needsProfile, ...requirements.declared.filter(name => runtimes && !runtimes.includes(name))];
    if (missing.length) throw new FixesInputError(409, pkg.id + ': undeclared or unbound Fixes runtimes: ' + missing.join(', '));
  }
  if (basis && value.code_inputs?.basis_hash !== basis)
    throw new FixesInputError(409, 'Missing or stale code_inputs. Bind CODE to this basis and the candidate artifact only.');
}

export function exportFinding(original: unknown) {
  return z.object({category:z.literal('architecture'),criteria:z.tuple([]),checks:z.tuple([z.literal('ARCHITECTURE')]),
    components:z.array(z.string().regex(/^docs\/roadmapper-acceptance\.md(?::\d+(?:-\d+)?)?$/)).min(1)}).safeParse(original).success;
}


const consolidationBytes = 64 * 1024;
// HTTP body for POST .../fixes (M10.60): at most three times the normalized
// consolidation after client escaping plus a 16 KiB reserve, as for plans.
export const fixesRequestBytes = 3 * consolidationBytes + 16 * 1024;

export type FixesBinding = { review: FixesReview; basis_hash: string };
export type FixesApproval = {
  checkpoint: string;
  revision: string;
  released: string | null;
  fingerprint: string;
  binding: FixesBinding;
  consolidation: Consolidation;
  closures: { finding: string; review: FixesReview; result_sha256: string; action?: string; expected_result?: string;
    check?: string; evidence: string; reason?: string; decision?: 'personal' }[];
  severity: Record<string, string>;
  profiles: Awaited<ReturnType<typeof planProfiles>>;
};

type Basis = {approval?:FixesApproval; findings:import('./milestone-fixes.js').FixesFinding[];
  exports:{commit:string;tree:string;document_sha256:string}[]};
export function authorizedChecks(value: Consolidation) {
  const checks: AuthorizedCheck[] = [];
  for (const [index, row] of value.assignments.entries()) {
    if (row.action !== 'investigate' || !row.measurement) continue;
    const test = value.plan.core_tests.find(item => item.id === row.test);
    if (!test?.work_package_id ||
        checks.some(check => check.test === row.test))
      throw new ProjectError(400, 'Bind each measurement to its own package check in the plan.');
    const command = measurementCommand(row.test, row.measurement);
    const issue = documentIssue(`assignments.${index}.measurement.command`, command, resultBytes - 1);
    if (issue) throw new ProjectError(400, issue);
    checks.push({ finding: row.finding, test: test.id, command, measurement: row.measurement,
      action: test.action, expected_result: test.expected_result });
  }
  return checks;
}
// A correction may replace only a terminal, unavailable export investigation.
// The original release, original test and its failed job stay in the audit.
// Recreate the same contract on launch and when checking the final chain.
export function exportCorrection(basis: Pick<Basis,'approval'|'findings'|'exports'>,
  source: { id: string; status: string; binding: { id: string; input_candidate: string | null; source_job: string | null };
    receipt: { state: string; verified?: boolean; output_candidate?: string; report?: { cases: {id:string;status:string}[] } | null } },
  predecessor: { id:string; receipt: {verified?:boolean; output_candidate?:string} } | undefined):
    import('./code-packages.js').PackageBinding['export_correction'] {
  const approval = basis.approval;
  if (!approval?.released || approval.consolidation.code_inputs || source.status !== 'completed' ||
      source.receipt.state !== 'blocked' || source.receipt.verified !== false || !source.receipt.output_candidate ||
      !predecessor?.receipt.verified || !predecessor.receipt.output_candidate ||
      source.binding.source_job !== predecessor.id || source.binding.input_candidate !== predecessor.receipt.output_candidate) return;
  const {plan,assignments} = approval.consolidation;
  const pkg = plan.work_packages.at(-1);
  if (!pkg || pkg.order < 2 || pkg.id !== source.binding.id) return;
  const tests = plan.core_tests.filter(t => !t.work_package_id || t.work_package_id === pkg.id);
  const test = tests[0];
  const cases = source.receipt.report?.cases;
  if (tests.length !== 1 || test.work_package_id !== pkg.id || plan.core_tests.some(t=>t.id==='EXPORT-PRESERVED') ||
      cases?.length !== 1 || cases[0].id !== test.id || cases[0].status !== 'unavailable' ||
      !/comparison\.json/i.test(JSON.stringify([pkg,test]))) return;
  const assigned = assignments.filter(a=>a.action==='correct' && a.package===pkg.id || a.action==='investigate' && a.test===test.id);
  const item = assigned[0];
  if (assigned.length!==1 || item.action==='investigate' && item.measurement) return;
  const original = basis.findings.find(f=>f.id===item.finding);
  const review = approval.binding.review;
  const last = basis.exports.at(-1);
  if (!original || original.status!=='open' || original.source!=='milestone' || original.review_job_id!==review.job ||
      original.candidate!==review.candidate || original.run_id!==review.run || !exportFinding(original.original) ||
      !last || last.commit+':'+last.tree!==review.candidate || !hash.safeParse(last.document_sha256).success) return;
  return { supersedes:test.id, replacement:'EXPORT-PRESERVED', finding:item.finding,
    candidate:predecessor.receipt.output_candidate, document_sha256:last.document_sha256,
    command:"printf '%s  %s\\n' "+last.document_sha256+" docs/roadmapper-acceptance.md | sha256sum -c -" };
}
