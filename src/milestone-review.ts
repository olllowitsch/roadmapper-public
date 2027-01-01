import type { Client } from 'pg';
import { ProjectError, validateId } from './projects.js';
import { withDatabase } from './database.js';
import { hasMilestoneReviewPolicy } from './milestone-review-policy.js';
import type { Deferral } from './provisional-development.js';
import { approvedPersonalDeferral, isDeferrablePersonal, validateReview } from './review.js';
import { criterionMarkers } from './strict-review.js';

type Report = NonNullable<ReturnType<typeof validateReview>['data']>;
type Finding = Report['findings'][number];
type Decision = { status: 'not_run' | 'verified' | 'failed' | 'critical' | 'blocked' | 'unverified'; reason: string };
export type ReviewGate = Decision & {
  candidate: string;
  packages: string[];
  plan_hash: string;
  review_job?: string;
};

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

export const missingReview: Decision = { status: 'unverified', reason: 'Technical REVIEW evidence is missing, unverified or bound to another candidate or plan.' };
export const permitsPrivate = ({ status }: Decision) => ['not_run','verified','failed'].includes(status);
export type AggregateCoverage = {
  job: string; candidate: string; hash: string; result: string;
  covers(revision: string, binding: string, criteria: string[]): boolean;
};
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
