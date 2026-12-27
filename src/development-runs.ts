import { activeFixesBasis, authorizedChecks } from './fixes-consolidation.js';
import { originalTest, personalEvidence } from './finding-observation.js';
import { correctionOrderHash, finishedPackageProof, hasPackageSchema, parsePackageCorrection } from './code-packages.js';
import { jobAction } from './jobs.js';
import { assignedModelIssue } from './ai-profiles.js';
import { isDeepStrictEqual } from 'node:util';
import { codeWorktree } from './code-jobs.js';
import { enqueueMilestoneReview, freezeMilestoneReview, hasMilestoneRepeats, jsonDigest, milestoneJobReviewEvidence, milestoneReviewCandidate, milestoneReviewJob, milestoneReviewOrderSql,
  matchesMilestoneReviewProfile, milestoneReviewAssignment, milestoneReviewJobDefinition, verifyMilestoneReviewResult, type FrozenMilestoneReview, type MilestoneRepeat } from './milestone-review-order.js';
import { runReviewFindings, type AggregateCoverage } from './milestone-review.js';
import { checkPlan, planCoverage, planHash, planProfiles, validatePlan, type PlanRelease } from './checkpoint-plans.js';
import { checkpointReviewSql, effectiveReviewPolicySql, hasCriticalReproduction, hasMilestoneReviewPolicy, reviewPolicySettings,
  type CheckpointReview, type MilestoneReviewTarget, type ReviewPolicy } from './milestone-review-policy.js';
import { releaseDecision, resumeProviderWait } from './automatic-starts.js';
import { criterionMarkers, strictIdentitySql } from './strict-review.js';
import { parseReviewJson, reviewSnapshot } from './review.js';
import { confirmPrivateCriteria } from './criteria.js';
import { authorizeAcceptance, readAcceptance, requireIdleDevelopment, requireNoAcceptance } from './acceptance.js';
import { activeBatch, appendBatchEvent, batchEntries, deferralSnapshot, hasProvisionalDevelopment, privateGitOrder,
  pendingBatchItems, requireBatchEvidence, type BatchEntry, type BatchEvent, type BatchItem,
  type BatchState, type Criterion, type Deferral } from './provisional-development.js';
import { createHash } from 'node:crypto';
import type { Client } from 'pg';
import { cancelQueuedRunGit, developmentWorkspace, discardedRevisionSql, retryableInitialGitFailure, setAsideRevisionSql } from './checkpoint-git.js';
import { definitionSnapshotSql } from './code-jobs.js';
import { withDatabase } from './database.js';
import { requireNoRelease, requireOldestUnpublished } from './product-releases.js';
import { ProjectError, requireWritableProject, validateId, withLockedProject, type Project } from './projects.js';
import { defaultWeeklyReserve, enforceReserve, lockWeeklyReserve, pendingQuotaStop, readReserve } from './quota.js';
import { automaticJobIdsSql } from './usage.js';
import { collectMilestoneFixes, fixesVersionSql, type FixesReview } from './milestone-fixes.js';
import { checkReviewCandidate, releaseRunCheckpoint, replaceBatchRevision, requireCompatibleCriteria } from './roadmap.js';

type Selection = { version: string; workspace: string; start: string; end: string };
type Target = { checkpoint: string; milestone: string; revision: string; label: string; binding: string; deferrable?: Criterion[]; milestone_review?: MilestoneReviewTarget };
type Scope = Selection & { milestone_mode?: true; deferrals?: Deferral[]; version_name: string; workspace_name: string; policy: string; targets: Target[]; milestone_review_order?: FrozenMilestoneReview };
type Run = {
  id: string; project_id: string; scope: Scope; fingerprint: string; completed: number; generation: number;
  state: 'running' | 'pausing' | 'paused' | 'stopped' | 'completed'; detail: string | null; last_commit: string | null;
  batch_state?: BatchState | null; main_base?: string | null; batch_audit?: BatchEvent[];
  operation_id: string | null; apply_attempt: number | null;
};
type MilestoneResult = NonNullable<Awaited<ReturnType<typeof verifyMilestoneReviewResult>>>;
const repeatPause = 'Fixes CODE verified. Resume to prepare the independent Milestone re-review.';
const repeatReady = 'Fixes candidate sealed. Resume to start the independent Milestone re-review.';
type Owner = Project & { ai_profiles?: { provider_policy?: unknown }; auto_workflow: boolean; quota_source: string | null; quota_pause: string | null };

const openStates = ['running', 'pausing', 'paused'];
const changed = 'The approved version, range, definitions, workspace or workflow policy changed.';
const workflowDisabled = 'Auto-Workflow was disabled.';
const reviewReady = 'Approved end reached. Review the private batch for personal acceptance.';
const workflowRestored = 'Auto-Workflow is enabled again. Resume the private batch to review its evidence.';
const reviewInterruptions = [workflowDisabled, workflowRestored];
const interruptedReview = (run: Run) => run.batch_state === 'review' && run.state === 'stopped' &&
  reviewInterruptions.includes(run.detail ?? '');
// A stronger stop must also revoke a suspended review, even if the setting
// or agent is later restored. Schema 051 has no batch_state column.
const stoppableSql = `(r.state=ANY($1::text[]) OR (r.state='stopped' AND
  to_jsonb(r)->>'batch_state'='review' AND r.detail=ANY($2::text[])))`;
const milestoneReviewPause = 'Paused before Milestone REVIEW. Resume to start the approved independent review.';
const operatorPause = 'Paused at the checkpoint boundary by the operator.';
const pendingPause = 'Pause requested. The current checkpoint may finish.';
const gitCapabilityWait = 'Git preparation is waiting for the approved workspace agent to report both accept_verified_main and accept_git_recovery.';
const batchCapabilityWait = 'Private Git preparation requires accept_private_batch, accept_verified_main and accept_git_recovery.';
const retryGitCapabilityWait = 'Git preparation retry is waiting for the approved workspace agent with accept_initial_git_retry.';
const waitingForGit = (run: Run) => [gitCapabilityWait, batchCapabilityWait, retryGitCapabilityWait].some(detail => run.detail === detail);

export async function hasDevelopmentRuns(client: Client) {
  return Boolean((await client.query('SELECT 1 FROM public.schema_migrations WHERE version=51')).rowCount);
}

// The settings transaction holds the exclusive reserve lock. Run transitions
// take the shared lock before reading or writing run state.
export async function stopRunsForReserveChange(client: Client) {
  if (!await hasDevelopmentRuns(client)) return;
  await client.query(`UPDATE public.development_runs r SET state='stopped', detail=$3, generation=r.generation+1
    FROM public.projects p WHERE p.id=r.project_id AND (p.quota_source IS NOT NULL OR p.ai_profiles ? 'provider_policy') AND ${stoppableSql}`,
    [openStates, reviewInterruptions, 'The approved weekly quota reserve changed.']);
}

// Quota enforcement holds the project and shared reserve locks.
export async function stopRunForQuota(client: Client, project: string, reason: string) {
  if (!await hasDevelopmentRuns(client)) return;
  await client.query(`UPDATE public.development_runs r SET state='stopped', detail=$3, generation=generation+1
    WHERE project_id=$4 AND ${stoppableSql}`, [openStates, reviewInterruptions, reason, project]);
}

// The disable transaction holds the agent lock used by Git assignment and dispatch.
// The first operation records the approved agent even when paused between checkpoints.
export async function stopRunsForDisabledAgent(client: Client, agent: string) {
  if (!await hasDevelopmentRuns(client)) return;
  await client.query(`UPDATE public.development_runs r SET state='stopped', detail=$3, generation=r.generation+1
    FROM public.development_run_operations o JOIN public.git_operations g ON g.id=o.operation_id
    WHERE o.run_id=r.id AND o.position=0 AND g.agent_id=$4 AND ${stoppableSql}`,
    [openStates, reviewInterruptions, 'The approved workspace agent was disabled.', agent]);
}

async function makeScope(client: Client, project: string, selection: Selection, preparing: boolean, deferrals?: Deferral[], milestoneMode?: true, frozen?: FrozenMilestoneReview) {
  const { version, workspace, start, end } = selection;
  await requireOldestUnpublished(client, project, version);
  const assignment = await developmentWorkspace(client, project, workspace);
  const { rows: [settings] } = await client.query(
    `SELECT pv.version AS version_name, w.name AS workspace_name, w.review_profile,
       encode(sha256(convert_to(jsonb_build_array(pv.version, pv.sequence_number, p.ai_profiles, p.session_modes,
         p.automatic_code_retries, p.quota_source,
         (SELECT jsonb_build_array(plan.version, plan.enabled) FROM public.isolated_test_plans plan WHERE plan.workspace_id=w.id ORDER BY plan.version DESC LIMIT 1), CASE WHEN p.quota_source IS NOT NULL OR p.ai_profiles ? 'provider_policy' THEN coalesce(s.weekly_reserve_percent,${defaultWeeklyReserve}) END,
         to_jsonb(w))::text,'UTF8')), 'hex') AS policy
     FROM public.projects p JOIN public.project_versions pv ON pv.project_id=p.id AND pv.id=$2 AND pv.released_at IS NULL
     JOIN public.workspaces w ON w.project_id=p.id AND w.id=$3
     LEFT JOIN public.instance_settings s ON s.singleton WHERE p.id=$1`, [project, version, assignment.id]);
  if (!settings) throw new ProjectError(409, changed);
  const { rows } = await client.query<Target & { status: string; auto_release: boolean; eligible: boolean; criteria_source: string; advisory: string | null; plan: unknown; review_policy: ReviewPolicy; aggregate: boolean; choice: CheckpointReview; released_plan: boolean }>(
    `WITH bounds AS (
       SELECT min(ARRAY[m.number,c.number]) FILTER(WHERE c.id=$3) AS first,
              min(ARRAY[m.number,c.number]) FILTER(WHERE c.id=$4) AS last
       FROM public.checkpoints c JOIN public.milestones m ON m.id=c.milestone_id AND m.project_id=$1
       WHERE c.id IN ($3,$4)
     )
     SELECT c.id AS checkpoint, m.id AS milestone, r.id AS revision, 'M'||m.number||'.'||c.number AS label,
       cv.status, cv.auto_release, r.acceptance_criteria AS criteria_source, r.advisory_visual_review AS advisory,
       to_jsonb(r)->'development_plan' AS plan, to_jsonb(r)->>'plan_release' IS NOT NULL AS released_plan,
       ${effectiveReviewPolicySql} AS review_policy, coalesce((to_jsonb(m)->>'milestone_review_enabled')::boolean,false) AS aggregate, ${checkpointReviewSql} AS choice,
       r.id IS NOT NULL AND NOT ${discardedRevisionSql('r.id')} AND NOT ${setAsideRevisionSql('r.id')} AND
       r.goal ~ '[^[:space:]]' AND r.initial_situation ~ '[^[:space:]]' AND r.scope ~ '[^[:space:]]' AND
       r.out_of_scope ~ '[^[:space:]]' AND r.expected_result ~ '[^[:space:]]' AND
       r.acceptance_criteria ~ '[^[:space:]]' AND r.practical_test ~ '[^[:space:]]' AS eligible,
       encode(sha256(convert_to(jsonb_build_array(cv.id, cv.auto_release, m.title,
          extract(epoch FROM r.updated_at)::text,
          CASE WHEN $5 THEN (${definitionSnapshotSql} - ARRAY['development_plan','plan_release']) ||
            jsonb_build_object('development_plan',to_jsonb(r)->'development_plan',
              'review_policy',${effectiveReviewPolicySql},'checkpoint_review',${checkpointReviewSql})
          ELSE ${definitionSnapshotSql} END)::text,'UTF8')), 'hex') AS binding
     FROM public.checkpoint_versions cv JOIN public.project_versions pv ON pv.id=cv.project_version_id AND pv.project_id=$1
     JOIN public.projects p ON p.id=pv.project_id
     JOIN public.checkpoints c ON c.id=cv.checkpoint_id JOIN public.milestones m ON m.id=c.milestone_id AND m.project_id=$1
     LEFT JOIN LATERAL (SELECT * FROM public.checkpoint_revisions r WHERE r.checkpoint_version_id=cv.id
       ORDER BY revision_number DESC LIMIT 1) r ON true
     CROSS JOIN bounds b WHERE cv.project_version_id=$2 AND ${fixesVersionSql} IS NULL
       AND ARRAY[m.number,c.number] BETWEEN b.first AND b.last
     ORDER BY m.number,c.number`, [project, version, start, end, !!milestoneMode]);
  if (!rows.length || rows[0].checkpoint !== start || rows.at(-1)?.checkpoint !== end) {
    throw new ProjectError(409, 'Choose ordered start and end checkpoints in the selected version.');
  }
  // Preflight the whole range before approval and explain every blocking problem together.
  const problems: string[] = [];
  const warnings: string[] = [];
  for (const [index, target] of rows.entries()) {
    const problem = (message: string) => { problems.push(message); };
    if (preparing && target.status !== 'concept') problem(`${target.label} must have Concept status.`);
    if (index > 0 && !target.auto_release) problem(`${target.label} follows the start checkpoint and needs AutoRelease enabled.`);
    if (!target.eligible) {
      problem(`${target.label} must have a complete current definition.`);
      continue;
    }
    try {
      requireCompatibleCriteria(target.criteria_source);
      if (!milestoneMode) {
        if (target.plan) problem(`${target.label} has a checkpoint plan that requires an individual release.`);
        continue;
      }
      if (target.review_policy !== 'milestone') problem(`${target.label} requires explicit Milestone review policy.`);
      if (!target.plan || preparing && target.released_plan) {
        problem(`${target.label} requires an unreleased structured CODE package plan.`);
        continue;
      }
      const checked = checkPlan(target.plan, target.revision, target.criteria_source);
      if (!checked.plan) {
        problem(`${target.label}: ${checked.issues.join(' ')}`);
        continue;
      }
      const plan = checked.plan;
      if (!plan.work_packages.length) problem(`${target.label} needs at least one CODE package.`);
      const coverage = planCoverage(plan, target.revision, target.criteria_source);
      if (coverage.uncovered.length) warnings.push(`${target.label}: no core test for ${coverage.uncovered.join(', ')}.`);
      if (coverage.every_package.length && plan.work_packages.length > 1)
        warnings.push(`${target.label}: ${coverage.every_package.join(', ')} run${coverage.every_package.length > 1 ? '' : 's'} in every package from ${plan.work_packages[0].id}.`);
      if (preparing && plan.work_packages.length) await planProfiles(client, project, assignment, plan, target.revision);
      const markers = reviewSnapshot(target.revision, target.criteria_source).criteria.map(criterionMarkers);
      if (target.choice === 'skip' && markers.some(item => item.service || item.deferrable))
        problem(`${target.label} requires REVIEW for a mandatory service or personal criterion.`);
      else if (target.choice === 'skip' && await hasCriticalReproduction(client, target.revision))
        problem(`${target.label} requires REVIEW to recheck a reproduced Critical finding.`);
      target.milestone_review = { choice: target.choice, plan_hash: planHash(plan, target.revision) };
    } catch (error) {
      if (!(error instanceof ProjectError)) throw error;
      problem(error.message.startsWith(target.label) ? error.message : `${target.label}: ${error.message}`);
    }
  }
  if (!milestoneMode && rows.some(row => row.aggregate)) problems.push('Select private Milestone mode for the enabled Milestone REVIEW.');
  if (problems.length === 1) throw new ProjectError(409, problems[0]);
  if (problems.length) throw new ProjectError(409, `Preflight found ${problems.length} problems: ${problems.map((item, i) => `(${i + 1}) ${item}`).join(' ')}`);
  const snapshots = deferrals ? rows.map(row => deferralSnapshot(row.revision, row.criteria_source, row.advisory)) : [];
  const candidates = snapshots.map(({ criteria }, i) => ({ checkpoint: rows[i].checkpoint, criteria }));
  if (deferrals?.some(item => !candidates.some(target => target.checkpoint === item.checkpoint &&
     target.criteria.some(criterion => criterion.id === item.criterion)))) {
    throw new ProjectError(409, 'Choose explicitly deferrable personal criteria in the approved range.');
  }
  const { review_profile, ...names } = settings;
  const enabled = rows.some(row => row.aggregate);
  if (enabled && !milestoneMode) throw new ProjectError(409, 'Select private Milestone mode for the enabled Milestone REVIEW.');
  const order = enabled && await freezeMilestoneReview(client, project, version, assignment, rows,
    review_profile, preparing, frozen);
  const scope: Scope = { ...selection, ...names, ...(order && { milestone_review_order: order }), ...(deferrals && { deferrals }), ...(milestoneMode && { milestone_mode: true }),
    targets: rows.map(({ status, eligible, auto_release, criteria_source, advisory, plan, released_plan, choice, review_policy, aggregate, ...target },index) =>
      ({ ...target, ...(deferrals && { deferrable: candidates[index].criteria }) })) };
  // Use canonical jsonb ordering for identical fingerprints after a database round-trip.
  const { rows: [digest] } = await client.query("SELECT encode(sha256(convert_to($1::jsonb::text,'UTF8')),'hex') AS fingerprint", [scope]);
  // Capture the approved definitions before an edit can replace them in the same revision.
  // Keep the audit projection out of the scope fingerprint and omit unselected text.
  function approval(selected: Deferral[], previous?: Scope) {
    return { scope: { ...selection, policy: scope.policy, milestone_mode: scope.milestone_mode }, deferrals: selected,
      bindings: scope.targets.map(({ checkpoint, revision, binding, milestone_review }, i) => ({
        checkpoint, revision, binding, milestone_review, ...(previous && { previous: previous.targets[i].binding }),
        snapshot: snapshots[i].hash, criteria: snapshots[i].criteria.filter(item =>
          selected.some(d => d.checkpoint === checkpoint && d.criterion === item.id)),
      })) };
  }
  return { scope, fingerprint: digest.fingerprint as string, statuses: rows.map(row => row.status), candidates, approval, warnings };
}

async function latest(client: Client, project: string, id?: string, version?: string) {
  const { rows: [run] } = await client.query<Run>(
    `SELECT r.*, o.operation_id, o.apply_attempt FROM public.development_runs r
     LEFT JOIN public.development_run_operations o ON o.run_id=r.id AND o.position=r.completed AND to_jsonb(o)->>'invalidated_at' IS NULL
     WHERE r.project_id=$1 AND ($2::uuid IS NULL OR r.id=$2)
       AND ($3::uuid IS NULL OR r.scope->>'version'=$3::uuid::text)
     ORDER BY (coalesce(to_jsonb(r)->>'batch_state' IN ('building','review','integration'),false) OR r.state IN ('running','pausing','paused')) DESC, r.created_at DESC,r.id DESC LIMIT 1`, [project, id ?? null, version ?? null]);
  return run;
}

async function owner(client: Client, project: string) {
  const { rows: [row] } = await client.query<Owner>('SELECT * FROM public.projects WHERE id=$1', [project]);
  if (!row) throw new ProjectError(404, 'Project not found.');
  return row;
}

async function setState(client: Client, run: Run, state: Run['state'], detail: string | null) {
  await client.query(`UPDATE public.development_runs SET state=$2,detail=$3,generation=generation+1
    WHERE id=$1 AND state=ANY($4::text[])`, [run.id, state, detail, openStates]);
  return detail;
}

// Remain at the approved end. No launch, Git order or personal decision.
// The event advances the generation once, including across off/on cycles.
async function transitionReview(client: Client, run: Run, state: 'paused' | 'stopped', detail: string, event: BatchEvent) {
  const updated = await client.query(`UPDATE public.development_runs SET state=$3,detail=$4
    WHERE id=$1 AND batch_state='review' AND generation=$2`,
    [run.id, run.generation, state, detail]);
  if (!updated.rowCount) throw new ProjectError(409, 'The batch changed. Refresh its evidence.');
  await appendBatchEvent(client, run.id, event);
}

async function scopeProblem(client: Client, run: Run, accepting = false) {
  try {
    const { workspace, version, start, end } = run.scope;
    const plan = await makeScope(client, run.project_id, { workspace, version, start, end }, false, run.scope.deferrals, run.scope.milestone_mode, run.scope.milestone_review_order);
    if (plan.fingerprint !== run.fingerprint || plan.statuses.some((status, index) => {
      const expected = index < run.completed || (accepting && index === run.completed) ? (run.batch_state && run.batch_state !== 'integrated' ? 'provisional' : 'accepted') :
        index === run.completed && run.operation_id ? 'in_progress' : 'concept';
      return status !== expected;
    })) return changed;
  } catch (error) {
    if (!(error instanceof ProjectError)) throw error;
    if (run.scope.milestone_review_order && error.message.startsWith('The frozen Milestone REVIEW')) return error.message;
    return changed;
  }
  return null;
}

async function workflowProblem(client: Client, project: Owner, write: boolean) {
  if (project.readonly || project.archived) return 'The project is read-only or archived.';
  const quota = write ? await enforceReserve(client, project) : !project.ai_profiles?.provider_policy && project.quota_source &&
    (project.quota_pause || (await readReserve(client, project.quota_source)).reason || await pendingQuotaStop(client, project.id));
  return quota || (!project.auto_workflow ? project.quota_pause || workflowDisabled : null);
}

const providerPause = 'Waiting for an approved provider · ';
const waitingForProvider = (run: Run) => run.state === 'paused' && run.detail?.startsWith(providerPause);

export async function pauseForProvider(client: Client, run: Run, detail: string) {
  if (run.state !== 'running' || run.batch_state === 'review') return false;
  await setState(client, run, 'paused', providerPause + detail);
  return true;
}

async function operationFailure(client: Client, run: Run) {
  if (!run.operation_id) return null;
  const { rows: [proof] } = await client.query(
    `SELECT g.status AS git, g.detail, g.auto_code, a.state AS acceptance, a.detail AS inspection_detail, a.criterion_state,
       j.job_type, j.status AS job, j.failure, j.auto_review, j.retry_decision, j.review_binding
     FROM public.git_operations g LEFT JOIN public.checkpoint_acceptances a ON a.git_operation_id=g.id
     LEFT JOIN LATERAL (SELECT * FROM public.jobs WHERE git_operation_id=g.id AND job_type IN ('CODE','REVIEW')
       ORDER BY created_at DESC,id DESC LIMIT 1) j ON true WHERE g.id=$1`, [run.operation_id]);
  if (!proof) return 'The assigned Git operation is missing.';
  if (['failed','unclear'].includes(proof.git)) return proof.detail ?? 'Git preparation failed.';
  if (waitingForProvider(run) && (proof.auto_code?.provider_wait === run.id && !proof.job ||
      proof.auto_review?.provider_wait === run.id && proof.job === 'completed' && proof.acceptance === 'ready')) return null;
  if (proof.auto_code?.state === 'blocked') return proof.auto_code.detail;
  if (['failed','cancelled'].includes(proof.job)) return proof.failure ? `${proof.job_type} ${proof.job} · ${proof.failure}` : `${proof.job_type} ${proof.job}.`;
  if (proof.auto_review?.state === 'blocked') return proof.auto_review.detail;
  if (proof.job_type === 'CODE' && proof.job === 'completed' && proof.auto_review?.state === 'armed')
    return 'CODE completed without verified candidate evidence.';
  if (['blocked','inspect_failed'].includes(proof.acceptance)) return proof.inspection_detail ?? 'Candidate inspection or acceptance failed.';
  if (proof.acceptance === 'ready' && proof.job_type === 'REVIEW' && proof.job === 'completed') {
    const verdicts = Object.values(proof.criterion_state?.verdicts ?? {});
    if (verdicts.includes('BLOCKED') || proof.criterion_state?.review_blocked) return proof.retry_decision?.detail ?? 'REVIEW blocked.';
    if (verdicts.includes('MANUAL_REQUIRED')) return 'A binding criterion requires a manual decision (MANUAL_REQUIRED).';
    if (['paused','stopped'].includes(proof.retry_decision?.state)) return proof.retry_decision.detail;
    return proof.review_binding?.diagnostic ?? 'Technical REVIEW evidence is missing or unverified.';
  }
  return null;
}

const correctionTitle = 'Correct blocked work package';
const correctionBlocked = 'Only the blocked current package of this stopped private run can be corrected.';

// M10.50: the only exception to the private batch lock for CODE. A stopped
// building batch whose halt reason is exactly the blocked current package
// attempt may receive one operator-approved correction child in the same run.
async function correctablePackage(client: Client, run: Run) {
  if (run.batch_state !== 'building' || run.state !== 'stopped' || !run.operation_id || !run.detail ||
      !await hasPackageSchema(client)) return;
  const { rows: [job] } = await client.query<{ id: string; parent_job_id: string | null; status: string; job_type: string;
    workspace_id: string; revision: string; binding: { id: string; order: number } | null; receipt: { state?: string; invalidated_by?: string } | null }>(
    `SELECT id, parent_job_id, status, job_type, workspace_id, checkpoint_revision_id AS revision,
       definition_snapshot->'package_execution' AS binding, to_jsonb(j)->'auto_review' AS receipt
     FROM public.jobs j WHERE git_operation_id=$1 AND job_type IN ('CODE','REVIEW')
     ORDER BY created_at DESC, id DESC LIMIT 1`, [run.operation_id]);
  if (!job || job.job_type !== 'CODE' || !job.binding || job.receipt?.invalidated_by ||
      ['queued', 'running'].includes(job.status) ||
      !(job.receipt?.state === 'blocked' || ['failed', 'cancelled'].includes(job.status)) ||
      job.revision !== run.scope.targets[run.completed]?.revision) return;
  if (await operationFailure(client, run) !== run.detail) return;
  return { source_job: job.id, parent_job_id: job.parent_job_id ?? job.id, workspace_id: job.workspace_id,
    revision: job.revision, package: job.binding.id, order: job.binding.order, detail: run.detail };
}

// A lost response or second click finds the child already bound to this run.
async function boundCorrection(client: Client, run: Run, source: string) {
  const { rows: [job] } = await client.query<{ id: string; workspace_id: string; correction: {
    request: unknown; order_hash?: string; run?: { run: string } } }>(
    `SELECT j.id, j.workspace_id, j.definition_snapshot->'package_execution'->'correction' AS correction
     FROM public.jobs j JOIN public.development_run_operations o ON o.operation_id=j.git_operation_id AND o.run_id=$1
     WHERE j.project_id=$2 AND j.definition_snapshot->'package_execution'->'correction'->'request'->>'source_job'=$3
       AND j.definition_snapshot->'package_execution'->'correction'->'run'->>'run'=$1::text
     ORDER BY j.created_at, j.id LIMIT 1`, [run.id, run.project_id, source]);
  return job;
}

function view(run: Run, problem?: string | null) {
  const { id, scope, fingerprint, completed, generation } = run;
  const { version, version_name, workspace, workspace_name, targets } = scope;
  return { id, fingerprint, version, version_name, workspace, workspace_name, completed, generation,
    targets: targets.map(({ checkpoint, revision, label, milestone_review }) => ({ checkpoint, revision, label, milestone_review })),
    ...(scope.milestone_mode && { milestone_mode: true, milestone_review_order: scope.milestone_review_order }),
    state: problem ? 'stopped' : run.state, detail: problem ?? run.detail,
    ...(run.batch_state && { batch_state: run.batch_state, main_base: run.main_base,
      deferrals: scope.deferrals, audit: run.batch_audit }) };
}

async function launch(client: Client, run: Run) {
  const target = run.scope.targets[run.completed];
  const operation = await releaseRunCheckpoint(client, run.project_id, target, run.scope.version, run.scope.workspace, !!run.scope.milestone_mode);
  await client.query('INSERT INTO public.development_run_operations (operation_id,run_id,position) VALUES ($1,$2,$3)',
    [operation.id, run.id, run.completed]);
  return operation.id;
}

// The operator approves the plan and scope at start. Git supplies its exact private base.
export async function bindRunPackagePlan(client: Client, run: Run, operation: string, base: string) {
  const target = run.scope.targets[run.completed];
  if (!run.scope.milestone_mode || !target.milestone_review) return;
  const { rows: [definition] } = await client.query(
    'SELECT development_plan, acceptance_criteria, plan_release FROM public.checkpoint_revisions WHERE id=$1', [target.revision]);
  const plan = validatePlan(definition.development_plan, target.revision, definition.acceptance_criteria);
  const plan_hash = planHash(plan, target.revision);
  if (definition.plan_release || plan_hash !== target.milestone_review.plan_hash)
    throw new ProjectError(409, 'The approved CODE package plan changed.');
  const workspace = await developmentWorkspace(client, run.project_id, run.scope.workspace);
  const release: PlanRelease = { package_execution: 1, revision_id: target.revision, base_commit: base,
    workspace_id: workspace.id, workspace, ...await planProfiles(client, run.project_id, workspace, plan, target.revision),
    plan_hash, target_fingerprint: target.binding };
  await client.query('UPDATE public.checkpoint_revisions SET plan_release=$2 WHERE id=$1', [target.revision, release]);
  await client.query('UPDATE public.git_operations SET auto_code=$2 WHERE id=$1',
    [operation, await releaseDecision(client, run.project_id, target.revision, workspace.id)]);
}

export function developmentRunStatus(project: string, version?: string, runId?: string) {
  validateId(project, 'project');
  if (version !== undefined) validateId(version, 'product version');
  if (runId !== undefined) validateId(runId, 'execution');
  return withDatabase(2000, async client => {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const state = await owner(client, project);
    if (!await hasDevelopmentRuns(client)) return { available: false };
    const run = await latest(client, project, runId, version);
    if (runId && !run) throw new ProjectError(404, 'Development run not found.');
    const problem = run && openStates.includes(run.state) && run.batch_state !== 'integration' ?
      await workflowProblem(client, state, false) || await operationFailure(client, run) || await scopeProblem(client, run) : null;
    const { rows: [workspace] } = await client.query('SELECT id,name FROM public.workspaces WHERE project_id=$1 AND primary_workspace', [project]);
    const { rows: checkpoints } = version ? await client.query(
      `SELECT c.id, 'M'||m.number||'.'||c.number||' · '||c.title AS label
       FROM public.checkpoint_versions cv JOIN public.project_versions pv ON pv.id=cv.project_version_id AND pv.project_id=$1
       JOIN public.checkpoints c ON c.id=cv.checkpoint_id JOIN public.milestones m ON m.id=c.milestone_id AND m.project_id=$1
       WHERE pv.id=$2 AND pv.released_at IS NULL AND cv.status='concept' AND ${fixesVersionSql} IS NULL
       ORDER BY m.number,c.number`, [project, version]) : { rows: [] };
    const review_policy = await reviewPolicySettings(client, project);
    // Keep historical evidence out of the live actions and polling payload.
    const history = review_policy && run && !runId ? (await client.query(
      `SELECT id, state, batch_state, created_at, scope->>'version_name' AS version_name,
         scope->'targets'->0->>'label' AS first, scope->'targets'->-1->>'label' AS last
       FROM public.development_runs
       WHERE project_id=$1 AND scope @> '{"milestone_mode":true}' AND id<>$2
         AND ($3::uuid IS NULL OR scope->>'version'=$3::uuid::text)
       ORDER BY created_at DESC,id DESC`, [project, run.id, version ?? null])).rows : [];
    const provisional_available = await hasProvisionalDevelopment(client);
    const entries = run?.batch_state ? await batchEntries(client, run.id, true) : [];
    const live = entries.filter(row => !row.invalidated_at);
    const aggregate = run?.scope.milestone_review_order && await milestoneReviewJob(client, run.id);
    const repeated = run?.scope.milestone_review_order && await milestoneReviewJob(client, run.id, true);
    const completed = [aggregate, repeated].filter(job => job?.status === 'completed');
    const reviewDisplay = completed.length ? await milestoneJobReviewEvidence(client, completed.map(job => job.id)) : undefined;
    const jobDisplay = (job: typeof aggregate) => job && {
      job_type: 'REVIEW', status: job.status, cancel_requested_at: job.cancel_requested_at, ...reviewDisplay?.get(job.id),
    };
    const milestone_review = run?.scope.milestone_mode && (aggregate ?
      { job: aggregate.id, process_status: aggregate.status, job_display: jobDisplay(aggregate), candidate: aggregate.definition_snapshot.expected_candidate,
        ...(aggregate.milestone_result ?? { status: aggregate.cancel_requested_at || aggregate.status === 'cancelled' ? 'stopped' :
          aggregate.status === 'failed' ? 'unverified' : aggregate.status,
          reason: aggregate.cancel_requested_at ? 'Milestone REVIEW cancelled by the operator or workflow.' :
            aggregate.failure ?? run.detail }) } :
      { status: run.scope.milestone_review_order ? run.state === 'stopped' ? 'stopped' : 'waiting' : 'skipped',
        reason: !run.scope.milestone_review_order ? 'Milestone REVIEW was disabled in the approved run.' :
          run.state === 'stopped' ? run.detail : 'Waiting for the complete private checkpoint chain.' });
    const fixes = run && fixesApproval(run);
    const repeatsAvailable = !!fixes?.released && await hasMilestoneRepeats(client);
    const repeatResult = repeated?.milestone_result as MilestoneResult | undefined;
    const repeatOrder = repeated?.definition_snapshot.milestone_repeat as MilestoneRepeat | undefined;
    const awaiting = repeatsAvailable && fixes.released && !repeated && (await client.query(
      `SELECT auto_review->>'detail' AS detail FROM public.jobs WHERE git_operation_id=$1 AND job_type='CODE' AND auto_review->>'state'='finished'
       AND NOT (auto_review ? 'invalidated_by')`, [fixes.released])).rows[0];
    const { residuals, pending, confirmed } = run && repeatResult?.comparison && repeatOrder ?
      repeatDecisions(run, repeated.id, repeatResult, repeatOrder) : { residuals: [], pending: [], confirmed: [] };
    const waived = run?.batch_audit?.findLast(event => event.review_job === repeated?.id && event.repeat_deferrals)?.repeat_deferrals ?? [];
    const mandatory = !!repeatResult?.criteria?.length && repeatTechnicalChecksPassed(repeatResult) &&
      repeatResult.candidate === repeated.definition_snapshot.expected_candidate &&
      repeatResult.candidate === repeated.review_binding?.reported_candidate &&
      repeatResult.snapshot_hash === run?.scope.milestone_review_order?.hash &&
      !!repeated.result && repeatResult.result_sha256 === createHash('sha256').update(repeated.result).digest('hex');
    const repeatPending = !mandatory || !repeatResult?.comparison || repeatResult.status === 'critical' ||
      residuals.some(item => !item.eligible || !waived.some(row => row.finding === item.id));
    const repeatResume = run?.batch_state === 'review' && state.auto_workflow && !problem && (
      awaiting && !live.some(entry => ['inspect_queued','inspecting','apply_queued','applying'].includes(entry.acceptance_state ?? '')) ||
      repeated && (mayRetryRepeat(repeated) || mayResumeRepeat(run, repeated)));
    const items = run?.batch_state ? pendingBatchItems(live, run.batch_audit!) : [];
    // The same complete receipt proof as the integration action, without its live
    // order locks. The action, Git order and receipt repeat it.
    let covered = false;
    const chain = run?.batch_state === 'review' && run.scope.milestone_review_order && !fixes?.released &&
      live.some(entry => coveredGate(run, entry)) ? integrationChain(run, live) : undefined;
    if (run && chain && !chain.hasFixes) {
      try {
        const coverage = await aggregateCoverage(client, run, chain.regular, false);
        await checkChain(client, run, live, run.completed, true, { ...coverage, readOnly: true });
        covered = true;
      } catch (error) {
        if (!(error instanceof ProjectError)) throw error;
      }
    }
    const correctable = run && await correctablePackage(client, run);
    const correction = correctable && !await workflowProblem(client, state, false) && !await scopeProblem(client, run) &&
      { ...correctable, label: run.scope.targets[run.completed].label };
    const batch = run?.batch_state && { entries, items,
      ...(run.scope.milestone_mode && { findings: await runReviewFindings(client, run.id),
        milestone_review,
        ...(repeatsAvailable && fixes && { milestone_repeat: {
          job: repeated?.id, process_status: repeated?.status, job_display: jobDisplay(repeated), attempt: repeatOrder?.attempt,
          candidate: repeated?.definition_snapshot.expected_candidate,
          original_job: fixes.binding.review.job, original_candidate: fixes.binding.review.candidate,
          snapshot_hash: fixes.binding.review.snapshot_hash,
          status: repeatResult?.status ?? (repeated?.cancel_requested_at ? 'stopped' : repeated?.status ?? 'waiting'), reason: repeatResult?.reason ?? repeated?.failure ?? awaiting?.detail ?? run.detail,
          ...repeatResult,
          ...(repeatOrder && { originals: repeatOrder.originals.map(item => ({
            id: item.id, severity: item.severity, cause: item.original.cause,
          })) }),
          residuals, deferrals: waived, confirmed,
          pending: mandatory && repeatResult?.status === 'manual_required' ? pending : [],
          may_defer: mandatory && repeatResult?.status !== 'critical' && residuals.length > 0 && residuals.every(item => item.eligible) && !waived.length,
          may_pause: !repeated && run.state === 'paused' && !live.some(entry => entry.operation === fixes.released && entry.commit),
        } }),
        integration_pending: items.some(item => !item.approved) || (fixes?.released ? repeatPending :
          live.some(entry => entry.review_gate?.status !== 'verified' && !(covered && coveredGate(run, entry))) ||
          !!run.scope.milestone_review_order && aggregate?.milestone_result?.status !== 'verified') }),
      resume_review: repeatResume || interruptedReview(run) && state.auto_workflow ||
        run.state === 'paused' && run.detail === milestoneReviewPause,
      recovery_from: recoveryPosition(run, live), critical_rebuild: run.scope.milestone_mode && run.state === 'stopped' &&
        live[run.completed]?.review_gate?.status === 'critical',
      definition_changed: run.batch_state === 'building' && run.state === 'stopped' && run.detail === changed,
      ...(correction && { package_correction: correction }) };
    await client.query('COMMIT');
    return { available: true, provisional_available, run: run ? { ...view(run, problem), ...(batch && { batch }) } : null,
      workspace, checkpoints, review_policy, ...(history.length && { history }) };
  });
}

// Mutations hold the project lock, including the first Git assignment and every receipt replay.
export function changeDevelopmentRun(project: string, input: unknown, session?: string) {
  validateId(project, 'project');
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ProjectError(400, 'Choose a development run action.');
  const fields = input as Record<string, unknown>;
  const { action } = fields;
  const planning = action === 'preview' || action === 'start';
  const rebuilding = action === 'preview_rebuild' || action === 'rebuild';
  const batchAction = rebuilding || ['approve','reject','integrate','discard','recover','defer_repeat','confirm_finding'].includes(String(action));
  const correcting = action === 'correct_package';
  const allowed = planning ? ['action','version','workspace','start','end','deferrals','milestone_mode', ...(action === 'start' ? ['id','fingerprint'] : [])] :
    ['action','id','generation', ...(correcting ? ['package_correction','prompt'] : rebuilding ? ['deferrals', ...(action === 'rebuild' ? ['fingerprint','confirm_discard'] : [])] :
      action === 'confirm_finding' ? ['decision'] : action === 'defer_repeat' ? ['findings'] : batchAction ? ['items','confirm_discard'] : [])];
  if (Object.keys(fields).some(key => !allowed.includes(key)) || !batchAction && !correcting && !['preview','start','pause','resume','stop'].includes(String(action))) {
    throw new ProjectError(400, 'Choose one development run action.');
  }
  const readId = (key: string, label: Parameters<typeof validateId>[1]) => {
    const value = fields[key];
    if (typeof value !== 'string') throw new ProjectError(400, `Choose a ${label}.`);
    validateId(value, label);
    return value.toLowerCase();
  };
  return withLockedProject(project, async (client, state) => {
    requireWritableProject(state);
    if (!await hasDevelopmentRuns(client)) throw new ProjectError(409, 'Development runs require migration 051.');
    await lockWeeklyReserve(client);
    async function operator() {
      const result = await client.query('SELECT id FROM public.operator_sessions WHERE id=$1 FOR SHARE', [session]);
      if (!result.rowCount) throw new ProjectError(401, 'Operator session is no longer active.');
      return session!;
    }
    async function readDeferrals() {
      let deferrals: Deferral[] | undefined;
      if (fields.deferrals !== undefined) {
        if (!await hasProvisionalDevelopment(client)) throw new ProjectError(409, 'Private batches require migration 052.');
        if (!Array.isArray(fields.deferrals) || fields.deferrals.length > 200) throw new ProjectError(400, 'Choose deferrable criteria.');
        deferrals = fields.deferrals.map(item => {
          if (!item || typeof item.checkpoint !== 'string' || typeof item.criterion !== 'string' ||
              Object.keys(item).length !== 2) throw new ProjectError(400, 'Choose a checkpoint and criterion for each deferral.');
          validateId(item.checkpoint, 'checkpoint');
          return { checkpoint: item.checkpoint.toLowerCase(), criterion: item.criterion };
        }).sort((a, b) => a.checkpoint.localeCompare(b.checkpoint) || a.criterion.localeCompare(b.criterion));
        if (new Set(deferrals.map(item => item.checkpoint + item.criterion)).size !== deferrals.length)
          throw new ProjectError(400, 'Choose each deferral once.');
        if (action === 'start' && !deferrals.length && fields.milestone_mode !== true) throw new ProjectError(400, 'Approve at least one personal deferral for a private batch.');
      }
      return deferrals;
    }
    if (planning) {
      if (fields.milestone_mode !== undefined && fields.milestone_mode !== true)
        throw new ProjectError(400, 'Explicitly select Milestone mode for private development.');
      const milestoneMode = fields.milestone_mode as true | undefined;
      if (milestoneMode && !await hasMilestoneReviewPolicy(client))
        throw new ProjectError(409, 'Milestone mode requires migration 055.');
      const selection = { version: readId('version','product version'), workspace: readId('workspace','workspace'),
        start: readId('start','checkpoint'), end: readId('end','checkpoint') };
      const deferrals = await readDeferrals() ?? (milestoneMode ? [] : undefined);
      const id = action === 'start' ? readId('id','execution') : undefined;
      const existing = id ? await latest(client, project, id) : undefined;
      if (existing) {
        if (existing.scope.milestone_mode !== milestoneMode || existing.fingerprint !== fields.fingerprint || JSON.stringify(existing.scope.deferrals?.map(x => [x.checkpoint,x.criterion])) !==
          JSON.stringify(deferrals?.map(x => [x.checkpoint,x.criterion])) || (Object.keys(selection) as (keyof Selection)[])
          .some(key => existing.scope[key] !== selection[key])) throw new ProjectError(409, 'This run ID already has a different approval.');
        return view(existing);
      }
      if (await activeBatch(client, project)) throw new ProjectError(409, 'Resolve the current private batch first.');
      const previous = await latest(client, project);
      if (previous && openStates.includes(previous.state)) {
        const problem = await workflowProblem(client, state as Owner, false) ||
          await operationFailure(client, previous) || await scopeProblem(client, previous);
        if (!problem) throw new ProjectError(409, 'This project already has an open development run.');
        await setState(client, previous, 'stopped', problem);
      }
      const problem = await workflowProblem(client, state as Owner, false);
      if (problem) throw new ProjectError(409, problem);
      const plan = await makeScope(client, project, selection, true, deferrals, milestoneMode);
      if (!id) return { fingerprint: plan.fingerprint, ...(deferrals && { candidates: plan.candidates }), version_name: plan.scope.version_name,
        workspace_name: plan.scope.workspace_name, milestone_review_order: plan.scope.milestone_review_order,
        preflight: { problems: [], warnings: plan.warnings }, targets: plan.scope.targets.map(({ checkpoint, revision, label, milestone_review }) => ({ checkpoint, revision, label, milestone_review })) };
      if (fields.fingerprint !== plan.fingerprint) throw new ProjectError(409, 'The planned scope changed. Review the current range and approve it again.');
      const inserted = await client.query(`INSERT INTO public.development_runs (id,project_id,scope,fingerprint) VALUES ($1,$2,$3,$4)
        ON CONFLICT (id) DO NOTHING`, [id, project, plan.scope, plan.fingerprint]);
      if (!inserted.rowCount) throw new ProjectError(409, 'Choose a new development run ID.');
      if (deferrals) {
        await client.query("UPDATE public.development_runs SET batch_state='building' WHERE id=$1", [id]);
        await appendBatchEvent(client, id, { action: 'start', session: await operator(), fingerprint: plan.fingerprint,
          ...plan.approval(deferrals),
          ...(plan.scope.milestone_review_order ? { review_snapshot: plan.scope.milestone_review_order.hash } :
            milestoneMode ? { reason: 'Milestone REVIEW disabled in this approval.' } : {}) });
      }
      const run = (await latest(client, project, id))!;
      await launch(client, run);
      return view(run);
    }

    const run = await latest(client, project, readId('id','execution'));
    if (!run) throw new ProjectError(404, 'Development run not found.');
    if (!Number.isSafeInteger(fields.generation) || Number(fields.generation) < 0) throw new ProjectError(400, 'Refresh the development run.');
    if (correcting) {
      if (!run.batch_state) throw new ProjectError(409, 'Choose a private batch.');
      const approval = await operator();
      const request = parsePackageCorrection(fields.package_correction);
      if (!request || request.review_job_id || request.recovery_candidate)
        throw new ProjectError(400, 'Specify the blocked package job, finding, evidence and correction scope.');
      if (fields.prompt !== undefined && typeof fields.prompt !== 'string') throw new ProjectError(400, 'Invalid correction prompt.');
      const prompt = typeof fields.prompt === 'string' && fields.prompt.trim() ? fields.prompt : undefined;
      const existing = await boundCorrection(client, run, request.source_job);
      if (existing) {
        if (!isDeepStrictEqual(existing.correction.request, request) ||
            existing.correction.order_hash !== correctionOrderHash(existing.workspace_id, correctionTitle, prompt ?? null, []))
          throw new ProjectError(409, 'This package attempt already has a correction. Refresh the development run.');
        return view((await latest(client, project, run.id))!);
      }
      if (fields.generation !== run.generation) throw new ProjectError(409, 'The batch changed. Refresh its evidence.');
      const target = await correctablePackage(client, run);
      if (!target || target.source_job !== request.source_job) throw new ProjectError(409, correctionBlocked);
      const problem = await workflowProblem(client, state as Owner, true) || await scopeProblem(client, run);
      if (problem) throw new ProjectError(409, problem);
      const moved = await client.query(`UPDATE public.development_runs SET state='running',detail=NULL,generation=generation+1
        WHERE id=$1 AND generation=$2 AND state='stopped' AND batch_state='building' AND completed=$3`,
        [run.id, run.generation, run.completed]);
      if (!moved.rowCount) throw new ProjectError(409, 'The batch changed. Refresh its evidence.');
      const job = await jobAction(project, target.revision, {
        job_type: 'CODE', workspace_id: target.workspace_id, parent_job_id: target.parent_job_id, title: correctionTitle,
        package_correction: request, ...(prompt !== undefined && { prompt }),
      }, false, false, undefined, undefined, undefined,
      { run: run.id, generation: run.generation, operation: run.operation_id! })(client, state) as { id: string };
      await appendBatchEvent(client, run.id, { action: 'correct_package', session: approval, generation: run.generation,
        from: run.completed, reason: target.detail, revisions: [target.revision],
        correction: { source_job: target.source_job, job: job.id, package: target.package } });
      return view((await latest(client, project, run.id))!);
    }
    if (batchAction) {
      if (!run.batch_state) throw new ProjectError(409, 'Choose a private batch.');
      if (fields.generation !== run.generation) throw new ProjectError(409, 'The batch changed. Refresh its evidence.');
      const approval = await operator();
      const preview = await changeBatch(client, run, state as Owner, String(action), fields, approval,
        rebuilding ? await readDeferrals() : undefined);
      if (preview) return preview;
      return view((await latest(client, project, run.id))!);
    }
    const fixes = run.batch_state === 'review' && fixesApproval(run);
    if (fixes && fixes.released && ['pause','resume'].includes(String(action)) &&
        fields.generation === run.generation &&
        await hasMilestoneRepeats(client)) {
      const session = await operator();
      const previous = await milestoneReviewJob(client, run.id, true);
      if (action === 'pause') {
        if (previous || run.state !== 'paused') return view(run);
        await transitionReview(client, run, 'paused', repeatPause, { action: 'Pause Milestone re-review', session });
      } else {
        const problem = await workflowProblem(client, state as Owner, true) || await scopeProblem(client, run);
        if (problem) throw new ProjectError(409, problem);
        const resumeResult = previous && mayResumeRepeat(run, previous);
        if (previous && !resumeResult && !mayRetryRepeat(previous))
          throw new ProjectError(409, 'No Milestone re-review retry is available.');
        const entry = (await batchEntries(client, run.id)).find(item => item.operation === fixes.released);
        await transitionReview(client, run, 'paused', repeatReady, { action: 'Resume Milestone re-review', session });
        run.state = 'paused';
        run.detail = repeatReady;
        if (resumeResult) {
          if (!await currentMilestoneReviewOrder(client, previous.id))
            throw new ProjectError(409, 'The completed Milestone re-review evidence changed.');
          await setState(client, run, 'paused', previous.milestone_result.reason);
        } else if (entry?.commit) {
          await queueRepeat(client, run, previous ? 2 : 1);
        } else if (entry) {
          if (['ready','inspect_failed','stale'].includes(entry.acceptance_state ?? ''))
            await checkReviewCandidate(client, project, fixes.revision, 'before_review');
          else if (entry.acceptance_state === 'blocked') {
            await requireFixesSeal(client, run, entry, 'blocked');
            const checked = await readAcceptance(client, fixes.revision, entry.operation);
            if (!checked) throw new ProjectError(409, 'The Fixes Git receipt is no longer available.');
            await requireNoRelease(client, project);
            await authorizeAcceptance(client, project, fixes.revision, checked, null, true, true);
            await client.query('UPDATE public.development_run_operations SET provisional_receipt=$2 WHERE operation_id=$1',
              [entry.operation, { ...entry.receipt, attempt: checked.attempt + 1 }]);
            await recordRunApply(client, entry.operation, checked.attempt + 1);
          }
        } else {
          await prepareFixesRepeat(client, project, fixes.binding.review);
        }
      }
      return view((await latest(client, project, run.id))!);
    }
    if (action === 'resume' && (interruptedReview(run) || run.state === 'paused' && run.detail === milestoneReviewPause) &&
        fields.generation === run.generation) {
      const approval = await operator();
      const problem = await workflowProblem(client, state as Owner, true) || await scopeProblem(client, run);
      if (problem) throw new ProjectError(409, problem);
      await checkReviewChain(client, run, await batchEntries(client, run.id));
      await transitionReview(client, run, 'paused', reviewReady, { action, session: approval });
      if (run.scope.milestone_review_order && !await milestoneReviewJob(client, run.id))
        await queueMilestoneReview(client, run);
      return view((await latest(client, project, run.id))!);
    }
    if (run.scope.milestone_review_order && run.batch_state === 'review' && action === 'stop') {
      const session = await operator();
      const job = await milestoneReviewJob(client, run.id, true) ?? await milestoneReviewJob(client, run.id);
      if (job && ['queued','running'].includes(job.status)) {
        await cancelMilestoneReview(client, run.id);
        await transitionReview(client, run, 'stopped', 'Milestone REVIEW stopped by the operator.', { action, session });
      }
      return view((await latest(client, project, run.id))!);
    }
    if (run.batch_state && run.batch_state !== 'building') return view(run);
    // Stop applies to the approved run ID across concurrent pause and resume actions.
    if (!openStates.includes(run.state) || (action !== 'stop' && fields.generation !== run.generation)) return view(run);
    const problem = await workflowProblem(client, state as Owner, true) ||
      await operationFailure(client, run) || await scopeProblem(client, run);
    if (run.batch_state && !problem && action === 'stop' && !waitingForProvider(run)) {
      await setState(client, run, run.operation_id ? 'pausing' : 'paused',
        run.operation_id ? 'Stop requested at the current checkpoint boundary.' : 'Stopped at the checkpoint boundary.');
    } else if (problem || action === 'stop') {
      const detail = problem || 'Stopped by the operator.';
      await setState(client, run, 'stopped', detail);
      if (action === 'stop' && run.operation_id) await cancelQueuedRunGit(client, run.operation_id, detail);
    } else if (action === 'pause' && run.state === 'running') {
      await setState(client, run, run.operation_id ? 'pausing' : 'paused',
        run.operation_id ? (waitingForGit(run) ? run.detail : pendingPause) : operatorPause);
    } else if (action === 'resume' && (run.state === 'paused' || run.state === 'pausing')) {
      if (run.batch_state && run.completed)
        await checkChain(client, run, await batchEntries(client, run.id), run.completed);
      if (!run.operation_id) await launch(client, run);
      await setState(client, run, 'running', waitingForGit(run) ? run.detail : null);
      if (run.operation_id && waitingForProvider(run)) await resumeProviderWait(client, run.operation_id, run.id);
    }
    if (run.batch_state) await appendBatchEvent(client, run.id, { action: String(action), session: await operator() });
    return view((await latest(client, project, run.id))!);
  });
}

async function forOperation(client: Client, operation: string, lock = true) {
  if (!await hasDevelopmentRuns(client)) return;
  if (lock) await lockWeeklyReserve(client);
  const { rows: [run] } = await client.query<Run & { position: number }>(
    `SELECT r.*, o.operation_id, o.position, o.apply_attempt FROM public.development_run_operations o
     JOIN public.development_runs r ON r.id=o.run_id WHERE o.operation_id=$1 AND to_jsonb(o)->>'invalidated_at' IS NULL`, [operation]);
  return run;
}

const initialRetryUnavailable = 'Only the current Git preparation failure of this stopped private run can be retried.';

async function initialGitAssignment(client: Client, run: Run & { position: number }) {
  const { rows: [assignment] } = await client.query<{
    attempt: number; status: string; detail: string | null; base_commit: string | null;
  }>(`SELECT g.attempt,g.status,g.detail,g.base_commit
     FROM public.git_operations g JOIN public.development_run_operations o ON o.operation_id=g.id
     JOIN public.workspaces w ON w.id=g.workspace_id AND w.project_id=g.project_id
       AND w.primary_workspace AND w.agent_id=g.agent_id AND w.working_directory=g.workspace_directory
       AND w.repository_path=g.repository_path AND w.main_branch=g.main_branch
     JOIN public.agents a ON a.id=g.agent_id AND a.enabled
     JOIN public.checkpoint_revisions r ON r.id=g.revision_id
     WHERE g.id=$1 AND o.run_id=$2 AND g.project_id=$3 AND g.revision_id=$4 AND g.workspace_id=$5
       AND g.replaces_operation_id IS NULL AND o.delivered_at IS NOT NULL AND o.apply_attempt IS NULL
       AND o.invalidated_at IS NULL AND r.plan_release IS NULL
       AND NOT EXISTS (SELECT 1 FROM public.checkpoint_acceptances c WHERE c.git_operation_id=g.id)
       AND NOT EXISTS (SELECT 1 FROM public.git_operations other WHERE other.project_id=g.project_id
         AND other.id<>g.id AND other.status IN ('queued','dispatched','unclear'))
       AND NOT EXISTS (SELECT 1 FROM public.jobs j WHERE
         j.git_operation_id=g.id OR
         (j.project_id=g.project_id AND j.job_type IN ('CODE','REVIEW')
           AND (j.checkpoint_revision_id=g.revision_id OR j.status IN ('queued','running')))
         OR (j.assigned_agent_id=g.agent_id AND j.job_type='HELPER'
           AND (j.status='running' OR (j.status='queued' AND j.execution_id IS NOT NULL))
           AND public.restart_helper_conflicts(j.executor,j.working_directory,g.repository_path,
             g.workspace_directory || '/roadmapper-' || g.revision_id)))`,
    [run.operation_id, run.id, run.project_id, run.scope.targets[run.position]?.revision, run.scope.workspace]);
  return assignment;
}

async function initialGitRetryCandidate(client: Client, operation: string, write: boolean) {
  if (!await hasProvisionalDevelopment(client)) return;
  const run = await forOperation(client, operation, write);
  if (!run || run.state !== 'stopped' || run.batch_state !== 'building' || !run.scope.milestone_mode ||
      run.position !== run.completed || !run.detail) return;
  const previous = await initialGitAssignment(client, run);
  if (!previous || previous.detail !== run.detail || previous.attempt >= 2147483647 ||
      !(previous.status === 'unclear' || (previous.status === 'failed' && retryableInitialGitFailure(previous.detail)))) return;
  // A legacy first delivery may have supplied the only observed base in its unclear receipt.
  const main = run.main_base ?? (run.position === 0 ? previous.base_commit : null);
  const base = run.position === 0 ? main : run.last_commit;
  if (!main || !base || (previous.base_commit && previous.base_commit !== base)) return;
  const problem = await workflowProblem(client, await owner(client, run.project_id), write) || await scopeProblem(client, run);
  if (problem) return;
  try {
    const order = await privateGitOrder(client, operation);
    if (!order || (run.position > 0 && (!('prefix' in order) || order.prefix.at(-1)?.commit !== base))) return;
  } catch (error) {
    if (!(error instanceof ProjectError)) throw error;
    return;
  }
  return { run, previous, main, base };
}

export async function initialGitRetry(client: Client, operation: string) {
  const candidate = await initialGitRetryCandidate(client, operation, false);
  if (candidate) return { run: candidate.run.id, generation: candidate.run.generation };
}

export async function resumeInitialGitPrepare(client: Client, project: string, operation: string, attempt: number,
  binding: { run: string; generation: number }, session?: string) {
  const approval = await client.query('SELECT id FROM public.operator_sessions WHERE id=$1 FOR SHARE', [session]);
  if (!approval.rowCount) throw new ProjectError(401, 'Operator session is no longer active.');
  const candidate = await initialGitRetryCandidate(client, operation, true);
  if (!candidate || candidate.run.project_id !== project || candidate.run.id !== binding.run ||
      candidate.run.generation !== binding.generation || candidate.previous.attempt !== attempt)
    throw new ProjectError(409, initialRetryUnavailable);
  const { run, previous, main, base } = candidate;
  const queued = await client.query(`UPDATE public.git_operations SET status='queued',attempt=attempt+1,
      dispatched_at=NULL,finished_at=NULL,base_commit=NULL,detail=NULL
    WHERE id=$1 AND attempt=$2 AND status=$3 AND replaces_operation_id IS NULL`, [operation, attempt, previous.status]);
  if (!queued.rowCount) throw new ProjectError(409, initialRetryUnavailable);
  const moved = await client.query(`UPDATE public.development_runs SET state='running',detail=NULL,main_base=$3
    WHERE id=$1 AND generation=$2 AND state='stopped' AND batch_state='building'`, [run.id, run.generation, main]);
  if (!moved.rowCount) throw new ProjectError(409, initialRetryUnavailable);
  await appendBatchEvent(client, run.id, { action: 'retry_git_prepare', session, generation: run.generation,
    from: run.position, fingerprint: run.fingerprint, main_base: main, revisions: [run.scope.targets[run.position].revision],
    prepare_retry: { operation, attempt: attempt + 1, base, previous } });
}

async function initialGitRetryProblem(client: Client, run: Run & { position: number }, operation: string) {
  const { rows: [git] } = await client.query(
    `SELECT attempt FROM public.git_operations WHERE id=$1 AND replaces_operation_id IS NULL
       AND attempt>1 AND status IN ('queued','dispatched')`, [operation]);
  if (!git) return;
  const event = run.batch_audit?.findLast(event => event.prepare_retry?.operation === operation);
  if (run.batch_state !== 'building' || !event?.prepare_retry || event.prepare_retry.attempt !== git.attempt ||
      event.from !== run.position || event.fingerprint !== run.fingerprint || event.main_base !== run.main_base ||
      event.prepare_retry.base !== (run.last_commit ?? run.main_base) || !await initialGitAssignment(client, run)) {
    return 'The authorized Git preparation retry no longer matches the private run or has conflicting work.';
  }
  try {
    if (await privateGitOrder(client, operation)) return;
    return 'Private Git basis is unavailable.';
  } catch (error) {
    if (!(error instanceof ProjectError)) throw error;
    return error.message;
  }
}

export async function checkRunOperation(client: Client, operation: string) {
  const run = await forOperation(client, operation);
  if (!run) return;
  const sealingFixes = run.batch_state === 'review' && fixesApproval(run)?.released === operation;
  if (run.position !== run.completed || !(sealingFixes ? run.state === 'paused' : ['running','pausing'].includes(run.state))) {
    return { run, problem: run.detail ?? 'The development run is no longer active.' };
  }
  const project = await owner(client, run.project_id);
  const problem = await workflowProblem(client, project, true) || await scopeProblem(client, run) ||
    await initialGitRetryProblem(client, run, operation);
  if (problem) await setState(client, run, 'stopped', problem);
  return { run, problem };
}

// Git dispatch holds the project lock. Waiting keeps the original approval and generation.
export async function recordRunGitCapabilityWait(client: Client, run: Run, waiting: boolean, retry = false) {
  if ((run.state !== 'running' && run.state !== 'pausing') || waiting === waitingForGit(run)) return;
  const detail = waiting ? (retry ? retryGitCapabilityWait : run.batch_state ? batchCapabilityWait : gitCapabilityWait) : run.state === 'pausing' ? pendingPause : null;
  await client.query('UPDATE public.development_runs SET detail=$2 WHERE id=$1', [run.id, detail]);
}

export async function recordRunFailure(client: Client, operation: string, detail?: string) {
  const run = await forOperation(client, operation);
  if (!run || run.position !== run.completed || !openStates.includes(run.state)) return;
  const problem = detail || await operationFailure(client, run);
  if (problem) await setState(client, run, 'stopped', problem);
}

export async function recordRunApply(client: Client, operation: string, attempt: number) {
  await client.query('UPDATE public.development_run_operations SET apply_attempt=$2 WHERE operation_id=$1', [operation, attempt]);
}

export async function finishRunCheckpoint(client: Client, acceptance: string) {
  if (!await hasDevelopmentRuns(client)) return;
  const { rows: [proof] } = await client.query(
    `SELECT git_operation_id, target_commit, attempt, criterion_state FROM public.checkpoint_acceptances
     WHERE id=$1 AND state='completed'`, [acceptance]);
  if (!proof) return;
  const run = await forOperation(client, proof.git_operation_id);
  if (!run) return;
  if (run.position !== run.completed || proof.attempt !== run.apply_attempt) {
    const detail = 'The checkpoint has no automatic acceptance receipt for this run.';
    if (openStates.includes(run.state)) await setState(client, run, 'stopped', detail);
    return { detail };
  }
  const technical = proof.target_commit && proof.criterion_state?.automatic === true &&
    proof.criterion_state?.review && proof.criterion_state.verified === proof.attempt - 1 &&
    Object.keys(proof.criterion_state.verdicts ?? {}).length && Object.values(proof.criterion_state.verdicts).every(v => v === 'PASS');
  if (!technical) {
    const detail = 'The checkpoint has no fully verified technical acceptance receipt.';
    if (openStates.includes(run.state)) await setState(client, run, 'stopped', detail);
    return { detail };
  }
  return advanceRun(client, run, proof.target_commit);
}

async function advanceRun(client: Client, run: Run, commit: string) {
  const problem = openStates.includes(run.state) ?
    await workflowProblem(client, await owner(client, run.project_id), true) || await scopeProblem(client, run, true) : run.detail;
  run.completed++;
  run.operation_id = null;
  run.last_commit = commit;
  await client.query('UPDATE public.development_runs SET completed=$2,last_commit=$3 WHERE id=$1',
    [run.id, run.completed, run.last_commit]);
  if (problem) return { detail: await setState(client, run, 'stopped', problem) };
  if (run.completed === run.scope.targets.length) {
    if (run.batch_state) {
      await client.query("UPDATE public.development_runs SET batch_state='review' WHERE id=$1", [run.id]);
      if (run.scope.milestone_review_order) {
        if (run.state === 'pausing')
          return { detail: await setState(client, run, 'paused', milestoneReviewPause) };
        try {
          const job = await queueMilestoneReview(client, run);
          return { detail: await setState(client, run, 'paused', 'Milestone REVIEW queued · ' + job) };
        } catch (error) {
          if (!(error instanceof ProjectError)) throw error;
          await appendBatchEvent(client, run.id, { action: 'Milestone REVIEW stopped', reason: error.message });
          return { detail: await setState(client, run, 'stopped', error.message) };
        }
      }
      const pending = run.scope.milestone_mode && (await batchEntries(client, run.id))
        .some(entry => entry.review_gate?.status !== 'verified');
      return { detail: await setState(client, run, 'paused', pending ?
        'Approved end reached. Skipped REVIEWs or open findings still prevent integration.' : reviewReady) };
    }
    return { detail: await setState(client, run, 'completed', 'Approved end checkpoint reached.') };
  }
  if (run.state === 'pausing') return { detail: await setState(client, run, 'paused', operatorPause) };
  await client.query('SAVEPOINT run_successor');
  try {
    const operation = await launch(client, run);
    const next = run.scope.targets[run.completed];
    await client.query('RELEASE SAVEPOINT run_successor');
    return { operation, checkpoint: next.checkpoint, detail: `Released ${next.label} inside the approved development run.` };
  } catch (error) {
    await client.query('ROLLBACK TO SAVEPOINT run_successor');
    await client.query('RELEASE SAVEPOINT run_successor');
    const detail = error instanceof ProjectError ? error.message : 'AutoRelease could not queue the approved successor.';
    return { detail: await setState(client, run, 'stopped', detail) };
  }
}

export async function checkRunJob(client: Client, project: string, operation: string, job: string) {
  const run = await forOperation(client, operation);
  if (!run) return null;
  // A run-bound package correction (M10.50) starts only inside its own active run.
  const { rows: [bound] } = await client.query<{ run: string }>(
    `SELECT definition_snapshot->'package_execution'->'correction'->'run'->>'run' AS run FROM public.jobs
     WHERE id::text=$2 AND project_id=$1 AND definition_snapshot->'package_execution'->'correction' ? 'run'`, [project, job]);
  if (bound && bound.run !== run.id) return 'The package correction belongs to another development run.';
  const automatic = bound ? { rowCount: 1 } : await client.query(
    `WITH automatic AS (${automaticJobIdsSql}) SELECT 1 FROM automatic WHERE job=$2`, [project, job]);
  if (!automatic.rowCount) return null;
  return (await checkRunOperation(client, operation))?.problem;
}

export async function requireNoDevelopmentRun(client: Client, project: string) {
  if (!await hasDevelopmentRuns(client)) return;
  await lockWeeklyReserve(client);
  const run = await latest(client, project);
  if (run?.batch_state && ['building','review','integration'].includes(run.batch_state))
    throw new ProjectError(409, 'Resolve the private batch in Development run first.');
  if (!run || !openStates.includes(run.state) || run.batch_state === 'integration') return;
  const problem = await workflowProblem(client, await owner(client, project), false) ||
    await operationFailure(client, run) || await scopeProblem(client, run);
  if (problem) await setState(client, run, 'stopped', problem);
  else throw new ProjectError(409, 'Stop the bounded development run before taking over this checkpoint.');
}

// Observe policy edits before the project lock is released, including an edit
// that another request might later reverse before the agent's next poll.
export async function reconcileDevelopmentRun(client: Client, project: string) {
  if (!await hasDevelopmentRuns(client)) return;
  await lockWeeklyReserve(client);
  const run = await latest(client, project);
  if (run?.batch_state === 'integration') {
    if (await scopeProblem(client, run)) throw new ProjectError(409, 'Finish the pending private integration before changing its approved scope.');
    return;
  }
  if (run?.batch_state === 'review' && (run.state === 'paused' || interruptedReview(run))) {
    // Keep checking policy while disabled. Restoring an edited policy cannot
    // turn its permanent stop back into a workflow interruption.
    const problem = await scopeProblem(client, run) || await workflowProblem(client, await owner(client, project), false);
    const detail = problem ?? (interruptedReview(run) ? workflowRestored : null);
    if (detail && detail !== run.detail) {
      const action = detail === workflowDisabled ? 'workflow disabled' :
        detail === workflowRestored ? 'workflow restored' : 'review stopped';
      await transitionReview(client, run, 'stopped', detail, { action, reason: detail });
      if (run.scope.milestone_review_order && problem && problem !== workflowDisabled)
        await cancelMilestoneReview(client, run.id);
    }
    return;
  }
  if (!run || !openStates.includes(run.state)) return;
  const problem = await workflowProblem(client, await owner(client, project), false) ||
    await operationFailure(client, run) || await scopeProblem(client, run);
  if (problem) await setState(client, run, 'stopped', problem);
}

export async function finishProvisionalCheckpoint(client: Client, operation: string, attempt: number, commit: string) {
  const run = await forOperation(client, operation);
  if (!run || !['building','review'].includes(run.batch_state ?? '') || run.position !== run.completed ||
      run.apply_attempt !== attempt || (run.batch_state === 'review' && fixesApproval(run)?.released !== operation))
    throw new ProjectError(409, 'No private checkpoint assignment matches this receipt.');
  const evidence = await client.query(`SELECT 1 FROM public.development_run_operations o
    JOIN public.checkpoint_acceptances a ON a.git_operation_id=o.operation_id
    JOIN public.git_operations g ON g.id=o.operation_id
    WHERE o.operation_id=$1 AND a.state='provisional' AND a.target_commit=$2 AND
      o.provisional_receipt @> jsonb_build_object('acceptance',a.id,'attempt',a.attempt,
        'revision',g.revision_id,'head',a.candidate_head,'tree',a.candidate_tree,'target',a.target_tree)`, [operation, commit]);
  if (!evidence.rowCount) throw new ProjectError(409, 'The private Git receipt has no matching verified candidate.');
  if (run.batch_state === 'review') {
    await appendBatchEvent(client, run.id, { action: 'Fixes candidate sealed' });
    if (run.detail === repeatPause || run.state !== 'paused' ||
        await workflowProblem(client, await owner(client, run.project_id), true)) {
      await setState(client, run, 'paused', repeatReady);
      return { detail: repeatReady };
    }
    try {
      const job = await queueRepeat(client, run, 1);
      return { detail: 'Milestone re-review queued · ' + job };
    } catch (error) {
      if (!(error instanceof ProjectError)) throw error;
      await appendBatchEvent(client, run.id, { action: 'Milestone re-review stopped', reason: error.message });
      return { detail: await setState(client, run, 'stopped', error.message) };
    }
  }
  return advanceRun(client, run, commit);
}

// completed and last_commit describe the approved regular targets. A sealed
// Fixes operation extends that prefix without advancing either field.
function integrationChain(run: Run, entries: BatchEntry[]) {
  const fixes = fixesApproval(run);
  const tip = entries.at(-1);
  if (!tip?.receipt || !run.main_base || !run.completed || run.completed !== run.scope.targets.length ||
      entries.length !== run.completed + Number(!!fixes?.released) ||
      entries[run.completed - 1].commit !== run.last_commit) return;
  for (const [index, row] of entries.entries()) {
    if (row.invalidated_at || row.position !== index || !row.commit || row.receipt?.revision !== row.revision ||
        row.base !== (index ? entries[index - 1].commit : run.main_base) ||
        (index < run.completed && row.revision !== run.scope.targets[index].revision) ||
        (row !== tip && (row.acceptance_state !== 'provisional' || row.attempt !== row.receipt.attempt))) return;
  }
  if (fixes?.released) {
    if (!run.scope.milestone_review_order || tip.operation !== fixes.released || tip.revision !== fixes.revision) return;
    if (run.batch_state === 'integration') {
      const approval = run.batch_audit?.findLast(event => event.action === 'integrate');
      if (approval?.review_candidate !== tip.commit + ':' + tip.receipt.target) return;
    }
  }
  return { tip, regular: entries.slice(0, run.completed), hasFixes: !!fixes?.released };
}

function recoveryPosition(run: Run, entries: BatchEntry[], event = run.batch_audit?.at(-1)) {
  const proof = event?.uncommitted;
  if (run.batch_state !== 'integration' || event?.action !== 'integration blocked' || !proof) return;
  const last = integrationChain(run, entries)?.tip;
  if (last?.acceptance_state !== 'integration_blocked' || proof.operation !== last.operation ||
      proof.attempt !== last.attempt || !(proof.attempt > last.receipt!.attempt) ||
      proof.target !== last.commit || proof.main_base !== run.main_base) return;
  return entries.find(row => row.revision === proof.revision)?.position;
}

async function checkChain(client: Client, run: Run, entries: BatchEntry[], count: number, complete = false,
  aggregate?: AggregateCoverage) {
  const prefix = entries.filter(row => row.position < count);
  if (prefix.length !== count || (count === run.completed && (prefix.at(-1)?.commit ?? null) !== run.last_commit) ||
      (count > 0 && count < run.completed && prefix.at(-1)?.commit !== entries[count]?.base) ||
      (complete && (entries.length !== count || count !== run.scope.targets.length ||
        pendingBatchItems(entries, run.batch_audit!).some(item => !item.approved))))
    throw new ProjectError(409, 'The batch requires complete bound technical and personal evidence.');
  return requireBatchEvidence(client, run.id, prefix, run.scope, run.main_base, complete, undefined, false, aggregate);
}

async function checkReviewChain(client: Client, run: Run, entries: BatchEntry[]) {
  if (run.completed !== run.scope.targets.length || entries.length !== run.completed)
    throw new ProjectError(409, 'Wait for the approved private run to reach its end.');
  return checkChain(client, run, entries, run.completed);
}

// An ordinary lease renewal is not evidence that recovery_only was dispatched.
// Record the first recovery delivery in the same transaction as the assignment.
export async function recordBatchGitRecovery(client: Client, run: Run & { position: number }, revision: string) {
  if (run.batch_state !== 'building' || run.state !== 'stopped' || run.detail !== changed ||
      run.position !== run.completed || !run.operation_id || run.scope.targets[run.position]?.revision !== revision ||
      run.batch_audit?.at(-1)?.recovery_order === run.operation_id) return;
  await appendBatchEvent(client, run.id, { action: 'Git recovery dispatched', recovery_order: run.operation_id,
    generation: run.generation, from: run.position, revisions: [revision] });
}

// A definition stop can leave the current slot reserved after Git restored Concept.
// Keep it reserved through preview. Only the approved plan may retire this exact order.
async function cancelledBatchOrder(client: Client, run: Run, target: Target) {
  if (target.revision !== run.scope.targets[run.completed]?.revision) throw new ProjectError(409, changed);
  const { rows: [proof] } = await client.query<NonNullable<BatchEvent['cancelled']>>(
    `SELECT g.id AS operation, g.revision_id AS revision, g.finished_at::text AS finished_at,
       g.dispatched_at IS NOT NULL AS recovered
     FROM public.development_run_operations o JOIN public.git_operations g ON g.id=o.operation_id
     JOIN public.workspaces w ON w.id=g.workspace_id AND w.project_id=g.project_id AND w.primary_workspace
       AND (w.agent_id,w.working_directory,w.repository_path,w.main_branch)=
           (g.agent_id,g.workspace_directory,g.repository_path,g.main_branch)
     WHERE o.run_id=$1 AND o.position=$2 AND o.operation_id=$3 AND o.invalidated_at IS NULL
       AND g.project_id=$4 AND g.workspace_id=$5 AND g.revision_id=$6
       AND g.status='failed' AND g.finished_at>=g.requested_at AND g.base_commit IS NULL
       AND g.attempt=1 AND g.replaces_operation_id IS NULL AND g.auto_code->>'state'='armed' AND NOT (g.auto_code ? 'job_id')
       AND o.apply_attempt IS NULL AND o.provisional_receipt IS NULL
       AND NOT EXISTS (SELECT 1 FROM public.jobs WHERE git_operation_id=g.id)
       AND NOT EXISTS (SELECT 1 FROM public.checkpoint_acceptances WHERE git_operation_id=g.id)
       AND NOT EXISTS (SELECT 1 FROM public.git_operations other WHERE other.revision_id=g.revision_id
         AND other.id<>g.id AND (other.status<>'failed' OR other.requested_at>=g.requested_at))
       AND ((g.dispatched_at IS NULL AND o.delivered_at IS NULL AND g.detail=$7)
         OR (g.dispatched_at >= g.requested_at AND o.delivered_at >= g.dispatched_at AND g.finished_at >= o.delivered_at
           AND g.detail='The development run stopped before Git worktree preparation.'))
     FOR UPDATE OF o,g`,
    [run.id, run.completed, run.operation_id, run.project_id, run.scope.workspace, target.revision, changed]);
  const delivery = run.batch_audit?.at(-1);
  if (!proof || proof.recovered !== (delivery?.recovery_order === proof.operation) ||
      (proof.recovered && (delivery?.action !== 'Git recovery dispatched' ||
      delivery.generation !== run.generation - 1 || delivery.from !== run.completed ||
      delivery.revisions?.[0] !== proof.revision))) throw new ProjectError(409, changed);
  return proof;
}

async function changeBatch(client: Client, run: Run, project: Owner, action: string,
  fields: Record<string, unknown>, session: string, deferrals?: Deferral[]) {
  if (!['building','review','integration'].includes(run.batch_state!)) {
    throw new ProjectError(409, 'This private batch is closed.');
  }
  const entries = await batchEntries(client, run.id);
  const items = pendingBatchItems(entries, run.batch_audit!);
  const selected: BatchItem[] = [];
  if (action === 'approve' || action === 'reject') {
    if (!Array.isArray(fields.items) || !fields.items.length || fields.items.length > items.length)
      throw new ProjectError(400, 'Choose the personal decisions and their evidence.');
    for (const item of fields.items) {
      if (!item || Object.keys(item).length !== 3 ||
          !items.some(row => row.operation === item.operation && row.criterion === item.criterion && row.binding === item.binding) ||
          selected.some(row => row.binding === item.binding))
        throw new ProjectError(409, 'The selected personal evidence is no longer current.');
      selected.push(item);
    }
  }
  let recovery: number | undefined;
  if (run.batch_state === 'integration') {
    const last = entries.at(-1);
    if (last?.acceptance_state !== 'integration_blocked')
      throw new ProjectError(409, 'Wait for the integration receipt. A blocked integration can be retried.');
    if (action !== 'integrate') {
      recovery = recoveryPosition(run, entries);
      if (recovery === undefined || !['discard','reject','recover'].includes(action))
        throw new ProjectError(409, 'Integration may already have changed main. Retry the original Git verification.');
    }
  }
  if (run.scope.milestone_review_order && ['preview_rebuild','rebuild','reject','recover'].includes(action))
    throw new ProjectError(409, 'Approve a new run and Milestone REVIEW order version to change the frozen scope.');
  if (run.scope.milestone_review_order && action === 'discard') {
    const job = await milestoneReviewJob(client, run.id, true) ?? await milestoneReviewJob(client, run.id);
    if (job && ['queued','running'].includes(job.status))
      throw new ProjectError(409, 'Stop the Milestone REVIEW and wait for its process to finish before discarding.');
  }
  if (run.batch_state === 'integration' && action === 'integrate') {
    const last = entries.at(-1)!;
    await checkFinalChain(client, run, entries);
    const workspace = await developmentWorkspace(client, run.project_id, run.scope.workspace);
    const { rowCount } = await client.query(`UPDATE public.checkpoint_acceptances a
      SET state='integration_queued',attempt=a.attempt+1,detail=NULL FROM public.git_operations g
      WHERE g.id=a.git_operation_id AND g.id=$1 AND a.state='integration_blocked' AND
        (g.agent_id,g.repository_path,g.workspace_directory,g.main_branch)=($2,$3,$4,$5)`,
    [last.operation, workspace.agent_id, workspace.repository_path, workspace.working_directory, workspace.main_branch]);
    if (!rowCount) throw new ProjectError(409, 'Restore the assigned workspace before retrying integration.');
    await appendBatchEvent(client, run.id, { action: 'retry integration', session });
    return;
  }
  if (action === 'recover' && recovery === undefined) throw new ProjectError(409, 'No confirmed failed integration to rebuild.');
  const replan = action === 'preview_rebuild' || action === 'rebuild';
  if (action === 'discard' || action === 'reject' || action === 'recover' || replan) {
    if (action !== 'preview_rebuild' && fields.confirm_discard !== true)
      throw new ProjectError(400, 'Confirm invalidation of the selected private implementation.');
    await requireIdleDevelopment(client, run.project_id);
    const inFlight = entries.some(entry => ['inspect_queued','inspecting','apply_queued','applying'].includes(entry.acceptance_state ?? ''));
    if (inFlight) throw new ProjectError(409, 'Wait for the private Git operation to finish.');
    const { workspace, version, start, end } = run.scope;
    const selection = { workspace, version, start, end };
    let first = action === 'discard' ? 0 : Math.min(recovery ?? Infinity, ...items.filter(item =>
      selected.some(row => row.binding === item.binding)).map(item => item.position));
    let approved = run.scope;
    let approval: Partial<BatchEvent> | undefined;
    if (replan) {
      const critical = run.scope.milestone_mode && entries[run.completed]?.review_gate?.status === 'critical';
      if (run.batch_state !== 'building' || run.state !== 'stopped' || run.detail !== changed && !critical || !deferrals)
        throw new ProjectError(409, 'Choose a stopped batch with changed definitions or a reproduced Critical finding.');
      const problem = await workflowProblem(client, project, false);
      if (problem) throw new ProjectError(409, problem);
      await requireNoRelease(client, run.project_id);
      const current = await makeScope(client, run.project_id, selection, false, deferrals, run.scope.milestone_mode);
      const targets = current.scope.targets;
      const changedFrom = targets.findIndex((target, i) => target.binding !== run.scope.targets[i]?.binding);
      const from = critical && (changedFrom < 0 || changedFrom > run.completed) ? run.completed : changedFrom;
      const cancelled = run.operation_id && current.statuses[run.completed] === 'concept'
        ? await cancelledBatchOrder(client, run, targets[run.completed]) : undefined;
      const unfinished = run.operation_id && !cancelled;
      if (from < 0 || current.scope.policy !== run.scope.policy || targets.length !== run.scope.targets.length ||
          entries.length !== run.completed + Number(!!run.operation_id) ||
          targets.some((target, i) => target.checkpoint !== run.scope.targets[i].checkpoint ||
            target.milestone !== run.scope.targets[i].milestone ||
            current.statuses[i] !== (i < run.completed ? 'provisional' : i === run.completed && unfinished ? 'in_progress' : 'concept')))
        throw new ProjectError(409, changed);
      // The changed definition may be beyond the next unstarted checkpoint.
      // Never count an intervening concept as a verified predecessor.
      if (unfinished && from > run.completed) throw new ProjectError(409, 'Resolve the current unfinished checkpoint first.');
      first = from;
      const verified = Math.min(first, run.completed);
      await checkChain(client, run, entries, verified);
      const prefix = new Set(targets.slice(0, verified).map(target => target.checkpoint));
      const retained = run.scope.deferrals!.filter(d => prefix.has(d.checkpoint));
      if (deferrals.some(d => prefix.has(d.checkpoint)) || retained.length + deferrals.length > 200)
        throw new ProjectError(409, 'Only select deferrals for the new suffix.');
      approved = { ...current.scope, deferrals: [...retained, ...deferrals] };
      const fingerprint = createHash('sha256').update(JSON.stringify([run.id, run.generation, run.fingerprint,
        run.main_base, current.fingerprint, entries.map(row => [row.operation, row.revision, row.base, row.commit, row.attempt, row.review_gate]),
        ...(cancelled ? [cancelled] : [])])).digest('hex');
      if (action === 'preview_rebuild') return { fingerprint, from, targets, version_name: approved.version_name,
        workspace_name: approved.workspace_name, candidates: current.candidates.slice(verified) };
      if (fields.fingerprint !== fingerprint) throw new ProjectError(409, 'Review and approve the changed batch snapshot again.');
      approval = { previous: run.fingerprint, fingerprint, generation: run.generation, main_base: run.main_base, cancelled,
        ...current.approval(approved.deferrals!, run.scope) };
    } else if (action !== 'discard') {
      if (await scopeProblem(client, run)) throw new ProjectError(409, changed);
      await checkChain(client, run, entries, first);
    }
    const affected = entries.filter(row => row.position >= first && row.operation !== approval?.cancelled?.operation);
    for (const row of affected.filter(row => row.position < run.scope.targets.length))
      await replaceBatchRevision(client, run.project_id, run.scope.targets[row.position]);
    const fixes = fixesApproval(run);
    if (action === 'discard' && fixes?.released)
      await replaceBatchRevision(client, run.project_id, { checkpoint: fixes.checkpoint,
        milestone: run.scope.milestone_review_order!.order.milestone, revision: fixes.revision });
    await client.query(`UPDATE public.development_run_operations SET invalidated_at=clock_timestamp()
      WHERE run_id=$1 AND (position >= $2 OR operation_id=$3) AND invalidated_at IS NULL`,
      [run.id, first, approval?.cancelled?.operation ?? null]);
    await client.query(`UPDATE public.checkpoint_acceptances a SET state='stale',detail='Private candidate invalidated.',
        attempt=a.attempt + CASE WHEN a.state='integration_blocked' THEN 1 ELSE 0 END
      FROM public.development_run_operations o WHERE o.operation_id=a.git_operation_id AND o.run_id=$1
        AND o.position >= $2 AND o.invalidated_at IS NOT NULL AND a.state IN ('ready','blocked','inspect_failed','integration_blocked')`, [run.id, first]);
    await appendBatchEvent(client, run.id, { action, session, items: selected, from: first,
      ...(run.scope.milestone_mode && run.detail && { reason: run.detail }),
      revisions: affected.map(row => row.revision), ...approval });
    if (action === 'discard') {
      await client.query(`UPDATE public.development_runs SET batch_state='discarded',state='stopped',completed=0,last_commit=NULL,
        detail='Private batch discarded by the operator.' WHERE id=$1`, [run.id]);
      return;
    }
    const plan = await makeScope(client, run.project_id, selection, false, approved.deferrals, run.scope.milestone_mode);
    if (approved.policy !== plan.scope.policy || plan.scope.targets.length !== approved.targets.length ||
        plan.scope.targets.some((target,index) => target.checkpoint !== approved.targets[index].checkpoint ||
          (index < first && target.binding !== approved.targets[index].binding))) throw new ProjectError(409, changed);
    const retained = Math.min(first, run.completed);
    await client.query(`UPDATE public.development_runs SET batch_state='building',state='paused',completed=$2,
      last_commit=$3,scope=$4,fingerprint=$5,detail='Private suffix invalidated. Resume to rebuild and review new revisions.'
      WHERE id=$1`, [run.id, retained, entries.find(row => row.position === retained - 1)?.commit ?? null, plan.scope, plan.fingerprint]);
    await appendBatchEvent(client, run.id, { action: 'rebuild plan', session, fingerprint: plan.fingerprint, from: first });
    return;
  }
  if (run.batch_state !== 'review' || run.state !== 'paused' || run.completed !== run.scope.targets.length)
    throw new ProjectError(409, 'Wait for the approved private run to reach its end.');
  const problem = await workflowProblem(client, project, true) || await scopeProblem(client, run);
  if (problem) throw new ProjectError(409, problem);
  if (action === 'confirm_finding') {
    const { job, result, pending } = await verifiedRepeat(client, run);
    const decision = personalEvidence.safeParse(fields.decision).data;
    if (!decision) throw new ProjectError(400, 'Record the reason and evidence for one personal finding decision.');
    if (!pending.some(item => item.finding === decision.finding && item.binding === decision.binding))
      throw new ProjectError(409, 'This finding is no longer pending on this candidate.');
    await appendBatchEvent(client, run.id, { action: 'Personally confirm finding resolution', session,
      review_job: job.id, review_candidate: result.candidate, review_snapshot: result.snapshot_hash,
      review_result: result.result_sha256, personal_finding: decision });
    return;
  }
  if (action === 'defer_repeat') {
    const { job, residuals } = await verifiedRepeat(client, run);
    const submitted = fields.findings;
    if (!Array.isArray(submitted) || !residuals.length || residuals.some(item => !item.eligible) ||
        submitted.length !== residuals.length)
      throw new ProjectError(409, 'Only eligible residual findings may be deferred.');
    const reasons = new Map<string, string>();
    for (const item of submitted) {
      if (!item || Object.keys(item).length !== 2 || typeof item.finding !== 'string' ||
          !residuals.some(row => row.id === item.finding) || reasons.has(item.finding) ||
          typeof item.reason !== 'string' || !item.reason.trim() || item.reason.length > 2000 ||
          !item.reason.isWellFormed() || item.reason.includes('\0'))
        throw new ProjectError(400, 'Give a reason for each eligible finding.');
      reasons.set(item.finding, item.reason.trim());
    }
    const previous = run.batch_audit?.findLast(event => event.review_job === job.id && event.repeat_deferrals);
    if (previous) throw new ProjectError(409, 'The decision for these findings is already recorded.');
    await appendBatchEvent(client, run.id, { action: 'Defer Milestone re-review findings', session, review_job: job.id,
      repeat_deferrals: [...reasons].map(([finding, reason]) => ({ finding, reason })) });
    return;
  }
  if (action === 'approve') {
    await checkReviewChain(client, run, entries.slice(0, run.completed));
    if (items.some(item => item.approved && selected.some(row => row.binding === item.binding))) {
      throw new ProjectError(409, 'A selected criterion is already confirmed.');
    }
    for (const entry of entries) {
      const criteria = selected.filter(item => item.operation === entry.operation).map(item => item.criterion);
      if (criteria.length && entry.receipt) await confirmPrivateCriteria(client, entry.operation, entry.receipt, criteria, session);
    }
    await appendBatchEvent(client, run.id, { action, session, items: selected });
    return;
  }
  await requireNoRelease(client, run.project_id);
  await requireNoAcceptance(client, run.project_id);
  await requireIdleDevelopment(client, run.project_id);
  const repeated = await checkFinalChain(client, run, entries);
  if (run.scope.milestone_review_order && !fixesApproval(run)?.released) {
    const job = await milestoneReviewJob(client, run.id);
    const binding = job && await currentMilestoneReviewOrder(client, job.id);
    if (!binding || job.status !== 'completed' || !job.launch_id || !job.session_id ||
        job.review_binding?.reported_candidate !== binding.definition.expected_candidate || job.milestone_result?.status !== 'verified' ||
        !isDeepStrictEqual(job.milestone_result, await verifyMilestoneReviewResult(client, job.id,
          binding.frozen, binding.definition.expected_candidate, job.result,
          job.review_binding?.strict_test, await milestoneStrictIdentity(client, job.id))))
      throw new ProjectError(409, 'Integration requires a verified Milestone REVIEW on the approved private candidate.');
  }
  const queued = await client.query(`UPDATE public.checkpoint_acceptances SET state='integration_queued',attempt=attempt+1
    WHERE git_operation_id=$1 AND state='provisional'`, [entries.at(-1)!.operation]);
  if (!queued.rowCount) throw new ProjectError(409, 'The final private Git receipt changed.');
  await client.query(`UPDATE public.development_runs SET batch_state='integration',
    detail='Approved integration is waiting for its Git receipt.' WHERE id=$1`, [run.id]);
  await appendBatchEvent(client, run.id, { action, session,
    items: items.map(({operation, criterion, binding}) => ({operation, criterion, binding})),
    ...(repeated && { review_job: repeated.job, review_candidate: repeated.candidate, review_snapshot: repeated.hash,
      review_result: repeated.result }),
  });
}

export async function finishBatchIntegration(client: Client, operation: string, success: boolean, detail: string | null,
  uncommitted?: BatchEvent['uncommitted']) {
  const run = await forOperation(client, operation);
  const size = run && run.completed + Number(!!fixesApproval(run)?.released);
  if (!run || run.batch_state !== 'integration' || run.position + 1 !== size)
    throw new ProjectError(409, 'No private integration matches this receipt.');
  if (success) {
    await checkFinalChain(client, run, await batchEntries(client, run.id));
    const updated = await client.query<{ id: string }>(`UPDATE public.checkpoint_versions cv
      SET status='accepted',updated_at=clock_timestamp()
      FROM public.development_run_operations o JOIN public.git_operations g ON g.id=o.operation_id
      JOIN public.checkpoint_revisions r ON r.id=g.revision_id WHERE o.run_id=$1 AND o.invalidated_at IS NULL
      AND cv.id=r.checkpoint_version_id AND cv.status='provisional' AND NOT EXISTS
        (SELECT 1 FROM public.checkpoint_revisions later WHERE later.checkpoint_version_id=cv.id AND later.revision_number>r.revision_number)
      RETURNING cv.id`, [run.id]);
    if (updated.rowCount !== size) throw new ProjectError(409, 'The integrated revisions are no longer current.');
    // Later ordinary Git assignments select the most recent accepted target.
    // Order the atomic batch receipt by the Git chain, independent of row update order.
    await client.query(`WITH receipt AS (SELECT clock_timestamp() AS at)
      UPDATE public.checkpoint_acceptances a SET state='completed',
        completed_at=receipt.at + (o.position - $2::integer + 1) * interval '1 microsecond'
      FROM public.development_run_operations o CROSS JOIN receipt
      WHERE o.run_id=$1 AND o.invalidated_at IS NULL AND a.git_operation_id=o.operation_id`,
    [run.id, updated.rowCount]);
    await client.query(`UPDATE public.development_runs SET state='completed',batch_state='integrated',
      detail='Private batch integrated after personal acceptance.' WHERE id=$1`, [run.id]);
    await appendBatchEvent(client, run.id, { action: 'integrated' });
    return updated.rows;
  }
  const event: BatchEvent = { action: 'integration blocked', reason: detail ?? undefined, uncommitted };
  if (uncommitted && recoveryPosition(run, await batchEntries(client, run.id), event) === undefined)
    throw new ProjectError(409, 'The non-commit receipt does not match the approved private chain.');
  await client.query("UPDATE public.development_runs SET detail=$2 WHERE id=$1", [run.id, detail]);
  await appendBatchEvent(client, run.id, event);
}

async function milestoneReviewInputs(client: Client, run: Run, lock = true) {
  const frozen = run.scope.milestone_review_order!;
  if (await jsonDigest(client, frozen.order) !== frozen.hash)
    throw new ProjectError(409, 'The frozen Milestone REVIEW snapshot hash is invalid.');
  // The Fixes suffix belongs to the candidate binding. The frozen order covers the regular prefix.
  const entries = (await batchEntries(client, run.id)).slice(0, run.completed);
  const checkpointFindings = await checkReviewChain(client, run, entries);
  const last = entries.at(-1)!;
  const proof = await codeWorktree(client, run.project_id, last.revision, run.scope.workspace, lock, true);
  if (!proof || proof.id !== last.operation)
    throw new ProjectError(409, 'The Milestone REVIEW workspace or Git operation changed.');
  const candidate = milestoneReviewCandidate(run.id, run.main_base!, proof.main_branch, entries);
  return { frozen, proof, candidate, checkpointFindings };
}

async function queueMilestoneReview(client: Client, run: Run) {
  return enqueueBoundMilestoneReview(client, run, await milestoneReviewInputs(client, run));
}

async function enqueueBoundMilestoneReview(client: Client, run: Run,
  { frozen, proof, candidate, repeat }: Awaited<ReturnType<typeof milestoneReviewInputs>> & { repeat?: MilestoneRepeat }) {
  const job = await enqueueMilestoneReview(client, run.project_id, run.scope.workspace, proof, frozen, candidate, repeat);
  await appendBatchEvent(client, run.id, { action: repeat ? 'Milestone re-review queued' : 'Milestone REVIEW queued', review_snapshot: frozen.hash, review_job: job });
  return job;
}

// Reservation, launch and receipt adoption hold the same project lock as the private run.
export async function currentMilestoneReviewOrder(client: Client, id: string) {
  const { rows: [job] } = await client.query(
    `SELECT j.*, r.id AS run_id,
       NOT EXISTS (SELECT 1 FROM public.jobs prior WHERE prior.id<>j.id AND prior.project_id=j.project_id
         AND prior.session_id=j.session_id) AS fresh_session
     FROM public.jobs j JOIN public.development_runs r
       ON r.id::text=j.definition_snapshot->'milestone_review_order'->>'run' AND r.project_id=j.project_id
       WHERE j.id=$1 AND j.job_type='REVIEW' AND j.executor<>'shell' AND j.resume_session_id IS NULL
         AND j.cancel_requested_at IS NULL AND NOT coalesce(j.imported_history,false)`, [id]);
  if (!job) return;
  await lockWeeklyReserve(client);
  const run = await latest(client, job.project_id, job.run_id);
  if (!run?.scope.milestone_review_order || !['review','integration'].includes(run.batch_state ?? '') || run.state !== 'paused') return;
  if (await workflowProblem(client, await owner(client, job.project_id), false) || await scopeProblem(client, run)) return;
  try {
    const repeatAttempt = job.definition_snapshot.milestone_repeat?.attempt;
    const { frozen, proof, candidate, repeat, checkpointFindings } = repeatAttempt
      ? await repeatInputs(client, run, repeatAttempt)
      : { ...await milestoneReviewInputs(client, run), repeat: undefined };
    const definition = milestoneReviewJobDefinition(frozen, candidate, proof.revision_id,
      await runReviewFindings(client, run.id, true), repeat);
    // M160.60 F1: initial and repeat REVIEW deliver the same frozen assignment.
    // Jobs queued before the frozen text existed keep their original binding.
    const legacyOrder = job.assignment_text === null && !('assignment_sha256' in job.definition_snapshot);
    const { assignment_sha256: _digest, ...legacyDefinition } = definition;
    if (!legacyOrder && job.assignment_text !== milestoneReviewAssignment(frozen)) return;
    if (job.git_operation_id !== proof.id || job.workspace_id !== run.scope.workspace ||
        job.assigned_agent_id !== proof.agent_id || job.working_directory !== proof.repository_path ||
        job.checkpoint_revision_id !== proof.revision_id || !matchesMilestoneReviewProfile(job, frozen) ||
        job.prompt !== frozen.order.instructions || !isDeepStrictEqual(job.definition_snapshot, legacyOrder ? legacyDefinition : definition) ||
        (job.status === 'completed' && (!job.session_id || !job.fresh_session || !job.execution_id || !job.launch_id ||
          job.start_resolution?.model?.source !== 'override' || job.start_resolution.model.value !== job.model ||
          job.start_resolution?.reasoning_effort?.source !== 'override' ||
          job.start_resolution.reasoning_effort.value !== job.reasoning_effort ||
          job.turn_evidence?.differs_from_resolved?.length))) return;
    return { run, frozen, proof, candidate, definition, repeat, checkpointFindings };
  } catch (error) {
    if (!(error instanceof ProjectError)) throw error;
  }
}

export async function finishMilestoneReview(client: Client, job: string, input: {
  success: boolean; stopped: boolean; observation: string | null; result: string | null; profileConfirmed: boolean;
  failure: string | null;
}) {
  const { rows: [row] } = await client.query(
    `SELECT j.project_id, j.launch_id, j.session_id, j.review_binding->'strict_test' AS strict_test,
       j.review_binding->'measurement_commands' AS measurement_commands, j.definition_snapshot ? 'milestone_repeat' AS repeat, j.definition_snapshot->'milestone_review_order'->>'run' AS run,
       NOT EXISTS (SELECT 1 FROM public.jobs prior WHERE prior.id<>j.id AND prior.project_id=j.project_id
         AND prior.session_id=j.session_id) AS fresh
     FROM public.jobs j WHERE j.id=$1`, [job]);
  const binding = input.success && !input.stopped ? await currentMilestoneReviewOrder(client, job) : undefined;
  const candidate = binding?.definition.expected_candidate;
  const result = input.success && !input.stopped && row.launch_id && row.session_id && row.fresh &&
    binding && input.observation === candidate && input.profileConfirmed && input.result
    ? await verifyMilestoneReviewResult(client, job, binding.frozen, candidate!, input.result, row.strict_test,
      await milestoneStrictIdentity(client, job), binding.repeat, row.measurement_commands) : undefined;
  const outcome = result ?? { status: input.stopped ? 'stopped' : 'unverified',
    reason: input.stopped ? 'Milestone REVIEW stopped.' : input.failure ??
      (row.repeat && input.success && !input.profileConfirmed
        ? 'Milestone re-review did not confirm the frozen model and reasoning effort.'
        : (binding && input.result ? parseReviewJson(input.result).error : undefined) ??
          'Milestone REVIEW snapshot, candidate, fresh session, profile or mandatory evidence could not be verified.') };
  await client.query(`UPDATE public.jobs SET review_binding=coalesce(review_binding,'{}'::jsonb) ||
    jsonb_build_object('milestone_result',$2::jsonb,'reported_candidate',$3::text) WHERE id=$1`, [job, outcome, input.observation]);
  const run = await latest(client, row.project_id, row.run);
  if (run?.batch_state === 'review') {
    if (result && binding && !row.repeat) {
      // The sealed prefix can predate schema 058. Replay only the checkpoint
      // reports revalidated for this order, even when the aggregate found nothing.
      for (const source of binding.checkpointFindings ?? [])
        await collectMilestoneFixes(client, run.id, source.milestone, source.job, source.evidence);
      await collectMilestoneFixes(client, run.id, binding.frozen.order.milestone, job, {
        source: 'milestone', reference: { snapshot_hash: result.snapshot_hash, order: binding.frozen.order.version },
        identity: {}, candidate: result.candidate,
        findings: (JSON.parse(input.result!).findings as Omit<typeof result.findings[number], 'id'>[]).map(original => ({ original, evidence: {
          reproduction: original.reproduction, checks: result.checks.filter(item => original.checks.includes(item.id)),
          criteria: result.criteria.filter(item => original.criteria.includes(item.id)),
        } })),
      });
    }
    await appendBatchEvent(client, run.id, { action: (row.repeat ? 'Milestone re-review ' : 'Milestone REVIEW ') + outcome.status, reason: outcome.reason, review_job: job });
    if (run.state === 'paused') await setState(client, run, ['verified','failed','manual_required'].includes(outcome.status) ? 'paused' : 'stopped', outcome.reason);
  }
}

async function milestoneStrictIdentity(client: Client, job: string) {
  return (await client.query(`SELECT ${strictIdentitySql()} FROM public.jobs j WHERE j.id=$1`, [job])).rows[0].strict_identity;
}

async function cancelMilestoneReview(client: Client, run: string) {
  await client.query(`UPDATE public.jobs SET cancel_requested_at=clock_timestamp(),
    status=CASE WHEN status='queued' AND execution_id IS NULL THEN 'cancelled' ELSE status END,
    finished_at=CASE WHEN status='queued' AND execution_id IS NULL THEN clock_timestamp() ELSE finished_at END
    WHERE definition_snapshot ? 'milestone_review_order' AND definition_snapshot->'milestone_review_order'->>'run'=$1
      AND status IN ('queued','running') AND cancel_requested_at IS NULL`, [run]);
}

// Consolidation consumes the completed review and its sealed prefix. It does not
// add a target to the approved milestone order.
export async function fixesReviewInputs(client: Client, project: string, review: FixesReview, lock = true) {
  const run = await latest(client, project, review.run);
  if (!run?.scope.milestone_review_order || !['review','integration'].includes(run.batch_state ?? '') ||
      !['paused','stopped'].includes(run.state) || await scopeProblem(client, run))
    throw new ProjectError(409, 'The private Milestone REVIEW candidate is no longer current.');
  const { frozen, candidate } = await milestoneReviewInputs(client, run, lock);
  const job = await milestoneReviewJob(client, run.id);
  const result = job?.milestone_result as NonNullable<Awaited<ReturnType<typeof verifyMilestoneReviewResult>>> | undefined;
  const definition = job?.definition_snapshot;
  if (job?.id !== review.job || job.status !== 'completed' || job.cancel_requested_at || !job.launch_id || !job.session_id ||
      !matchesMilestoneReviewProfile(job, frozen) || job.prompt !== frozen.order.instructions ||
      !result || !['verified','failed'].includes(result.status) || result.findings.some(item => item.severity === 'critical') ||
      review.snapshot_hash !== frozen.hash || result.snapshot_hash !== frozen.hash ||
      result.candidate !== review.candidate || definition.expected_candidate !== review.candidate ||
      !isDeepStrictEqual(definition.milestone_review_candidate, candidate) ||
      !isDeepStrictEqual(definition.milestone_review_order, { run: run.id, ...frozen }) ||
      job.review_binding?.reported_candidate !== review.candidate ||
      !job.result || !isDeepStrictEqual(result, await verifyMilestoneReviewResult(client, job.id, frozen, review.candidate,
        job.result, job.review_binding?.strict_test, await milestoneStrictIdentity(client, job.id))))
    throw new ProjectError(409, 'The completed Milestone REVIEW evidence changed.');
  return { frozen, workspace: run.scope.workspace, candidate, result };
}

function fixesApproval(run: Run) {
  return run.batch_audit?.findLast(event => event.fixes)?.fixes;
}

async function fixesProof(client: Client, run: Run, sealed: boolean) {
  const approval = fixesApproval(run);
  if (!approval?.released) throw new ProjectError(409, 'No approved Fixes CODE release belongs to this run.');
  const proof = await codeWorktree(client, run.project_id, approval.revision, run.scope.workspace, true, sealed);
  const release = proof?.definition_snapshot.plan_release as PlanRelease | undefined;
  if (!proof || proof.id !== approval.released || !release?.fixes ||
      !isDeepStrictEqual(release.fixes, approval.binding) || proof.base_commit !== run.last_commit ||
      release.target_fingerprint !== approval.fingerprint)
    throw new ProjectError(409, 'The Fixes CODE release differs from the approved candidate or plan.');
  const packages = await finishedPackageProof(client, approval.revision, {
    operation: proof.id, plan_hash: release.plan_hash, fingerprint: approval.fingerprint, provisional: sealed,
  });
  if (!packages) throw new ProjectError(409, 'Verified Fixes CODE packages are required.');
  return { proof, packages, approval, release };
}

export async function prepareFixesRepeat(client: Client, project: string, review: FixesReview) {
  if (!await hasMilestoneRepeats(client)) return;
  const run = await latest(client, project, review.run);
  if (!run?.scope.milestone_review_order || run.batch_state !== 'review' ||
      !isDeepStrictEqual(fixesApproval(run)?.binding.review, review)) return;
  if (run.state !== 'paused' || await workflowProblem(client, await owner(client, project), true) || await scopeProblem(client, run)) return;
  const { proof } = await fixesProof(client, run, false);
  if ((await batchEntries(client, run.id)).length !== run.completed) return;
  await client.query('INSERT INTO public.development_run_operations (operation_id,run_id,position) VALUES ($1,$2,$3)',
    [proof.id, run.id, run.completed]);
  await checkReviewCandidate(client, project, proof.revision_id, 'before_review');
  await appendBatchEvent(client, run.id, { action: 'Fixes candidate inspection queued' });
}

export async function currentFixesSeal(client: Client, operation: string) {
  const run = await forOperation(client, operation);
  if (run?.batch_state !== 'review' || run.position !== run.completed || fixesApproval(run)?.released !== operation) return;
  if (run.state !== 'paused' || await workflowProblem(client, await owner(client, run.project_id), true) || await scopeProblem(client, run))
    throw new ProjectError(409, repeatPause);
  const { proof, packages, release } = await fixesProof(client, run, false);
  const snapshot = reviewSnapshot(proof.revision_id, String(proof.definition_snapshot.acceptance_criteria));
  return { proof, packages, hash: snapshot.hash, plan_hash: release.plan_hash };
}

async function requireFixesSeal(client: Client, run: Run, entry: BatchEntry,
  state: 'applying' | 'blocked' | 'provisional' = 'provisional') {
  const { proof, packages, approval, release } = await fixesProof(client, run, state === 'provisional');
  const receipt = entry.receipt;
  const { rows: [stored] } = await client.query(
    `SELECT id, state, candidate_head, candidate_tree, target_tree, target_commit, base_commit, attempt
     FROM public.checkpoint_acceptances WHERE git_operation_id=$1`, [entry.operation]);
  const integrating = ['integration_queued','integrating','integration_blocked'].includes(stored?.state);
  const snapshot = reviewSnapshot(proof.revision_id, String(proof.definition_snapshot.acceptance_criteria));
  if (!receipt || !stored || entry.operation !== proof.id || entry.revision !== proof.revision_id ||
      entry.position !== run.completed || entry.base !== run.last_commit || stored.base_commit !== proof.base_commit ||
      receipt.revision !== entry.revision || receipt.hash !== snapshot.hash || receipt.criteria.length || receipt.review ||
      stored.id !== receipt.acceptance || stored.candidate_head !== receipt.head || stored.candidate_tree !== receipt.tree ||
      stored.target_tree !== receipt.target || stored.target_commit !== entry.commit ||
      (integrating ? stored.attempt <= receipt.attempt : stored.attempt !== receipt.attempt) ||
      (!integrating && stored.state !== state) || (state === 'provisional' && !entry.commit) ||
      packages.candidate !== receipt.head + ':' + receipt.tree ||
      entry.review_gate?.candidate !== packages.candidate || entry.review_gate.plan_hash !== release.plan_hash ||
      !isDeepStrictEqual(entry.review_gate.packages, packages.jobs))
    throw new ProjectError(409, 'The private Fixes receipt differs from the verified CODE candidate.');
  return { proof, packages, approval };
}

async function repeatInputs(client: Client, run: Run, attempt: number) {
  const { frozen, candidate: original } = await milestoneReviewInputs(client, run);
  const entries = await batchEntries(client, run.id);
  if (entries.length !== run.completed + 1) throw new ProjectError(409, 'Seal the verified Fixes candidate first.');
  const { proof, packages, approval } = await requireFixesSeal(client, run, entries.at(-1)!);
  const basis = await activeFixesBasis(client, run.project_id, approval.checkpoint, approval.revision, approval.binding, true);
  if (!basis) throw new ProjectError(409, 'The original findings or review evidence changed.');
  const candidate = milestoneReviewCandidate(run.id, original.main_base, original.main_branch, entries);
  if (candidate.chain.at(-1)!.commit === original.chain.at(-1)!.commit)
    throw new ProjectError(409, 'The repeated review requires a new sealed candidate.');
  const checks = authorizedChecks(approval.consolidation);
  const repeat: MilestoneRepeat = { attempt, ...(checks.length && { authorized_checks: checks }), original_job: approval.binding.review.job,
    original_candidate: approval.binding.review.candidate, originals: basis.findings,
    package_checks: packages.evidence };
  return { frozen, proof, candidate, repeat, checkpointFindings: undefined };
}

async function queueRepeat(client: Client, run: Run, attempt: number) {
  const inputs = await repeatInputs(client, run, attempt);
  const issue = await assignedModelIssue(client, inputs.proof.agent_id, inputs.frozen.order.ai, true);
  if (issue) throw new ProjectError(409, issue);
  const job = await enqueueBoundMilestoneReview(client, run, inputs);
  await setState(client, run, 'paused', 'Milestone re-review queued · ' + job);
  return job;
}

export async function checkFixesGitEvidence(client: Client, operation: string, integrate: boolean, applying: boolean) {
  const run = await forOperation(client, operation);
  if (!run || fixesApproval(run)?.released !== operation) return false;
  const entries = await batchEntries(client, run.id);
  if (integrate) {
    await checkFinalChain(client, run, entries);
  } else {
    await checkReviewChain(client, run, entries.slice(0, run.completed));
    if (applying) await requireFixesSeal(client, run, entries.at(-1)!, 'applying');
  }
  return true;
}

// The Git integration order of an aggregate-covered run uses the same final chain proof.
export async function checkAggregateGitEvidence(client: Client, operation: string) {
  const run = await forOperation(client, operation);
  if (!run?.scope.milestone_review_order || fixesApproval(run)?.released) return false;
  const entries = await batchEntries(client, run.id);
  if (!entries.slice(0, run.completed).some(entry => coveredGate(run, entry))) return false;
  await checkFinalChain(client, run, entries);
  return true;
}

function mayResumeRepeat(run: Run, job: { status: string; milestone_result?: { status: string } }) {
  return run.state === 'stopped' && job.status === 'completed' &&
    (job.milestone_result?.status === 'manual_required' || (interruptedReview(run) || run.detail?.startsWith('Weekly quota ')) &&
      ['verified','failed'].includes(job.milestone_result?.status ?? ''));
}

function mayRetryRepeat(job: { definition_snapshot: { milestone_repeat: MilestoneRepeat };
  status: string; milestone_result?: { status: string } }) {
  return job.definition_snapshot.milestone_repeat.attempt === 1 &&
    (['failed','cancelled'].includes(job.status) || ['unverified','stopped'].includes(job.milestone_result?.status ?? ''));
}

function repeatDecisions(run: Run, job: string, result: MilestoneResult, repeat: MilestoneRepeat) {
  const originals = new Map(repeat.originals.map(item => [item.id, item]));
  const findings = new Map(result.findings.map(item => [item.id, item]));
  const advisory = (severity: string) => ['info','low'].includes(severity);
  const pending = [];
  const confirmed = [];
  const residuals = result.new_findings!.map(item => ({ id: item.id, eligible: advisory(item.severity) }));
  for (const item of result.comparison!) {
    const original = originals.get(item.original);
    if (!original) {
      residuals.push({ id: item.original, eligible: false });
      continue;
    }
    if (item.status === 'resolved' && item.proof) continue;
    if (item.status === 'manual_required' && original.severity !== 'critical' && original.candidate !== result.candidate) {
      const binding = createHash('sha256').update(JSON.stringify([run.id, run.scope.version, run.fingerprint,
        fixesApproval(run)?.fingerprint, job, result.candidate, result.snapshot_hash, result.result_sha256, result.measurement_hash, original.id])).digest('hex');
      const event = run.batch_audit?.findLast(row => row.action === 'Personally confirm finding resolution' && row.session &&
        row.review_job === job && row.review_candidate === result.candidate && row.review_snapshot === result.snapshot_hash &&
        row.review_result === result.result_sha256 && row.personal_finding?.binding === binding);
      const decision = personalEvidence.safeParse(event?.personal_finding).data;
      if (decision?.finding === original.id) {
        confirmed.push(decision);
        continue;
      }
      pending.push({ finding: original.id, binding, cause: original.original.cause, severity: original.severity,
        reproduction: originalTest(original) });
    }
    residuals.push({ id: item.original, eligible: item.status === 'open' && advisory(original.severity) &&
      (!item.finding || advisory(findings.get(item.finding)!.severity)) });
  }
  return { residuals, pending, confirmed };
}

// Only the verifier can emit manual_required. checkFinalChain independently
// requires the operator audit and the matching sealed criterion decisions.
function repeatTechnicalChecksPassed(result: MilestoneResult) {
  return result.criteria.every(item => item.status === 'pass' || item.status === 'manual_required') &&
    result.checks.every(item => item.status === 'pass');
}

async function verifiedRepeat(client: Client, run: Run) {
  const job = await milestoneReviewJob(client, run.id, true);
  const binding = job && await currentMilestoneReviewOrder(client, job.id);
  if (!binding?.repeat || job.status !== 'completed' || !job.launch_id || !job.session_id ||
      job.review_binding?.reported_candidate !== binding.definition.expected_candidate || !job.milestone_result)
    throw new ProjectError(409, 'The private candidate has a released Fixes checkpoint awaiting verified Milestone re-review.');
  const result = await verifyMilestoneReviewResult(client, job.id, binding.frozen, binding.definition.expected_candidate,
    job.result, job.review_binding.strict_test, await milestoneStrictIdentity(client, job.id), binding.repeat,
    job.review_binding.measurement_commands);
  if (!result || !isDeepStrictEqual(result, job.milestone_result) || !['verified','failed','manual_required'].includes(result.status) ||
      !repeatTechnicalChecksPassed(result))
    throw new ProjectError(409, 'Integration requires passing mandatory evidence on the repeated Milestone candidate.');
  return { job, result, ...repeatDecisions(run, job.id, result, binding.repeat) };
}

const aggregateMissing = 'Integration requires a verified Milestone REVIEW on the approved private candidate.';

// M10.80: verify the single original Milestone REVIEW of the frozen order against the
// sealed regular chain, independent of the acceptance state of the tip. Used before
// approval, for the Git integration order, the receipt and every retry.
async function aggregateCoverage(client: Client, run: Run, regular: BatchEntry[], live: boolean): Promise<AggregateCoverage> {
  const fail = (): never => { throw new ProjectError(409, aggregateMissing); };
  const frozen = run.scope.milestone_review_order;
  const tip = regular.at(-1);
  if (!frozen || !run.main_base || !tip?.commit || !tip.receipt || regular.length !== run.scope.targets.length ||
      await jsonDigest(client, frozen.order) !== frozen.hash) return fail();
  const { rows } = await client.query(
    `SELECT j.id, j.status, j.cancel_requested_at, j.launch_id, j.session_id, j.execution_id, j.resume_session_id, j.result,
       j.executor, j.definition_snapshot, j.review_binding, j.model, j.reasoning_effort, j.codex_profile, j.ai_profile, j.prompt,
       j.git_operation_id, j.checkpoint_revision_id, j.workspace_id, to_jsonb(j)->'start_resolution' AS start_resolution,
       to_jsonb(j)->'turn_evidence' AS turn_evidence, coalesce((to_jsonb(j)->>'imported_history')::boolean,false) AS imported,
       NOT EXISTS (SELECT 1 FROM public.jobs prior WHERE prior.id<>j.id AND prior.project_id=j.project_id
         AND prior.session_id=j.session_id) AS fresh
     FROM public.jobs j WHERE j.project_id=$2 AND j.${milestoneReviewOrderSql}
       AND j.definition_snapshot->'milestone_review_order'->>'run'=$1 AND NOT (j.definition_snapshot ? 'milestone_repeat')`,
    [run.id, run.project_id]);
  const [job] = rows;
  if (rows.length !== 1) return fail();
  const definition = job.definition_snapshot;
  const expected = tip.commit + ':' + tip.receipt.target;
  const workspace = await developmentWorkspace(client, run.project_id, run.scope.workspace);
  const result = job.review_binding?.milestone_result;
  if (job.status !== 'completed' || job.cancel_requested_at || job.executor === 'shell' || job.imported || !job.fresh ||
      !job.launch_id || !job.session_id || !job.execution_id || job.resume_session_id || !job.result ||
      job.git_operation_id !== tip.operation || job.checkpoint_revision_id !== tip.revision || job.workspace_id !== run.scope.workspace ||
      !matchesMilestoneReviewProfile(job, frozen) || job.prompt !== frozen.order.instructions ||
      job.start_resolution?.model?.source !== 'override' || job.start_resolution.model.value !== job.model ||
      job.start_resolution?.reasoning_effort?.source !== 'override' || job.start_resolution.reasoning_effort.value !== job.reasoning_effort ||
      job.turn_evidence?.differs_from_resolved?.length ||
      !isDeepStrictEqual(definition.milestone_review_order, { run: run.id, ...frozen }) ||
      !isDeepStrictEqual(definition.milestone_review_candidate, milestoneReviewCandidate(run.id, run.main_base, workspace.main_branch, regular)) ||
      definition.expected_candidate !== expected || job.review_binding?.reported_candidate !== expected ||
      result?.status !== 'verified' || result.candidate !== expected || result.snapshot_hash !== frozen.hash ||
      result.result_sha256 !== createHash('sha256').update(job.result).digest('hex') ||
      !isDeepStrictEqual(result, await verifyMilestoneReviewResult(client, job.id, frozen, expected, job.result,
        job.review_binding?.strict_test, await milestoneStrictIdentity(client, job.id)))) return fail();
  if (live && !await currentMilestoneReviewOrder(client, job.id)) return fail();
  const verified = result as MilestoneResult;
  const clean = !verified.findings.length && verified.checks.every(item => item.status === 'pass');
  const passed = new Set(verified.criteria.filter(item => item.status === 'pass').map(item => item.id));
  return { job: job.id, candidate: expected, hash: frozen.hash, result: verified.result_sha256,
    covers: (revision, binding, criteria) => clean && criteria.length > 0 &&
      frozen.order.checkpoints.some(row => row.revision === revision && row.binding === binding &&
        isDeepStrictEqual(row.criteria.map(item => item.id).sort(), [...criteria].sort())) &&
      criteria.every(id => passed.has(revision + '/' + id)) };
}

// Only explicitly approved skipped checkpoint gates need the aggregate in place of a
// checkpoint REVIEW. Runs with verified gates keep their previous contract.
const coveredGate = (run: Run, entry: BatchEntry) => entry.review_gate?.status === 'not_run' &&
  run.scope.targets[entry.position]?.milestone_review?.choice === 'skip';

async function checkFinalChain(client: Client, run: Run, entries: BatchEntry[]) {
  const chain = integrationChain(run, entries);
  if (!chain) throw new ProjectError(409, 'The approved private integration chain is incomplete or changed.');
  if (!chain.hasFixes) {
    const aggregate = run.scope.milestone_review_order && chain.regular.some(entry => coveredGate(run, entry))
      ? await aggregateCoverage(client, run, chain.regular, run.batch_state === 'review') : undefined;
    await checkChain(client, run, entries, run.completed, true, aggregate);
    if (!aggregate) return;
    if (run.batch_state === 'integration') {
      const approval = run.batch_audit?.findLast(event => event.action === 'integrate');
      if (!approval?.session || approval.review_job !== aggregate.job || approval.review_candidate !== aggregate.candidate ||
          approval.review_snapshot !== aggregate.hash || approval.review_result !== aggregate.result)
        throw new ProjectError(409, 'The operator integration approval belongs to different Milestone REVIEW evidence.');
    }
    return { job: aggregate.job, candidate: aggregate.candidate, hash: aggregate.hash, result: aggregate.result };
  }
  const { regular } = chain;
  await checkReviewChain(client, run, regular);
  if (pendingBatchItems(regular, run.batch_audit!).some(item => !item.approved))
    throw new ProjectError(409, 'The batch requires complete bound technical and personal evidence.');
  // The repeated review supplies current technical verdicts. The prefix still supplies
  // its bound receipts and the operator's personal criterion decisions.
  await requireBatchEvidence(client, run.id, regular, run.scope, run.main_base, true, undefined, true);
  const { job, result, residuals } = await verifiedRepeat(client, run);
  if (run.batch_state === 'integration') {
    const approval = run.batch_audit?.findLast(event => event.action === 'integrate');
    if (!approval || approval.review_job !== job.id || approval.review_candidate !== result.candidate ||
        approval.review_snapshot !== result.snapshot_hash || approval.review_result !== result.result_sha256)
      throw new ProjectError(409, 'The operator integration approval belongs to different Milestone re-review evidence.');
  }
  const deferred = run.batch_audit?.findLast(event => event.review_job === job.id && event.repeat_deferrals)?.repeat_deferrals ?? [];
  if (residuals.some(item => !item.eligible || !deferred.some(row => row.finding === item.id)))
    throw new ProjectError(409, 'Resolve the remaining findings or explicitly defer eligible findings before integration.');
  return { job: job.id as string, candidate: result.candidate, hash: result.snapshot_hash, result: result.result_sha256 };
}
