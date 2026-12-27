import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Client } from 'pg';
import type { Acceptance } from './acceptance.js';
import { ownReviewSession } from './code-jobs.js';
import { finishedPackageProof } from './code-packages.js';
import type { verifyCriteria } from './criteria.js';
import type { MilestoneReviewTarget } from './milestone-review-policy.js';
import { ProjectError, validateId } from './projects.js';
import { withDatabase } from './database.js';
import { hasMilestoneReviewPolicy } from './milestone-review-policy.js';
import { collectMilestoneFixes } from './milestone-fixes.js';
import type { BatchEntry, Deferral } from './provisional-development.js';
import { applyStrictReview, approvedPersonalDeferral, isDeferrablePersonal, reviewSnapshot, validateReview } from './review.js';
import { reviewResultBindingSql } from './review-binding.js';
import { criterionMarkers, strictIdentitySql } from './strict-review.js';

type Report = NonNullable<ReturnType<typeof validateReview>['data']>;
type Finding = Report['findings'][number];
type Decision = { status: 'not_run' | 'verified' | 'failed' | 'critical' | 'blocked' | 'unverified'; reason: string };
export type ReviewGate = Decision & {
  candidate: string;
  packages: string[];
  plan_hash: string;
  review_job?: string;
};
type GateTarget = { milestone: string; checkpoint: string; revision: string; milestone_review: MilestoneReviewTarget };

function reproduced(report: Report, finding: Finding) {
  return finding.regression && finding.repairable === true &&
    report.criteria.some(item => item.id === finding.regression!.criterion_id && item.verdict === 'FAIL' && !criterionMarkers(item).service);
}

function confirmedCritical(report: Report, finding: Finding) {
  return !!(finding.severity === 'critical' && finding.critical_impact && reproduced(report, finding));
}

export function assessMilestoneReview(report: Report, deferrals: Deferral[], checkpoint: string): Decision {
  if (report.findings.some(finding => confirmedCritical(report, finding)))
    return { status: 'critical', reason: 'A reproduced Critical finding makes private successor development unsafe.' };
  if (report.criteria.some(item => item.verdict === 'BLOCKED' || criterionMarkers(item).service && item.verdict !== 'PASS') ||
      report.core_tests?.some(test => test.status !== 'pass') || report.regressions?.some(test => test.status !== 'pass'))
    return { status: 'blocked', reason: 'A mandatory technical check failed or could not be verified.' };
  if (report.criteria.some(item => item.verdict === 'FAIL' && isDeferrablePersonal(item)))
    return { status: 'blocked', reason: 'A failed personal criterion cannot be deferred. Resolve the technical failure before the operator decision.' };
  if (report.criteria.some(item => (isDeferrablePersonal(item) || item.verdict === 'MANUAL_REQUIRED') &&
      !approvedPersonalDeferral(item, checkpoint, deferrals)))
    return { status: 'blocked', reason: 'A mandatory human decision must precede further development.' };
  if (report.findings.some(finding => (finding.severity === 'critical' || finding.blocking) && !reproduced(report, finding)) ||
      report.findings.some(finding => finding.severity === 'critical') ||
      report.criteria.some(item => item.verdict === 'FAIL' && !report.findings.some(finding =>
        reproduced(report, finding) && finding.regression!.criterion_id === item.id)))
    return { status: 'unverified', reason: 'A negative REVIEW lacks bound reproduction or evidence of Critical impact.' };
  if (report.findings.some(finding => finding.severity !== 'info' && !finding.regression))
    return { status: 'unverified', reason: 'A REVIEW finding lacks its bound criterion and reproduction.' };
  if (report.criteria.some(item => item.verdict === 'FAIL') || report.findings.some(finding => finding.severity !== 'info' || finding.blocking))
    return { status: 'failed', reason: 'Verified noncritical REVIEW findings remain open. Private development may continue.' };
  return { status: 'verified', reason: 'Bound REVIEW verified. Any deferred personal decisions remain required for integration.' };
}

const skipped: Decision = { status: 'not_run', reason: 'Checkpoint REVIEW skipped by explicit approval. CODE evidence permits private development only.' };
export const missingReview: Decision = { status: 'unverified', reason: 'Technical REVIEW evidence is missing, unverified or bound to another candidate or plan.' };
export const permitsPrivate = ({ status }: Decision) => ['not_run','verified','failed'].includes(status);

export async function saveReviewGate(client: Client, operation: string, decision: Decision | ReviewGate) {
  await client.query('UPDATE public.development_run_operations SET review_gate=$2 WHERE operation_id=$1', [operation, decision]);
}

export async function boundMilestoneReport(client: Client, operation: string, target: GateTarget,
  review: { job: string; attempt: number }, acceptance: string, candidate: string,
  plan: NonNullable<Awaited<ReturnType<typeof finishedPackageProof>>>['plan']) {
  const { rows: [job] } = await client.query(
    `SELECT j.result, j.definition_snapshot->'package_review' AS package_plan,
       j.definition_snapshot->'review_snapshot' AS snapshot, j.review_binding->'strict_test' AS service,
       r.acceptance_criteria, r.advisory_visual_review, ${strictIdentitySql()}
     FROM public.jobs j JOIN public.git_operations g ON g.id=j.git_operation_id
       AND (g.project_id,g.revision_id,g.workspace_id,g.agent_id) =
           (j.project_id,j.checkpoint_revision_id,j.workspace_id,j.assigned_agent_id)
     JOIN public.checkpoint_revisions r ON r.id=g.revision_id AND NOT r.batch_invalidated
     JOIN public.checkpoint_acceptances a ON a.git_operation_id=g.id AND a.base_commit=g.base_commit
     WHERE j.id=$1 AND g.id=$2 AND a.id=$3 AND j.checkpoint_revision_id=$4 AND g.status='succeeded'
       AND j.job_type='REVIEW' AND j.status='completed' AND j.executor<>'shell' AND j.session_id IS NOT NULL
       AND j.resume_session_id IS NULL AND j.execution_id IS NOT NULL AND j.launch_id IS NOT NULL
       AND ${ownReviewSession('j')} AND ${reviewResultBindingSql}
       AND j.definition_snapshot->>'review_base'=g.base_commit
       AND j.definition_snapshot->'plan_release'=r.plan_release
       AND j.definition_snapshot->'development_plan'=r.development_plan
       AND j.definition_snapshot->>'package_review_candidate'=$5
       AND j.review_binding @> jsonb_build_object('id',a.id,'attempt',$6::int,'candidate',$5::text)
       AND j.review_binding->'inspection'=((j.review_binding - 'inspection') || jsonb_build_object('job',j.id))
       AND j.review_binding->>'result_sha256'=encode(sha256(convert_to(j.result,'UTF8')),'hex')
       AND NOT coalesce((to_jsonb(j)->>'imported_history')::boolean,false)
       AND NOT EXISTS (SELECT 1 FROM public.jobs code WHERE code.project_id=j.project_id AND code.job_type='CODE'
         AND code.assigned_agent_id=j.assigned_agent_id AND code.session_id=j.session_id)
       AND NOT EXISTS (SELECT 1 FROM public.jobs later WHERE later.git_operation_id=g.id
         AND later.job_type IN ('CODE','REVIEW') AND NOT (later.definition_snapshot ? 'milestone_review_order') AND (later.created_at,later.id)>(j.created_at,j.id))`,
    [review.job, operation, acceptance, target.revision, candidate, review.attempt]);
  if (!job) return;
  const snapshot = reviewSnapshot(target.revision, job.acceptance_criteria, job.advisory_visual_review);
  if (!isDeepStrictEqual(job.snapshot, snapshot) ||
      !isDeepStrictEqual(job.package_plan?.milestone, { plan_hash: target.milestone_review.plan_hash, core_tests: plan.core_tests }) ||
      !isDeepStrictEqual(job.package_plan.package_ids, plan.work_packages.map(item => item.id))) return;
  const report = applyStrictReview(validateReview(job.result, review.job, snapshot, job.package_plan).data, job.service,
    job.strict_identity, job.package_plan);
  if (report) return { report, originals: (JSON.parse(job.result) as Report).findings };
}

async function saveFindings(client: Client, operation: string, target: GateTarget,
  candidate: string, review: string, report: Report) {
  for (const finding of report.findings) {
    const test = finding.regression;
    if (!test) continue;
    // The validated schema fixes member order. A reproduction can describe several
    // distinct findings, including the same failure in different files.
    const id = 'F-' + createHash('sha256').update(JSON.stringify([
      target.milestone, target.checkpoint, target.revision, operation, review, candidate, finding,
    ])).digest('hex');
    await client.query(
      `INSERT INTO public.milestone_review_findings
         (id, project_id, milestone_id, checkpoint_id, revision_id, operation_id, review_job_id, candidate, criterion_id, severity, finding, critical_confirmed)
       SELECT $1,g.project_id,$2,$3,g.revision_id,g.id,$4,$5,$6,$7,$8,$10
         FROM public.git_operations g WHERE g.id=$9
           AND NOT EXISTS (SELECT 1 FROM public.milestone_review_findings old
             WHERE old.project_id=g.project_id AND old.milestone_id=$2 AND old.operation_id=g.id
               AND old.review_job_id=$4 AND old.candidate=$5 AND old.finding=$8)
       ON CONFLICT (id) DO NOTHING`, [id, target.milestone, target.checkpoint, review, candidate,
        test.criterion_id, finding.severity, finding, operation, confirmedCritical(report, finding)]);
  }
}

function checkpointFindings(operation: string, target: GateTarget, candidate: string, job: string,
  { report, originals }: NonNullable<Awaited<ReturnType<typeof boundMilestoneReport>>>) {
  const identity = { checkpoint: target.checkpoint, revision: target.revision };
  return { job, milestone: target.milestone, evidence: {
    source: 'checkpoint' as const, reference: { ...identity, operation }, identity, candidate,
    findings: originals.map(original => ({ original, evidence: {
      reproduction: original.regression,
      criterion: report.criteria.find(item => item.id === original.regression?.criterion_id),
      ...(!original.regression && { review_summary: report.summary }),
    } })),
  } };
}

export async function evaluateMilestoneGate(client: Client, run: string, operation: string, target: GateTarget,
  checked: Acceptance, proof: NonNullable<Awaited<ReturnType<typeof finishedPackageProof>>>,
  verified: Awaited<ReturnType<typeof verifyCriteria>>, deferrals: Deferral[]) {
  const candidate = checked.candidate_head + ':' + checked.candidate_tree;
  const review = verified?.state.review;
  const bound = target.milestone_review.choice === 'run' && review && !verified.state.stopped &&
    verified.state.verified === checked.attempt
    ? await boundMilestoneReport(client, operation, target, review, checked.id, candidate, proof.plan) : undefined;
  const decision = target.milestone_review.choice === 'skip' ? skipped :
    bound ? assessMilestoneReview(bound.report, deferrals, target.checkpoint) : missingReview;
  const gate: ReviewGate = { ...decision, candidate, packages: proof.jobs,
    plan_hash: target.milestone_review.plan_hash, ...(review && { review_job: review.job }) };
  const report = bound?.report;
  if (bound && report && review) {
    await saveFindings(client, operation, target, candidate, review.job, report);
    const { evidence } = checkpointFindings(operation, target, candidate, review.job, bound);
    await collectMilestoneFixes(client, run, target.milestone, review.job, evidence);
  }
  await saveReviewGate(client, operation, gate);
  return { gate, report, review };
}

// M10.80: the verified aggregate Milestone REVIEW of the frozen order. It may stand in
// for an explicitly approved skipped checkpoint REVIEW at integration only. It never
// changes the stored not_run gate and never covers a FAIL, open finding or personal criterion.
export type AggregateCoverage = {
  job: string; candidate: string; hash: string; result: string;
  covers(revision: string, binding: string, criteria: string[]): boolean;
  // The status projection runs in a read-only transaction without share locks.
  readOnly?: true;
};
const pendingIntegration = 'Integration requires verified checkpoint evidence. Skipped REVIEWs and open findings remain pending.';

export async function requireMilestoneReceipt(client: Client, entry: BatchEntry, target: GateTarget,
  deferrals: Deferral[], fingerprint: string, complete: boolean, pending: boolean, superseded = false,
  aggregate?: AggregateCoverage) {
  const receipt = entry.receipt;
  const gate = entry.review_gate as ReviewGate | null;
  const reject = () => { throw new ProjectError(409, 'Private continuation requires the original bound CODE and REVIEW decision.'); };
  if (!receipt || !gate || !permitsPrivate(gate) || gate.plan_hash !== target.milestone_review.plan_hash ||
      gate.candidate !== receipt.head + ':' + receipt.tree) return reject();
  const covered = complete && !superseded && gate.status === 'not_run' && !!aggregate;
  if (complete && !superseded && gate.status !== 'verified' && !covered)
    throw new ProjectError(409, pendingIntegration);
  const proof = await finishedPackageProof(client, entry.revision,
    { operation: entry.operation, fingerprint, plan_hash: gate.plan_hash, provisional: !pending, readOnly: aggregate?.readOnly });
  if (proof?.candidate !== gate.candidate || !isDeepStrictEqual(proof.jobs, gate.packages)) return reject();
  const { rows: [row] } = await client.query(
    `SELECT a.criterion_state, r.acceptance_criteria, r.advisory_visual_review
     FROM public.checkpoint_acceptances a JOIN public.git_operations g ON g.id=a.git_operation_id AND g.base_commit=a.base_commit
     JOIN public.checkpoint_revisions r ON r.id=g.revision_id AND NOT r.batch_invalidated
     WHERE a.git_operation_id=$1 AND a.id=$2 AND a.candidate_head=$3 AND a.candidate_tree=$4 AND a.target_tree=$5`,
    [entry.operation, receipt.acceptance, receipt.head, receipt.tree, receipt.target]);
  if (!row) return reject();
  const snapshot = reviewSnapshot(entry.revision, row.acceptance_criteria, row.advisory_visual_review);
  if (receipt.hash !== snapshot.hash) return reject();
  if (gate.status === 'not_run') {
    if (target.milestone_review.choice !== 'skip' || receipt.review || receipt.criteria.length || gate.review_job ||
        snapshot.criteria.some(item => { const flags = criterionMarkers(item); return flags.service || flags.deferrable; }))
      return reject();
    if ((await client.query(`SELECT 1 FROM public.jobs WHERE git_operation_id=$1 AND job_type='REVIEW'
      AND NOT coalesce(definition_snapshot ? 'milestone_review_order',false)`, [entry.operation])).rowCount)
      return reject();
    // Only after the complete skipped-gate proof above: the aggregate must bind this
    // exact revision and binding and pass each of its frozen criteria.
    if (covered && !aggregate!.covers(entry.revision, fingerprint, snapshot.criteria.map(item => item.id)))
      throw new ProjectError(409, pendingIntegration);
    return;
  }
  const state = row.criterion_state;
  const review = receipt.review;
  if (target.milestone_review.choice !== 'run' || !review || gate.review_job !== review.job ||
      !isDeepStrictEqual(state?.review, review) || state.stopped || state.verified !== receipt.attempt - 1 ||
      !isDeepStrictEqual(state.snapshot, { revision: receipt.revision, hash: receipt.hash,
        head: receipt.head, tree: receipt.tree, target: receipt.target })) return reject();
  const bound = await boundMilestoneReport(client, entry.operation, target, review, receipt.acceptance, gate.candidate, proof.plan);
  if (!bound) return reject();
  const { report } = bound;
  if (!isDeepStrictEqual(report.criteria, receipt.criteria) ||
      assessMilestoneReview(report, deferrals, target.checkpoint).status !== gate.status ||
      (complete && report.criteria.some(item => item.verdict !== 'PASS' && !(superseded && item.verdict === 'FAIL' && !criterionMarkers(item).service) && !state.manual?.includes(item.id)))) return reject();
  if (bound.originals.length) return checkpointFindings(entry.operation, target, gate.candidate, review.job, bound);
}

export async function runReviewFindings(client: Client, run: string, live = false) {
  return (await client.query(
    `SELECT f.* FROM public.milestone_review_findings f
     JOIN public.development_run_operations o ON o.operation_id=f.operation_id
     WHERE o.run_id=$1 AND (NOT $2 OR o.invalidated_at IS NULL) ORDER BY f.created_at, f.id`, [run, live])).rows;
}

export function readMilestoneFindings(project: string, milestone: string, version?: string) {
  validateId(project, 'project');
  validateId(milestone, 'milestone');
  if (version !== undefined) validateId(version, 'product version');
  return withDatabase(3000, async client => {
    if (!(await client.query('SELECT 1 FROM public.milestones WHERE project_id=$1 AND id=$2', [project, milestone])).rowCount)
      throw new ProjectError(404, 'Milestone not found.');
    if (!await hasMilestoneReviewPolicy(client)) return [];
    return (await client.query(
      `SELECT f.* FROM public.milestone_review_findings f
       JOIN public.checkpoint_revisions r ON r.id=f.revision_id
       JOIN public.checkpoint_versions cv ON cv.id=r.checkpoint_version_id
       WHERE f.project_id=$1 AND f.milestone_id=$2 AND ($3::uuid IS NULL OR cv.project_version_id=$3)
       ORDER BY f.created_at,f.id`, [project, milestone, version ?? null])).rows;
  });
}
