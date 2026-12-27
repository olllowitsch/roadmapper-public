import { fixesConsolidationEditor } from './fixes-consolidation-ui.mjs';
import { mountRoadmapPlanner } from './roadmap-planner-ui.mjs';
import { checkpointPlanEditor } from './checkpoint-plan-ui.mjs';
import { checkpointProgress } from './checkpoint-progress-ui.mjs';
import type { previewCheckpointDevelopment } from './roadmap.js';
import type { DashboardTarget } from './dashboard.js';
import { definitionView, growWithContent, renderDefinition } from './definition-markdown.mjs';
import { jsonDisplay } from './json-display.mjs';
import type { ReviewList } from './review.js';
import { feedback, pendingFeedback } from './feedback.mjs';
import type { ProductRelease } from './product-releases.js';
import type { Acceptance } from './acceptance.js';
import type { GitOperation } from './checkpoint-git.js';
import { jobStatusLabel, paintJobStatus, visualJobStatus } from './job-grid.mjs';
import { mountJobs } from './jobs-ui.mjs';
import type { Project } from './projects.js';
import type { Checkpoint, CheckpointStatus, CodeTreeJob, Milestone, ProductVersion, Progress, RevisionSummary, RoadmapBranch } from './roadmap.js';
import { readPreference, writePreference } from './ui-storage.mjs';

type Selection =
  | { kind: 'milestone'; id?: string }
  | { kind: 'checkpoint'; milestoneId: string; id?: string };

const definitionLabels = {
  goal: 'Goal',
  initial_situation: 'Initial situation',
  scope: 'Scope',
  out_of_scope: 'Out of scope',
  expected_result: 'Expected result',
  acceptance_criteria: 'Acceptance criteria',
  practical_test: 'Practical test',
  review_instructions: 'Review instructions (optional)',
  advisory_visual_review: 'Advisory visual review question (optional)',
} as const;

const statusLabels: Record<CheckpointStatus, string> = {
  concept: 'Planned',
  in_progress: 'In Progress',
  provisional: 'Provisional',
  accepted: 'Accepted',
};

const percent = new Intl.NumberFormat('en-GB', { style: 'percent' });
function formatPercent({ accepted, total }: Progress): string {
  return percent.format(total ? accepted / total : 0);
}

function formatProgress(progress: Progress): string {
  return `${formatPercent(progress)} (${progress.accepted}/${progress.total})`;
}

export function mountRoadmap(openTab: () => void) {
  const sidebar = document.querySelector<HTMLElement>('#roadmap-sidebar')!;
  const sidebarViewport = sidebar.closest<HTMLElement>('.dpl-panel__content')!;
  const tree = document.querySelector<HTMLUListElement>('#roadmap-tree')!;
  const createMilestone = document.querySelector<HTMLButtonElement>('#milestone-new')!;
  const progress = sidebar.querySelector<HTMLElement>('#roadmap-progress')!;
  const workflow = sidebar.querySelector<HTMLButtonElement>('#auto-workflow')!;
  const workflowError = sidebar.querySelector<HTMLElement>('#workflow-error')!;
  const runPanel = sidebar.querySelector<HTMLDetailsElement>('#development-run')!;
  const runStatus = runPanel.querySelector<HTMLElement>('#development-run-status')!;
  const runError = runPanel.querySelector<HTMLElement>('#development-run-error')!;
  const runForm = runPanel.querySelector<HTMLFormElement>('#development-run-form')!;
  const runStart = runPanel.querySelector<HTMLSelectElement>('#development-run-start')!;
  const runEnd = runPanel.querySelector<HTMLSelectElement>('#development-run-end')!;
  const runPause = runPanel.querySelector<HTMLButtonElement>('#development-run-pause')!;
  const runResume = runPanel.querySelector<HTMLButtonElement>('#development-run-resume')!;
  const runStop = runPanel.querySelector<HTMLButtonElement>('#development-run-stop')!;
  const privateOption = runPanel.querySelector<HTMLElement>('#development-run-private-option')!;
  const privateRun = runPanel.querySelector<HTMLInputElement>('#development-run-private')!;
  const milestoneOption = runPanel.querySelector<HTMLElement>('#development-run-milestone-option')!;
  const milestoneRun = runPanel.querySelector<HTMLInputElement>('#development-run-milestone')!;
  const policyPanel = runPanel.querySelector<HTMLDetailsElement>('#development-review-policy')!;
  const policyForm = policyPanel.querySelector('form')!;
  const policyTarget = policyForm.querySelector<HTMLSelectElement>('#review-policy-target')!;
  const policyValue = policyForm.querySelector<HTMLSelectElement>('#review-policy-value')!;
  const milestonePolicy = policyForm.querySelector<HTMLButtonElement>('#milestone-review-policy')!;
  const milestonePreview = runForm.querySelector<HTMLElement>('#milestone-review-preview')!;
  const runSubmit = runForm.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  type Policy = { mode: string; milestones: { id: string; label: string; mode: string | null; milestone_review_enabled: boolean | null;
    checkpoints: { id: string; label: string; choice: string }[] }[] };
  type Finding = { id: string; milestone_id: string; revision_id: string; candidate: string;
    criterion_id: string; severity: string; status: string;
    review_job_id: string; finding: { cause: string; file?: string; regression: { action: string; expected_result: string; evidence: string };
      critical_impact?: { justification: string } } };
  const deferrals = runPanel.querySelector<HTMLFieldSetElement>('#development-run-deferrals')!;
  const evidencePanel = runPanel.querySelector<HTMLElement>('#development-run-evidence')!;
  const historyPanel = runPanel.querySelector<HTMLDetailsElement>('#development-run-history')!;
  const previousRun = historyPanel.querySelector<HTMLSelectElement>('#development-run-previous')!;
  const previousEvidence = historyPanel.querySelector<HTMLElement>('#development-run-previous-evidence')!;
  const approveBatch = runPanel.querySelector<HTMLButtonElement>('#development-run-approve')!;
  const rejectBatch = runPanel.querySelector<HTMLButtonElement>('#development-run-reject')!;
  const integrateBatch = runPanel.querySelector<HTMLButtonElement>('#development-run-integrate')!;
  const discardBatch = runPanel.querySelector<HTMLButtonElement>('#development-run-discard')!;
  const rebuildBatch = runPanel.querySelector<HTMLButtonElement>('#development-run-rebuild')!;
  const recoverBatch = runPanel.querySelector<HTMLButtonElement>('#development-run-recover')!;
  const renewals = runPanel.querySelector<HTMLFieldSetElement>('#development-run-renewals')!;
  const correctionPanel = runPanel.querySelector<HTMLFieldSetElement>('#development-run-correction')!;
  const correctionTarget = correctionPanel.querySelector<HTMLElement>('#development-run-correction-target')!;
  const correctionFinding = correctionPanel.querySelector<HTMLTextAreaElement>('#development-run-correction-finding')!;
  const correctionEvidence = correctionPanel.querySelector<HTMLTextAreaElement>('#development-run-correction-evidence')!;
  const correctionScope = correctionPanel.querySelector<HTMLTextAreaElement>('#development-run-correction-scope')!;
  const correctionNote = correctionPanel.querySelector<HTMLTextAreaElement>('#development-run-correction-note')!;
  const correctPackage = correctionPanel.querySelector<HTMLButtonElement>('#development-run-correct')!;
  type RunTarget = { label: string; checkpoint: string; revision: string; binding?: string; milestone_review?: { choice: string; plan_hash: string } };
  type FrozenReview = { hash: string; order: { version: number; instructions: string; profile: string;
    ai: { model: string; reasoning_effort: string; strategy: string };
    checkpoints: { label: string; revision: string; definition: object; criteria: object[] }[];
    checks: object[] } };
  type MilestoneResult = { status: string; process_status?: string; reason?: string; job?: string; candidate?: string;
    job_display?: Parameters<typeof visualJobStatus>[0];
    criteria?: object[]; checks?: object[]; findings?: { id: string; severity: string; category: string; cause: string;
      justification: string; components: string[]; criteria: string[]; checks: string[]; reproduction: object }[] };
  type RepeatResult = MilestoneResult & {
    attempt?: number; original_job: string; original_candidate: string; snapshot_hash: string;
    originals?: { id: string; severity: string; cause: string }[];
    comparison?: { original: string; status: string; evidence: string; finding?: string }[];
    new_findings?: MilestoneResult['findings'];
    residuals: { id: string; eligible: boolean }[];
    deferrals: { finding: string; reason: string }[];
    pending: { finding: string; binding: string; cause: string; severity: string;
      reproduction?: { action: string; expected_result: string } }[];
    confirmed: { finding: string; reason: string; evidence: string }[];
    may_defer: boolean; may_pause: boolean;
  };
  type PackageCorrection = { source_job: string; parent_job_id: string; revision: string; package: string; order: number;
    detail: string; label: string };
  type RunPreview = { fingerprint: string; version_name: string; workspace_name: string; targets: RunTarget[]; milestone_review_order?: FrozenReview;
    candidates?: { checkpoint: string; criteria: { id: string; text: string }[] }[]; preflight?: { problems: string[]; warnings: string[] } };
  type BatchItem = { operation: string; criterion: string; binding: string; text: string; evidence: string;
    position: number; approved: boolean };
  type Run = RunPreview & { id: string; completed: number; generation: number; state: string; detail: string | null;
    milestone_mode?: boolean; batch_state?: string; main_base?: string; audit?: { action: string; at: string; revisions?: string[]; from?: number;
      fingerprint?: string; reason?: string; review_job?: string; review_snapshot?: string; uncommitted?: { revision: string } }[];
    batch?: { recovery_from?: number; definition_changed: boolean; critical_rebuild?: boolean; resume_review: boolean;
      package_correction?: PackageCorrection;
      findings?: Finding[]; integration_pending?: boolean; milestone_review?: MilestoneResult; milestone_repeat?: RepeatResult;
      entries: { position: number; revision: string; base: string | null; commit: string | null;
      invalidated_at: string | null; acceptance_state: string | null; review_gate?: { status: string; reason: string; candidate?: string }; receipt?: { review?: { job: string }; hash: string } }[]; items: BatchItem[] } };
  type RunStatus = { available: boolean; provisional_available?: boolean; run?: Run | null; workspace?: { id: string; name: string };
    history?: { id: string; version_name: string; first: string; last: string; created_at: string; state: string; batch_state: string }[];
    checkpoints?: { id: string; label: string }[]; review_policy?: Policy };
  let runInfo: RunStatus | undefined;
  let runRead = 0;
  let runSubmitting = false;
  let runChoices = '';
  let deferralPlan = '';
  let renewalPlan = '';
  let evidenceKey = '';
  let correctionKey = '';
  let historyKey = '';
  let historyRead = 0;
  let reviewedFingerprint = '';

  function reviewDetails(title: string, value: unknown, expanded = false) {
    const details = document.createElement('details');
    details.open = expanded;
    const summary = document.createElement('summary');
    summary.textContent = title;
    const body = document.createElement('pre');
    body.textContent = JSON.stringify(value, null, 2);
    details.append(summary, body);
    return details;
  }

  function orderDetails(frozen: FrozenReview) {
    const { hash, order } = frozen;
    const details = reviewDetails('Milestone REVIEW order v' + order.version + ' · ' + hash, {
      instructions: order.instructions, profile: order.profile, ...order.ai,
    }, true);
    for (const checkpoint of order.checkpoints)
      details.append(reviewDetails(checkpoint.label + ' · ' + checkpoint.revision, { definition: checkpoint.definition, criteria: checkpoint.criteria }));
    details.append(reviewDetails('Structured checks', order.checks, true));
    return details;
  }

  function clearMilestonePreview() {
    reviewedFingerprint = '';
    milestonePreview.hidden = true;
    milestonePreview.replaceChildren();
    runSubmit.textContent = 'Review run scope';
  }

  const runActive = () => ['running', 'pausing', 'paused'].includes(runInfo?.run?.state ?? '');
  const batchActive = () => ['building','review','integration'].includes(runInfo?.run?.batch_state ?? '');
  const clearDeferrals = () => { deferralPlan = ''; deferrals.hidden = true; clearMilestonePreview(); };
  privateRun.onchange = runStart.onchange = runEnd.onchange = clearDeferrals;

  milestoneRun.onchange = () => { if (milestoneRun.checked) privateRun.checked = true; clearDeferrals(); };
  privateRun.onchange = () => { if (!privateRun.checked) milestoneRun.checked = false; clearDeferrals(); };
  let policyKey = '';
  let policyChoices = new Map<string, { milestone?: string; checkpoint?: string; value: string; milestoneReview?: boolean | null }>();
  policyTarget.onchange = () => {
    const target = policyChoices.get(policyTarget.value);
    if (!target) return;
    policyValue.replaceChildren(...(target.checkpoint ? [
      new Option('Run checkpoint REVIEW', 'run'), new Option('Skip checkpoint REVIEW in Milestone mode', 'skip'),
    ] : [
      ...(target.milestone ? [new Option('Inherit project policy', '')] : []),
      new Option('Strict', 'strict'), new Option('Milestone', 'milestone'),
    ]));
    policyValue.value = target.value;
    milestonePolicy.hidden = typeof target.milestoneReview !== 'boolean';
    milestonePolicy.textContent = target.milestoneReview ? 'Disable Milestone REVIEW' : 'Enable Milestone REVIEW';
  };
  function renderReviewPolicy(policy?: Policy) {
    policyPanel.hidden = !policy || locked;
    const key = JSON.stringify([current?.id, policy]);
    if (key === policyKey) return;
    policyKey = key;
    if (!policy) return;
    const selected = policyTarget.value;
    policyChoices = new Map([['project', { value: policy.mode }]]);
    const options = [new Option('Project default', 'project')];
    for (const milestone of policy.milestones) {
      options.push(new Option(milestone.label, milestone.id));
      policyChoices.set(milestone.id, { milestone: milestone.id, value: milestone.mode ?? '', milestoneReview: milestone.milestone_review_enabled });
      for (const checkpoint of milestone.checkpoints) {
        options.push(new Option(checkpoint.label, checkpoint.id));
        policyChoices.set(checkpoint.id, { milestone: milestone.id, checkpoint: checkpoint.id, value: checkpoint.choice });
      }
    }
    policyTarget.replaceChildren(...options);
    if (policyChoices.has(selected)) policyTarget.value = selected;
    policyTarget.onchange?.(new Event('change'));
  }
  async function saveReviewPolicy(toggleMilestone: boolean) {
    const target = policyChoices.get(policyTarget.value);
    const project = current;
    if (!target || !project || locked || runSubmitting) return;
    const { milestone, checkpoint, milestoneReview } = target;
    runSubmitting = true;
    runError.textContent = '';
    try {
      await request(project, '/review-policy', { method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(toggleMilestone ? { milestone, milestone_review_enabled: !milestoneReview } :
          { milestone, checkpoint, ...(checkpoint ? { choice: policyValue.value } : { mode: policyValue.value || null }) }) });
      clearDeferrals();
      if (project.id === current?.id) await loadRun(project);
    } catch (error) {
      if (project.id === current?.id) runError.textContent = (error as Error).message;
    } finally { runSubmitting = false; }
  }
  policyForm.onsubmit = event => { event.preventDefault(); void saveReviewPolicy(false); };
  milestonePolicy.onclick = () => void saveReviewPolicy(true);

  // M10.50: one explicit correction directly at the halt reason. The private
  // batch is kept. The server re-checks run generation, halt reason and source.
  function renderCorrection(run: Run | null | undefined, correction?: PackageCorrection) {
    correctionPanel.hidden = locked || !run || !correction;
    if (!run || !correction) { correctionKey = ''; return; }
    const key = JSON.stringify([run.id, run.generation, correction]);
    if (key === correctionKey) return;
    correctionKey = key;
    correctionTarget.textContent = [correction.label, correction.package, 'Blocked attempt ' + correction.source_job,
      'Halt reason · ' + correction.detail].join(' · ');
    correctionFinding.value = correction.detail.slice(0, 1500);
    correctionEvidence.value = ('Package ' + correction.package + ' job ' + correction.source_job + ' · ' + correction.detail).slice(0, 1500);
    correctionScope.value = 'Package ' + correction.package + ' within its released scope and verification only.';
    correctionNote.value = '';
  }

  function renderBatch(run: Run | null | undefined) {
    const batch = run?.batch;
    renderCorrection(run, batch?.package_correction);
    const review = !locked && run?.batch_state === 'review' && run.state === 'paused';
    const blocked = batch?.entries.some(row => !row.invalidated_at && row.acceptance_state === 'integration_blocked');
    const recovery = batch?.recovery_from !== undefined;
    const milestoneActive = ['queued','running'].includes((batch?.milestone_repeat ?? batch?.milestone_review)?.process_status ?? '');
    recoverBatch.hidden = locked || !!run?.milestone_review_order || !recovery;
    rebuildBatch.hidden = locked || !!run?.milestone_review_order || !(batch?.definition_changed || batch?.critical_rebuild);
    if (rebuildBatch.hidden || renewalPlan !== run?.id + '/' + run?.generation) {
      renewals.hidden = true;
      rebuildBatch.textContent = batch?.critical_rebuild ? 'Review Critical rebuild' : 'Review changed definitions';
    }
    evidencePanel.hidden = !batch;
    approveBatch.hidden = !review || !batch?.items.some(item => !item.approved);
    rejectBatch.hidden = locked || !!run?.milestone_review_order || !(review || recovery || run?.batch_state === 'building' && !batch?.definition_changed) || !batch?.items.length;
    integrateBatch.hidden = locked || !(review && !batch?.integration_pending && batch?.items.every(item => item.approved) || blocked);
    integrateBatch.textContent = blocked ? 'Retry Git integration' : 'Approve Git integration';
    discardBatch.hidden = locked || milestoneActive || !batchActive() || (run?.batch_state === 'integration' && !recovery);
    const key = JSON.stringify([run?.id, run?.main_base, batch, run?.audit, locked]);
    if (key === evidenceKey) return;
    evidenceKey = key;
    evidencePanel.replaceChildren();
    if (!batch || !run) return;
    appendEvidence(evidencePanel, run, batch, review);
  }

  function paintMilestoneJob(heading: HTMLElement, job: MilestoneResult, fallback: string[]) {
    const display = job.job_display && visualJobStatus(job.job_display);
    if (display) {
      const icon = document.createElement('span');
      icon.setAttribute('aria-hidden', 'true');
      paintJobStatus(icon, display.status, false);
      heading.append(icon, ' ' + display.title + ' · ');
      heading.title = display.title;
    } else heading.append(fallback.filter(Boolean).join(' · ') + ' · ');
    return display?.status;
  }

  function appendEvidence(panel: HTMLElement, run: Run, batch: NonNullable<Run['batch']>, review: boolean) {
    const heading = document.createElement('p');
    heading.textContent = (run.milestone_mode ? 'Private Milestone mode · ' : 'Private batch ') + run.id + (run.main_base ? ' · Main base ' + run.main_base : '');
    panel.append(heading);
    if (run.milestone_review_order) panel.append(orderDetails(run.milestone_review_order));
    if (batch.milestone_review) {
      const result = batch.milestone_review;
      const status = document.createElement('p');
      const displayed = paintMilestoneJob(status, result, ['Milestone REVIEW', result.status, result.process_status ? 'Process ' + result.process_status : '']);
      status.append([displayed !== 'unverified' && result.reason, result.job, result.candidate].filter(Boolean).join(' · '));
      panel.append(status);
      for (const finding of result.findings ?? []) panel.append(reviewDetails(
        [finding.severity.toUpperCase(), finding.category, finding.cause].join(' · '), finding));
      if (result.criteria) panel.append(reviewDetails('Milestone REVIEW evidence', { criteria: result.criteria, checks: result.checks }));
    }
    const repeat = batch.milestone_repeat;
    if (repeat) {
      const status = document.createElement('p');
      const displayed = paintMilestoneJob(status, repeat, ['Milestone re-review', repeat.status]);
      const reason = repeat.status === 'manual_required' && repeat.confirmed.length && !repeat.pending.length
        ? 'Personal finding decisions recorded separately' : repeat.reason;
      status.append([repeat.attempt && 'Attempt ' + repeat.attempt,
        displayed !== 'unverified' && reason, repeat.job, repeat.candidate].filter(Boolean).join(' · '));
      panel.append(status, reviewDetails('Re-review binding', {
        snapshot_hash: repeat.snapshot_hash, original_job: repeat.original_job,
        original_candidate: repeat.original_candidate, candidate: repeat.candidate,
      }));
      if (repeat.comparison) {
        const originals = new Map(repeat.originals?.map(item => [item.id, item]));
        const comparison = repeat.comparison.map(item => ({
          ...item, cause: originals.get(item.original)?.cause, severity: originals.get(item.original)?.severity,
        }));
        panel.append(reviewDetails('Original finding comparison', comparison));
      }
      for (const finding of repeat.new_findings ?? []) panel.append(reviewDetails(
        'New finding · ' + finding.severity.toUpperCase() + ' · ' + finding.cause, finding));
      if (repeat.criteria) panel.append(reviewDetails('Re-review evidence', { criteria: repeat.criteria, checks: repeat.checks }));
      for (const item of repeat.pending) {
        const description = ['MANUAL_REQUIRED', item.severity.toUpperCase(), item.cause, item.finding,
          item.reproduction?.action, item.reproduction?.expected_result].filter(Boolean).join(' · ');
        const text = document.createElement('p');
        text.textContent = description;
        panel.append(text);
        if (review) {
          const decide = document.createElement('button');
          decide.type = 'button';
          decide.textContent = 'Personally confirm resolution · ' + item.finding;
          decide.onclick = () => {
            const reason = window.prompt(description + '\nReason for resolution on ' + repeat.candidate);
            if (!reason?.trim()) return;
            const evidence = window.prompt('Personal evidence · record the test step, source and observed result');
            if (evidence?.trim() && window.confirm('Personally confirm this finding on ' + repeat.candidate +
              '?\n' + description + '\n' + reason + '\n' + evidence))
              void runAction('confirm_finding', { finding: item.finding, binding: item.binding, reason, evidence });
          };
          panel.append(decide);
        }
      }
      if (repeat.confirmed.length) panel.append(reviewDetails('Personally confirmed findings', repeat.confirmed));
      if (repeat.deferrals.length) panel.append(reviewDetails('Operator deferrals', repeat.deferrals));
      if (review && repeat.may_defer) {
        const defer = document.createElement('button');
        defer.type = 'button';
        defer.textContent = 'Defer eligible findings';
        defer.onclick = () => void runAction('defer_repeat');
        panel.append(defer);
      }
    }
    const list = document.createElement('ul');
    for (const entry of batch.entries) {
      const row = document.createElement('li');
      row.textContent = [run.targets[entry.position]?.label ?? 'Fixes', 'Revision ' + entry.revision,
        entry.invalidated_at ? 'Invalidated ' + entry.invalidated_at : entry.acceptance_state,
        entry.base && 'Base ' + entry.base, entry.commit && 'Private commit ' + entry.commit,
        entry.receipt?.review && 'REVIEW ' + entry.receipt.review.job, entry.receipt && 'Snapshot ' + entry.receipt.hash,
        entry.review_gate?.reason, entry.review_gate?.candidate].filter(Boolean).join(' · ');
      list.append(row);
    }
    for (const item of batch.items) {
      const row = document.createElement('li');
      const label = document.createElement('label');
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.value = item.binding;
      input.disabled = locked || panel !== evidencePanel;
      label.append(input, run.targets[item.position].label + ' · ' + item.text + ' · MANUAL_REQUIRED · ' +
        (item.approved ? 'Personally confirmed' : 'Pending') + ' · ' + item.evidence);
      row.append(label);
      list.append(row);
    }
    for (const finding of batch.findings ?? []) {
      const row = document.createElement('li');
      const { regression, cause, file, critical_impact } = finding.finding;
      const details = document.createElement('details');
      const summary = document.createElement('summary');
      summary.textContent = [finding.severity.toUpperCase(), finding.status, finding.criterion_id, cause, file].filter(Boolean).join(' · ');
      details.append(summary);
      for (const value of [finding.id, 'Revision ' + finding.revision_id, 'REVIEW ' + finding.review_job_id, 'Candidate ' + finding.candidate,
        'Reproduction · ' + regression.action, 'Expected · ' + regression.expected_result,
        'Observed · ' + regression.evidence, critical_impact?.justification]) {
        if (!value) continue;
        const paragraph = document.createElement('p');
        paragraph.textContent = value;
        details.append(paragraph);
      }
      row.append(details);
      list.append(row);
    }
    panel.append(list);
    if (run.audit?.length) {
      const history = document.createElement('details');
      const summary = document.createElement('summary');
      summary.textContent = 'Batch audit';
      const events = document.createElement('ul');
      for (const event of run.audit) {
        const row = document.createElement('li');
        row.textContent = [event.at, event.action, event.from !== undefined && run.targets[event.from]?.label,
          event.fingerprint, event.review_snapshot, event.review_job, event.reason, event.uncommitted?.revision, ...(event.revisions ?? [])].filter(Boolean).join(' · ');
        events.append(row);
      }
      history.append(summary, events);
      panel.append(history);
    }
  }

  function renderHistory(history: RunStatus['history'] = []) {
    const key = JSON.stringify([current?.id, versionId, history]);
    if (key === historyKey) return;
    historyKey = key;
    ++historyRead;
    historyPanel.hidden = !history.length;
    previousEvidence.replaceChildren();
    previousRun.replaceChildren(new Option('Choose an earlier run', ''), ...history.map(item =>
      new Option([item.version_name, item.first + ' → ' + item.last, item.state, item.batch_state,
        new Date(item.created_at).toLocaleString(), item.id].join(' · '), item.id)));
  }

  previousRun.onchange = async () => {
    const read = ++historyRead;
    const project = current;
    const id = previousRun.value;
    previousEvidence.replaceChildren();
    if (!project || !id) return;
    const query = new URLSearchParams({ run: id });
    if (versionId) query.set('version', versionId);
    previousEvidence.textContent = 'Loading…';
    try {
      const { run } = await request<RunStatus>(project, '/development-run?' + query, { signal: AbortSignal.timeout(4500) });
      if (read !== historyRead || run?.id !== id) return;
      previousEvidence.textContent = [run.state, run.version_name, run.detail].filter(Boolean).join(' · ');
      if (run.batch) appendEvidence(previousEvidence, run, run.batch, false);
    } catch (error) {
      if (read === historyRead) previousEvidence.textContent = (error as Error).message;
    }
  };

  async function loadRun(project: Project) {
    const read = ++runRead;
    const version = versionId;
    try {
      const result = await request<RunStatus>(project, '/development-run' + (version ? '?version=' + encodeURIComponent(version) : ''),
        { signal: AbortSignal.timeout(4500) });
      if (read !== runRead || project.id !== current?.id || version !== versionId) return;
      runInfo = result;
      runPanel.hidden = !result.available;
      const run = result.run;
      runStatus.textContent = run ? [
        run.state[0].toUpperCase() + run.state.slice(1), run.version_name, run.workspace_name,
        run.targets[0].label + ' → ' + run.targets.at(-1)!.label,
        run.completed + '/' + run.targets.length + (run.batch_state && run.batch_state !== 'integrated' ? ' provisional' : ' accepted'),
        runActive() && run.targets[run.completed] ? 'Next or active ' + run.targets[run.completed].label : '',
        run.detail,
      ].filter(Boolean).join(' · ') : version ? 'Choose the start and end checkpoints.' : 'Select a product version to plan a run.';
      privateOption.hidden = !result.provisional_available;
      milestoneOption.hidden = !result.review_policy;
      renderReviewPolicy(result.review_policy);
      runForm.hidden = locked || runActive() || batchActive() || !result.workspace || !result.checkpoints?.length;
      runPanel.querySelector('#development-run-workspace')!.textContent = result.workspace?.name ?? '';
      const options = result.checkpoints ?? [];
      const key = JSON.stringify(options);
      if (key !== runChoices) {
        runChoices = key;
        for (const select of [runStart, runEnd]) {
          const selected = select.value;
          select.replaceChildren(new Option('Choose a checkpoint', ''), ...options.map(row => new Option(row.label, row.id)));
          if (options.some(row => row.id === selected)) select.value = selected;
        }
      }
      const developing = !run?.batch_state || run.batch_state === 'building';
      runPause.hidden = locked || !(run?.batch?.milestone_repeat?.may_pause || developing && run?.state === 'running');
      runResume.hidden = locked || !(run?.batch?.resume_review ||
        developing && (run?.state === 'paused' || run?.state === 'pausing'));
      const reviewing = ['queued','running'].includes((run?.batch?.milestone_repeat ?? run?.batch?.milestone_review)?.process_status ?? '');
      runStop.hidden = locked || !(reviewing || developing && runActive());
      runStop.textContent = reviewing ? 'Stop Milestone REVIEW' : run?.batch_state ? 'Stop after checkpoint' : 'Stop run';
      renderBatch(run);
      renderHistory(result.history);
    } catch (error) {
      if (read === runRead) {
        runPanel.hidden = false;
        runStatus.textContent = (error as Error).message;
      }
    }
  }

  async function runAction(action: 'start' | 'pause' | 'resume' | 'stop' | 'approve' | 'reject' | 'integrate' | 'discard' | 'rebuild' | 'recover' | 'defer_repeat' | 'confirm_finding' | 'correct_package', decision?: object) {
    const project = current;
    if (!project || locked || runSubmitting) return;
    const run = runInfo?.run;
    const workspace = runInfo?.workspace?.id;
    const selection = { version: versionId, workspace, start: runStart.value, end: runEnd.value };
    if (action === 'start' ? !workspace || !selection.version || !selection.start || !selection.end : !run) return;
    const submit = <T,>(input: object) => request<T>(project, '/development-run', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
    });
    const owner = generation;
    runSubmitting = true;
    runError.textContent = '';
    try {
      if (action === 'rebuild') {
        const control = { id: run!.id, generation: run!.generation };
        const selected = renewals.hidden ? [] : Array.from(renewals.querySelectorAll<HTMLInputElement>('input:checked'),
          input => JSON.parse(input.value) as { checkpoint: string; criterion: string });
        const plan = await submit<RunPreview & { from: number }>({ action: 'preview_rebuild', ...control, deferrals: selected });
        if (owner !== generation || runInfo?.run?.id !== control.id || runInfo.run.generation !== control.generation) return;
        if (renewals.hidden) {
          for (const label of renewals.querySelectorAll('label')) label.remove();
          for (const target of plan.candidates ?? []) for (const item of target.criteria) {
            const label = document.createElement('label');
            const input = document.createElement('input');
            input.type = 'checkbox';
            input.value = JSON.stringify({ checkpoint: target.checkpoint, criterion: item.id });
            label.append(input, plan.targets.find(row => row.checkpoint === target.checkpoint)!.label + ' · ' + item.text);
            renewals.append(label);
          }
          renewalPlan = control.id + '/' + control.generation;
          renewals.hidden = false;
          rebuildBatch.textContent = 'Approve changed scope and rebuild';
          return;
        }
        if (!window.confirm([
          'Approve this new scope and invalidate private work from ' + plan.targets[plan.from].label + ' onward?',
          plan.version_name + ' · ' + plan.workspace_name,
          ...plan.targets.map(target => target.label + ' · ' + target.revision + ' · ' + target.binding),
          ...Array.from(renewals.querySelectorAll('input:checked'), input => input.parentElement!.textContent),
        ].join('\n'))) return;
        await submit({ action, ...control, deferrals: selected, fingerprint: plan.fingerprint, confirm_discard: true });
        renewals.hidden = true;
      } else if (action === 'start') {
        const milestoneMode = !milestoneOption.hidden && milestoneRun.checked;
        const privateBatch = milestoneMode || !privateOption.hidden && privateRun.checked;
        const mode = milestoneMode ? { milestone_mode: true } : {};
        const key = JSON.stringify([project.id, selection, milestoneMode]);
        if (privateBatch && deferralPlan !== key) {
          const plan = await submit<RunPreview>({ action: 'preview', ...selection, ...mode, deferrals: [] });
          if (owner !== generation || key !== JSON.stringify([current?.id,
            { version: versionId, workspace: runInfo?.workspace?.id, start: runStart.value, end: runEnd.value }, milestoneRun.checked])) return;
          for (const label of deferrals.querySelectorAll('label')) label.remove();
          for (const target of plan.candidates ?? []) for (const item of target.criteria) {
            const label = document.createElement('label');
            const input = document.createElement('input');
            input.type = 'checkbox';
            input.value = JSON.stringify({ checkpoint: target.checkpoint, criterion: item.id });
            label.append(input, plan.targets.find(row => row.checkpoint === target.checkpoint)!.label + ' · ' + item.text);
            deferrals.append(label);
          }
          if (!milestoneMode && !deferrals.querySelector('input')) throw new Error('Declare a deferrable personal criterion in the checkpoint definition using [Deferrable personal].');
          deferralPlan = key;
          deferrals.hidden = !deferrals.querySelector('input');
          if (!deferrals.hidden) return;
        }
        const selected = privateBatch ? Array.from(deferrals.querySelectorAll<HTMLInputElement>('input:checked'),
          input => JSON.parse(input.value) as { checkpoint: string; criterion: string }) : undefined;
        if (selected && !selected.length && !milestoneMode) throw new Error('Choose at least one approved criterion for deferral.');
        const scope = { ...selection, ...mode, ...(selected && { deferrals: selected }) };
        const plan = await submit<RunPreview>({ action: 'preview', ...scope });
        if (owner !== generation) return;
        if (plan.milestone_review_order && reviewedFingerprint !== plan.fingerprint) {
          reviewedFingerprint = plan.fingerprint;
          milestonePreview.replaceChildren(orderDetails(plan.milestone_review_order));
          milestonePreview.hidden = false;
          runSubmit.textContent = 'Approve development and Milestone REVIEW order';
          return;
        }
        if (!window.confirm([
          milestoneMode ? 'Approve private Milestone development for this range?' :
          privateBatch ? 'Approve private development with the selected personal deferrals?' :
            'Approve automatic development and technical acceptance for this range?',
          plan.version_name + ' · ' + plan.workspace_name,
          ...(plan.milestone_review_order ? ['Milestone REVIEW order ' + plan.milestone_review_order.hash] : []),
          ...plan.targets.map(target => target.label + (target.milestone_review ?
            (target.milestone_review.choice === 'skip' ? ' · Skip REVIEW' : ' · Run REVIEW') : '')),
          ...(selected ?? []).map(item => plan.candidates?.find(row => row.checkpoint === item.checkpoint)?.criteria.find(row => row.id === item.criterion)?.text),
          ...(plan.preflight?.warnings.length ? ['Preflight notes:', ...plan.preflight.warnings] : []),
        ].join('\n'))) return;
        await submit({ action, ...scope, id: crypto.randomUUID(), fingerprint: plan.fingerprint });
        clearDeferrals();
      } else if (action === 'correct_package') {
        const target = run!.batch?.package_correction;
        if (!target) return;
        const package_correction = { source_job: target.source_job, finding: correctionFinding.value,
          evidence: correctionEvidence.value, scope: correctionScope.value };
        if (![package_correction.finding, package_correction.evidence, package_correction.scope].every(value => value.trim()))
          throw new Error('Record the finding, evidence and correction scope.');
        if (!window.confirm(['Start one CODE correction of ' + target.package + ' in this private run?',
          target.label + ' · Blocked attempt ' + target.source_job, 'Halt reason · ' + target.detail,
          'The private batch, candidate and plan stay bound. The run continues only if the same package check passes.'].join('\n'))) return;
        await submit({ action, id: run!.id, generation: run!.generation, package_correction,
          ...(correctionNote.value.trim() && { prompt: correctionNote.value }) });
        correctionKey = '';
      } else if (action === 'confirm_finding') {
        await submit({ action, id: run!.id, generation: run!.generation, decision });
      } else if (action === 'defer_repeat') {
        const findings = [];
        for (const item of run!.batch?.milestone_repeat?.residuals ?? []) {
          const reason = window.prompt('Reason to defer ' + item.id);
          if (!reason?.trim()) return;
          findings.push({ finding: item.id, reason: reason.trim() });
        }
        await submit({ action, id: run!.id, generation: run!.generation, findings });
      } else {
        const selected = new Set(Array.from(evidencePanel.querySelectorAll<HTMLInputElement>('input:checked'), input => input.value));
        const items = run!.batch?.items.filter(item => selected.has(item.binding)).map(({ operation, criterion, binding }) =>
          ({ operation, criterion, binding }));
        if (['approve','reject'].includes(action) && !items?.length) throw new Error('Select at least one personal criterion.');
        const prompts = { approve: 'Personally confirm the selected criteria for these snapshots?',
          reject: 'Reject these snapshots and invalidate from the earliest rejected or inconsistent checkpoint onward?',
          recover: 'Invalidate and rebuild from the first inconsistent private ref at ' +
            (run!.targets[run!.batch?.recovery_from ?? 0]?.label ?? 'Fixes') + '? Existing refs will remain untouched.',
          discard: 'Discard all current private candidates?',
          integrate: 'Authorize Git integration of the fully accepted private chain?' };
        if (action in prompts && !window.confirm(prompts[action as keyof typeof prompts])) return;
        await submit({ action, id: run!.id, generation: run!.generation,
          ...(['approve','reject'].includes(action) && { items }),
          ...(['reject','discard','recover'].includes(action) && { confirm_discard: true }) });
      }
    } catch (error) {
      if (owner === generation) {
        if (action === 'rebuild') renewalPlan = '';
        runError.textContent = (error as Error).message;
      }
    } finally {
      runSubmitting = false;
      if (owner === generation) {
        void loadRun(project);
        void refreshRoadmap();
      }
    }
  }
  runForm.onsubmit = event => { event.preventDefault(); void runAction('start'); };
  runPause.onclick = () => void runAction('pause');
  runResume.onclick = () => void runAction('resume');
  runStop.onclick = () => void runAction('stop');
  approveBatch.onclick = () => void runAction('approve');
  rejectBatch.onclick = () => void runAction('reject');
  integrateBatch.onclick = () => void runAction('integrate');
  discardBatch.onclick = () => void runAction('discard');
  rebuildBatch.onclick = () => void runAction('rebuild');
  recoverBatch.onclick = () => void runAction('recover');
  correctPackage.onclick = () => void runAction('correct_package');

  const protection = sidebar.querySelector<HTMLElement>('#weekly-protection')!;
  const source = sidebar.querySelector<HTMLSelectElement>('#weekly-source')!;
  const quotaStatus = sidebar.querySelector<HTMLElement>('#weekly-status')!;
  type Guard = { routing?: boolean; source: string | null; sources: { id: string; name: string; hostname: string }[];
    measurement: ReturnType<typeof import('./quota.js').weeklyReserve> | null; pause: string | null };
  let sourceOptions = '';
  function renderProtection(guard?: Guard) {
    protection.hidden = !guard;
    if (!guard) return;
    const options = guard.sources.map(s => [s.name + ' · ' + s.hostname, s.id]);
    if (guard.source && !options.some(([, id]) => id === guard.source)) options.push(['Unavailable source', guard.source]);
    const key = JSON.stringify(options);
    if (key !== sourceOptions) {
      source.replaceChildren(new Option('Off', ''), ...options.map(([name, id]) => new Option(name, id)));
      sourceOptions = key;
    }
    source.value = guard.source ?? '';
    source.disabled = locked || !!guard.routing;
    const m = guard.measurement;
    const fmt = (n: number) => n.toLocaleString(undefined, { maximumFractionDigits: 2 });
    const details = [];
    if (guard.routing) details.push('Provider policy active · See Project AI defaults for each role and quota.');
    if (guard.pause) details.push('Auto-Workflow paused · ' + guard.pause);
    if (m) {
      if (m.remaining === null || m.difference === null) {
        details.push('Weekly quota unknown · fixed reserve ' + fmt(m.reserve) + '%');
      } else {
        const difference = m.difference;
        const direction = difference > 0 ? 'above' : 'below';
        const delta = difference === 0 ? '0 pp'
          : (Math.abs(difference) < 0.01 ? '<' + fmt(0.01) : fmt(Math.abs(difference))) + ' pp ' + direction;
        details.push(fmt(m.remaining) + '% left · fixed reserve ' + fmt(m.reserve) + '% · difference ' + delta);
      }
      if (m.reason && m.reason !== guard.pause) details.push(m.reason);
    }
    quotaStatus.textContent = details.join(' · ');
  }
  source.onchange = () => {
    if (current && !locked) void syncWorkflow(current, source.value || null);
  };
  const autoRelease = document.querySelector<HTMLInputElement>('#auto-release')!;
  const budget = sidebar.querySelector<HTMLDetailsElement>('#token-budget')!;
  const usageData = sidebar.querySelector<HTMLElement>('#usage-data')!;
  const usageMessage = sidebar.querySelector<HTMLElement>('#usage-message')!;
  const download = sidebar.querySelector<HTMLButtonElement>('#usage-export')!;
  const refreshStats = sidebar.querySelector<HTMLButtonElement>('#usage-refresh')!;
  let usageRequest = 0;
  async function showUsage(change?: { milestone: string | null; limit: number | null }) {
    const project = current;
    if (!project || !budget.open) return;
    const token = ++usageRequest;
    usageMessage.textContent = change ? 'Saving…' : 'Loading…';
    usageData.replaceChildren();
    refreshStats.disabled = download.disabled = true;
    try {
      if (change) {
        await request(project, '/usage', { method: 'PUT', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(change) });
        if (usageRequest !== token) return;
        await syncWorkflow(project);
      }
      const report = await request<Awaited<ReturnType<typeof import('./usage.js').usageReport>>>(project, '/usage');
      if (usageRequest !== token) return;
      const stats = report.project;
      const line = (text: string) => {
        const p = document.createElement('p');
        p.textContent = text;
        usageData.append(p);
      };
      usageMessage.textContent = (change ? 'Saved · ' : '') + new Date(report.at).toLocaleString();
      line('Known tokens ' + (stats.known ?? 'unknown') + ' · ' + stats.incomplete + ' incomplete jobs');
      line('Measured for jobs ' + (stats.measured_known ?? 'unknown') +
        ' · Session-only growth ' + (stats.session_only_known ?? 'unknown') +
        ' · Measurement gaps ' + stats.measurement_gaps + '. Raw tokens do not measure weekly quota.');
      line(['input_tokens', 'cached_input_tokens', 'output_tokens', 'reasoning_output_tokens', 'cache_write_input_tokens']
        .map(k => k.replaceAll('_', ' ') + ' ' + (stats.tokens[k] ?? 'unknown') +
          (stats.unallocated[k] ? ' (' + stats.unallocated[k] + ' without exact job allocation)' : '') +
          (stats.samples[k] && stats.samples[k] < stats.jobs ? ' (' + stats.samples[k] + '/' + stats.jobs + ' jobs)' : '')).join(' · '));
      line(stats.code + ' CODE incl. ' + stats.children + ' children · ' + stats.reviews + ' REVIEW · First pass ' +
        (stats.first_pass_rate === null ? 'unknown' : percent.format(stats.first_pass_rate)) +
        ' · Manual criteria ' + stats.manual_decisions + ' · Manual starts ' + stats.manual_starts);
      const breakdown = document.createElement('details');
      const heading = document.createElement('summary');
      heading.textContent = 'Checkpoints and profiles';
      breakdown.append(heading);
      const evidenceLabels = { observed: 'Observed', resolved: 'Resolved', mixed: 'Mixed', partial: 'Partial', unknown: 'Unknown' };
      for (const item of [...report.checkpoint_versions, ...report.profiles]) {
        const name = 'checkpoint' in item
          ? 'M' + item.milestone_number + '.' + item.checkpoint_number + ' · Version ' + item.version + ' · ' +
            statusLabels[item.status as keyof typeof statusLabels]
          : [evidenceLabels[item.evidence], item.model, item.reasoning_effort, item.strategy].filter(Boolean).join(' · ');
        const detailCounters = Object.entries(item.tokens)
          .filter(([key]) => !['input_tokens', 'output_tokens', 'cached_input_tokens', 'total_tokens'].includes(key))
          .map(([key, value]) => ' · ' + key.replaceAll('_', ' ') + ' ' + value).join('');
        const row = document.createElement('p');
        row.textContent = name + ' · ' + (item.known ?? 'unknown') + ' measured tokens · ' +
          item.code + ' CODE incl. ' + item.children + ' children · ' + item.reviews + ' REVIEW · ' +
          item.retries + ' retries · ' + item.jobs + ' jobs · ' +
          (item.duration_ms === null ? 'unknown duration' : Math.round(item.duration_ms / 1000) + ' s') +
          (item.timed < item.jobs ? ' (' + item.timed + '/' + item.jobs + ' jobs timed)' : '') +
          ' · input ' + (item.tokens.input_tokens ?? 'unknown') + ' · output ' + (item.tokens.output_tokens ?? 'unknown') +
          ' · cached input ' + (item.tokens.cached_input_tokens ?? 'unknown') +
          (item.cache.samples ? ' · ' + item.cache.cached + ' cached / ' + item.cache.uncached +
            ' uncached input (' + item.cache.samples + '/' + item.jobs + ' paired)' : '') +
          detailCounters +
          (item.incomplete ? ' · partial (' + item.incomplete + ' incomplete jobs)' : '') +
          (item.measurement_gaps ? ' · measurement gaps ' + item.measurement_gaps : '');
        breakdown.append(row);
      }
      usageData.append(breakdown);
      for (const scope of report.scopes) {
        const name = scope.milestone ? 'M' + scope.number : 'Project';
        const form = document.createElement('form');
        form.className = 'project-controls';
        const label = document.createElement('label');
        label.textContent = name + ' · ' + (scope.used ?? 'unknown') + ' used' + (scope.reached ? ' · Target reached' : '') +
          (scope.history_lost ? ' · Token history incomplete' : '');
        const input = document.createElement('input');
        input.type = 'number';
        input.min = '1';
        input.max = String(Number.MAX_SAFE_INTEGER);
        input.placeholder = 'No target';
        input.setAttribute('aria-label', name + ' token target');
        input.value = scope.limit?.toString() ?? '';
        const save = document.createElement('button');
        save.textContent = 'Save ' + name + ' target';
        input.disabled = save.disabled = locked;
        label.append(input);
        form.append(label, save);
        form.onsubmit = event => {
          event.preventDefault();
          if (!locked && current === project) void showUsage({ milestone: scope.milestone, limit: input.valueAsNumber || null });
        };
        usageData.append(form);
      }
      for (const event of report.budget_history.slice().reverse()) {
        if (event.event === 'stop') for (const scope of event.scopes) {
          line(new Date(event.at).toLocaleString() + ' · Historical Auto-Workflow stop · ' +
            (scope.milestone ? 'M' + scope.number : 'Project') + ' ' + (scope.used ?? 'unknown') + ' / ' + scope.limit +
            (scope.history_lost ? ' · Token history incomplete' : ''));
        }
      }
      download.disabled = false;
      download.onclick = () => {
        const link = document.createElement('a');
        link.href = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }));
        link.download = 'usage-' + project.id + '.json';
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 1000);
      };
    } catch (error) {
      if (token === usageRequest) usageMessage.textContent = (error as Error).message;
    } finally {
      if (token === usageRequest) refreshStats.disabled = false;
    }
  }
  budget.ontoggle = () => { if (budget.open) void showUsage(); };
  refreshStats.onclick = () => void showUsage();
  const retryPanel = sidebar.querySelector<HTMLElement>('#retry-panel')!;
  const retryLimit = sidebar.querySelector<HTMLInputElement>('#retry-limit')!;
  const saveRetries = sidebar.querySelector<HTMLButtonElement>('#save-retries')!;
  const retryMessage = sidebar.querySelector<HTMLElement>('#retry-message')!;
  const pauses = sidebar.querySelector<HTMLElement>('#workflow-pauses')!;
  const retryHistory = sidebar.querySelector<HTMLElement>('#retry-history')!;
  let savedLimit: number | undefined;
  let renderedRetries = '';
  let retryPending = false;
  async function changeRetries(project: Project, fields: object) {
    if (locked || retryPending || current !== project) return;
    const owner = project;
    retryPending = true;
    retryMessage.textContent = '';
    try {
      await request(project, '/auto-workflow', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(fields),
      });
      if (current === owner) {
        savedLimit = undefined;
        retryMessage.textContent = 'resume' in fields ? 'Workflow continuation requested.' : 'Retry limit saved.';
      }
    } catch (error) {
      if (current === owner) retryMessage.textContent = (error as Error).message;
    } finally {
      if (current === owner) {
        retryPending = false;
        void syncWorkflow(project);
      }
    }
  }
  saveRetries.onclick = () => {
    if (current && retryLimit.reportValidity()) void changeRetries(current, { automatic_code_retries: retryLimit.valueAsNumber });
  };
  type RetryStatus = Awaited<ReturnType<typeof import('./code-retries.js').retryStatus>>;
  function renderWorkflow(project: Project, result: Partial<RetryStatus>) {
    retryPanel.hidden = result.automatic_code_retries === undefined;
    if (retryPanel.hidden) return;
    if (savedLimit === undefined || retryLimit.value === String(savedLimit)) retryLimit.value = String(result.automatic_code_retries);
    savedLimit = result.automatic_code_retries;
    retryLimit.disabled = saveRetries.disabled = locked;
    sidebar.querySelector('#workflow-state')!.textContent = result.state + ' · Retry limit ' + savedLimit;
    // Preserve focus on Resume across unchanged live refreshes.
    const key = JSON.stringify([project.id, locked, result.revisions]);
    if (renderedRetries === key) return;
    renderedRetries = key;
    pauses.replaceChildren();
    retryHistory.replaceChildren();
    for (const item of result.revisions ?? []) {
      const row = document.createElement('div');
      row.textContent = item.label + ' · ' + item.used + ' used · ' + item.remaining + ' remaining';
      if (item.reason) {
        row.append(' · ' + item.reason + ' ' + item.next);
        if (item.resume && !locked) {
          const button = document.createElement('button');
          button.type = 'button';
          button.textContent = 'Resume Auto-Workflow';
          button.onclick = () => void changeRetries(project, { revision_id: item.revision, resume: item.resume });
          row.append(button);
        }
      }
      (item.active || item.reason ? pauses : retryHistory).append(row);
    }
  }
  let workflowRequest = 0;
  let switching = false;
  let readingWorkflow = false;
  let enabled: boolean | null = null;
  async function syncWorkflow(project: Project, change?: boolean | string | null) {
    if (switching || (readingWorkflow && change === undefined)) return;
    const token = ++workflowRequest;
    readingWorkflow = change === undefined;
    if (!readingWorkflow) switching = source.disabled = workflow.disabled = true;
    try {
      if (change !== undefined) await request(project, '/auto-workflow', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(typeof change === 'boolean' ? { enabled: change } : { quota_source: change }),
      });
      const result = await request<Partial<RetryStatus> & { enabled: boolean | null; metering?: boolean; quota?: Guard }>(project, '/auto-workflow', { signal: AbortSignal.timeout(4500) });
      if (token !== workflowRequest) return;
      renderProtection(result.quota);
      renderWorkflow(project, result);
      enabled = result.enabled;
      workflow.hidden = enabled === null;
      workflow.textContent = 'Auto-Workflow · ' + (enabled ? 'Enabled' : 'Disabled');
      workflow.setAttribute('aria-pressed', String(enabled));
      if (result.metering !== undefined) budget.hidden = !result.metering;
      workflowError.textContent = '';
      autoRelease.parentElement!.hidden = enabled === null;
      hint.textContent = enabled === false ? 'Auto-Workflow disabled. Accept the checkpoint manually.'
        : 'Automatic checkpoint acceptance requires verified criteria and no REVIEW blockers.';
    } catch (error) {
      if (token !== workflowRequest) return;
      source.disabled = true;
      quotaStatus.textContent = 'Weekly quota unavailable.';
      workflowError.textContent = (error as Error).message;
      workflow.removeAttribute('aria-pressed');
      workflow.textContent = 'Auto-Workflow · Retry';
      enabled = null;
    } finally {
      if (token === workflowRequest) {
        readingWorkflow = false;
        switching = false;
        workflow.disabled = locked;
      }
    }
  }
  workflow.onclick = () => {
    if (current && !locked) void syncWorkflow(current, enabled === null ? undefined : !enabled);
  };
  const treeMessage = document.querySelector<HTMLElement>('#roadmap-tree-message')!;
  const retry = document.querySelector<HTMLButtonElement>('#roadmap-retry')!;
  const panel = document.querySelector<HTMLElement>('#roadmap-panel')!;
  const content = panel.querySelector<HTMLElement>('#roadmap-content')!;
  const heading = panel.querySelector<HTMLElement>('#roadmap-heading')!;
  const metadata = panel.querySelector<HTMLElement>('#roadmap-revision-label')!;
  const updateFixes = fixesConsolidationEditor(panel.querySelector<HTMLElement>('#checkpoint-fixes')!);
  const revisionMessage = panel.querySelector<HTMLElement>('#checkpoint-refresh-message')!;
  const filter = sidebar.querySelector<HTMLSelectElement>('#roadmap-version')!;
  const view = sidebar.querySelector<HTMLSelectElement>('#roadmap-view')!;
  const newVersion = sidebar.querySelector<HTMLButtonElement>('#product-version-new')!;
  const versionForm = sidebar.querySelector<HTMLFormElement>('#product-version-form')!;
  const versionName = versionForm.querySelector<HTMLInputElement>('#version-name')!;
  const versionMessage = sidebar.querySelector<HTMLElement>('#product-version-message')!;
  const productRelease = sidebar.querySelector<HTMLElement>('#product-release')!;
  const productReleaseStatus = sidebar.querySelector<HTMLElement>('#product-release-status')!;
  const productReleaseAction = sidebar.querySelector<HTMLButtonElement>('#product-release-action')!;
  const productReleaseNotes = sidebar.querySelector<HTMLDetailsElement>('#product-release-notes')!;
  const mode = panel.querySelector<HTMLElement>('#roadmap-mode')!;
  const message = panel.querySelector<HTMLElement>('#roadmap-message')!;
  const form = panel.querySelector<HTMLFormElement>('form')!;
  const detailsTab = form.querySelector<HTMLButtonElement>('#definition-tab')!;
  const reviewTab = form.querySelector<HTMLButtonElement>('#review-tab')!;
  const details = form.querySelector<HTMLFieldSetElement>('#definition-panel')!;
  const review = form.querySelector<HTMLFieldSetElement>('#review-panel')!;
  const jobsTab = form.querySelector<HTMLButtonElement>('#jobs-tab')!;
  const jobsPanel = form.querySelector<HTMLElement>('#jobs-panel')!;
  const jobs = mountJobs(jobsPanel, () => updateCodeTree());
  const actions = form.querySelector<HTMLElement>('#roadmap-actions')!;
  const historyTab = form.querySelector<HTMLButtonElement>('#history-tab')!;
  const history = form.querySelector<HTMLElement>('#history-panel')!;
  const historyPicker = form.querySelector<HTMLSelectElement>('#history-revision')!;
  const historyOpen = form.querySelector<HTMLButtonElement>('#history-open')!;
  const historyCurrent = form.querySelector<HTMLButtonElement>('#history-current')!;
  const historyMessage = form.querySelector<HTMLElement>('#history-message')!;
  const addCheckpointVersion = form.querySelector<HTMLButtonElement>('#checkpoint-version-new')!;
  const checkpointFields = form.querySelector<HTMLElement>('#checkpoint-fields')!;
  const draftVersion = form.querySelector<HTMLSelectElement>('#checkpoint-product-version')!;
  const draftVersionLabel = form.querySelector<HTMLLabelElement>('#checkpoint-product-version-label')!;
  const milestoneFields = form.querySelector<HTMLElement>('#milestone-fields')!;
  const number = form.querySelector<HTMLInputElement>('#roadmap-number')!;
  const numberHint = form.querySelector<HTMLElement>('#roadmap-number-hint')!;
  const title = form.querySelector<HTMLInputElement>('#roadmap-title')!;
  const description = form.querySelector<HTMLTextAreaElement>('#milestone-description')!;
  const save = form.querySelector<HTMLButtonElement>('#roadmap-save')!;
  const developmentDialog = document.querySelector<HTMLDialogElement>('#development-preview-dialog')!;
  const developmentBase = developmentDialog.querySelector<HTMLInputElement>('#development-base')!;
  const developmentLoad = developmentDialog.querySelector<HTMLButtonElement>('#development-load-preview')!;
  const developmentPreview = developmentDialog.querySelector<HTMLElement>('#development-preview')!;
  const developmentConfirm = developmentDialog.querySelector<HTMLButtonElement>('#development-confirm')!;
  const developmentError = developmentDialog.querySelector<HTMLElement>('#development-preview-error')!;
  type DevelopmentPreview = Awaited<ReturnType<typeof previewCheckpointDevelopment>>;
  let developmentApproval: DevelopmentPreview | undefined;
  let previewRequest = 0;
  function planTarget(target: { revision_id: string }) {
    const project = current;
    const item = selection;
    const checkpoint = record;
    if (!project || !item?.id || !checkpoint || !('revision_id' in checkpoint) || checkpoint.revision_id !== target.revision_id ||
        !checkpoint.editable || historicalRevision || locked || busy)
      throw new Error('Open the current concept to edit its plan.');
    if (hasDefinitionDraft(checkpoint)) throw new Error('Save the checkpoint definition before continuing with its plan.');
    return { project, item, checkpoint };
  }
  const planEditor = checkpointPlanEditor(form, async (plan, target) => {
    const { project, item, checkpoint } = planTarget(target);
    const saved = await request<NonNullable<Checkpoint['planning']>>(project, itemPath(item) + '/plan', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...target, plan }),
    });
    if (current === project && selection === item && record && 'revision_id' in record && record.revision_id === checkpoint.revision_id)
      record = { ...record, planning: saved };
    return saved;
  }, async (target, job_id) => {
    const { project, item } = planTarget(target);
    return request<Awaited<ReturnType<typeof import('./roadmap.js').checkpointPlanProposal>>>(
      project, itemPath(item) + '/plan-proposal', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...target, action: job_id ? 'load' : 'request', job_id }),
      });
  });
  const planProgress = checkpointProgress(form, id => {
    openTabContent(jobsTab);
    jobs.open(id);
  }, () => openTabContent(reviewTab));
  const release = form.querySelector<HTMLButtonElement>('#checkpoint-release')!;
  const discard = form.querySelector<HTMLButtonElement>('#checkpoint-discard')!;
  const setAside = form.querySelector<HTMLButtonElement>('#checkpoint-set-aside')!;
  const reactivate = form.querySelector<HTMLButtonElement>('#checkpoint-reactivate')!;
  const move = form.querySelector<HTMLButtonElement>('#roadmap-move')!;
  const moveDialog = panel.querySelector<HTMLDialogElement>('#roadmap-move-dialog')!;
  const moveForm = moveDialog.querySelector<HTMLFormElement>('form')!;
  const moveProject = moveForm.querySelector<HTMLSelectElement>('#roadmap-move-project')!;
  const moveVersion = moveForm.querySelector<HTMLSelectElement>('#roadmap-move-version')!;
  const moveMilestone = moveForm.querySelector<HTMLSelectElement>('#roadmap-move-milestone')!;
  const movePreview = moveForm.querySelector<HTMLElement>('#roadmap-move-preview')!;
  const moveError = moveForm.querySelector<HTMLElement>('#roadmap-move-error')!;
  const moveCancel = moveForm.querySelector<HTMLButtonElement>('#roadmap-move-cancel')!;
  const moveConfirm = moveForm.querySelector<HTMLButtonElement>('#roadmap-move-confirm')!;
  let canMove = false;
  let movePending = false;
  let moveEpoch = 0;
  let moveToken: string | undefined;
  type MovePreview = { source: string; target: string; version: string; before: string; after: string;
    checkpoints: { number: number; title: string }[] };
  const resume = form.querySelector<HTMLButtonElement>('#checkpoint-resume')!;
  const acceptancePanel = form.querySelector<HTMLElement>('#checkpoint-acceptance')!;
  const acceptanceStatus = form.querySelector<HTMLElement>('#acceptance-status')!;
  const acceptanceTest = form.querySelector<HTMLElement>('#acceptance-test')!;
  const acceptanceInstructions = form.querySelector<HTMLElement>('#acceptance-instructions')!;
  const acceptanceNote = form.querySelector<HTMLTextAreaElement>('#acceptance-note')!;
  const fitNote = growWithContent(acceptanceNote);
  const reviewCandidate = review.querySelector<HTMLElement>('#review-candidate')!;
  const accept = form.querySelector<HTMLButtonElement>('#checkpoint-accept')!;
  const acceptanceDialog = panel.querySelector<HTMLDialogElement>('#acceptance-dialog')!;
  const acceptanceProgress = acceptanceDialog.querySelector<HTMLElement>('#acceptance-progress')!;
  const proceed = acceptanceDialog.querySelector<HTMLButtonElement>('#acceptance-continue')!;
  let dialogProof: Acceptance | null = null;
  let acceptance: Acceptance | null = null;
  let retryInspection = false;
  let changedCandidate = false;
  const acceptancePending = ['inspect_queued', 'inspecting', 'apply_queued', 'applying'];
  const acceptanceApplying = ['apply_queued', 'applying', 'blocked'];
  const restartDialog = panel.querySelector<HTMLDialogElement>('#revision-restart-dialog')!;
  const restartForm = restartDialog.querySelector<HTMLFormElement>('form')!;
  const restartHeading = restartForm.querySelector<HTMLElement>('#revision-restart-heading')!;
  const restartConfirm = restartForm.querySelector<HTMLButtonElement>('#revision-restart-confirm')!;
  let settingAside = false;
  let restartRevision = '';
  const restartReason = restartForm.querySelector<HTMLTextAreaElement>('#revision-discard-reason')!;
  const restartDefinition = restartForm.querySelector<HTMLFieldSetElement>('#revision-new-definition')!;
  const acceptanceError = form.querySelector<HTMLElement>('#acceptance-error')!;
  const productReleaseError = sidebar.querySelector<HTMLElement>('#product-release-error')!;
  const restartMessage = restartForm.querySelector<HTMLElement>('#revision-restart-message')!;
  let currentGit: GitOperation | undefined;
  const gitStatus = panel.querySelector<HTMLElement>('#checkpoint-git-status')!;
  const gitLabels = {
    queued: 'Git operation queued',
    dispatched: 'Git operation dispatched · outcome unconfirmed; further releases blocked',
    succeeded: 'Git worktree ready',
    failed: 'Git preflight failed',
    unclear: 'Git outcome unclear · further releases blocked',
  };
  const addCheckpoint = form.querySelector<HTMLButtonElement>('#checkpoint-new')!;

  function definitionFields(prefix: string, container: (key: string) => HTMLElement, required = false) {
    return Object.entries(definitionLabels).map(([key, label]) => {
      const field = document.createElement('textarea');
      field.id = prefix + key;
      field.rows = 3;
      field.spellcheck = false;
      field.required = required && key !== 'review_instructions' && key !== 'advisory_visual_review';
      const caption = document.createElement('label');
      caption.htmlFor = field.id;
      caption.textContent = label;
      container(key).append(caption, field);
      if (key === 'advisory_visual_review') {
        const help = document.createElement('small');
        help.id = field.id + '-help';
        help.textContent = 'Enter a question to request advisory feedback on subjective appearance. Put mandatory checks in Acceptance criteria.';
        field.setAttribute('aria-describedby', help.id);
        container(key).append(help);
      }
      return { key: key as keyof typeof definitionLabels, field };
    });
  }

  const instructions = review.querySelector<HTMLDetailsElement>('#review-instructions')!;
  const technical = review.querySelector<HTMLDetailsElement>('#review-technical')!;
  const identity = review.querySelector<HTMLElement>('#review-identity')!;
  const definitionControls = definitionFields('checkpoint-', key => key === 'review_instructions' ? instructions : checkpointFields);
  const definitionViews = [description, ...definitionControls.map(({ field }) => field)].map(definitionView);
  const restartFields = document.createElement('div');
  const restartControls = definitionFields('revision-new-', () => restartFields, true);

  let collapsed = new Set<string>();
  let current: Project | undefined;
  let branches: RoadmapBranch[] = [];
  let selection: Selection | undefined;
  let record: Milestone | Checkpoint | undefined;
  let versions: ProductVersion[] = [];
  let versionId = '';
  let changesOnly = false;
  let releaseTimer: ReturnType<typeof setTimeout> | undefined;
  let releaseSubmitting = false;
  let releaseFocus = '';
  let historicalRevision = '';
  let loaded = false;
  let generation = 0;
  let openingItemPath = '';
  let failedItemPath = '';
  let locked = true;
  let busy = false;
  let roadmapRefresh: AbortController | undefined;
  const codeLists = new Map<string, { list: HTMLUListElement; toggle: HTMLButtonElement; item: Selection }>();

  const planner = mountRoadmapPlanner(
    () => current && loaded && !busy ? { project: current, branches, versionId, selection } : undefined,
    request,
    (milestone, checkpoint, revision) => void select(checkpoint
      ? { kind: 'checkpoint', id: checkpoint, milestoneId: milestone }
      : { kind: 'milestone', id: milestone }, '', true, revision),
    openTab,
  );

  const tooltip = document.createElement('div');
  tooltip.className = 'roadmap-tooltip';
  tooltip.popover = 'manual';
  tooltip.setAttribute('aria-hidden', 'true');
  document.body.append(tooltip);
  let tooltipEntry: HTMLButtonElement | undefined;
  let hoverTimer: number | undefined;

  function showTooltip(entry: HTMLButtonElement): void {
    window.clearTimeout(hoverTimer);
    tooltipEntry = entry;
    tooltip.textContent = entry.dataset.statusTooltip ?? entry.getAttribute('aria-label');
    tooltip.showPopover();
    positionTooltip(entry.getBoundingClientRect());
  }

  function positionTooltip(anchor: DOMRect): void {
    const { width, height } = tooltip.getBoundingClientRect();
    tooltip.style.left = Math.max(4, Math.min(anchor.left, window.innerWidth - width - 4)) + 'px';
    tooltip.style.top = Math.max(4, anchor.bottom + height <= window.innerHeight - 4 ? anchor.bottom : anchor.top - height) + 'px';
  }

  function hideTooltip(): void {
    window.clearTimeout(hoverTimer);
    tooltipEntry = undefined;
    tooltip.hidePopover();
  }

  tree.addEventListener('pointerover', (event) => {
    const entry = (event.target as Element).closest<HTMLButtonElement>('.roadmap-entry');
    if (!entry || entry === tooltipEntry || entry.contains(event.relatedTarget as Node | null)) return;
    window.clearTimeout(hoverTimer);
    hoverTimer = window.setTimeout(() => {
      if (entry.matches(':hover')) showTooltip(entry);
    }, 300);
  });
  tree.addEventListener('pointerout', (event) => {
    const entry = (event.target as Element).closest<HTMLButtonElement>('.roadmap-entry');
    if (!entry || entry.contains(event.relatedTarget as Node | null)) return;
    window.clearTimeout(hoverTimer);
    if (entry === tooltipEntry && !entry.matches(':focus-visible')) hideTooltip();
  });
  tree.addEventListener('focusin', (event) => {
    const entry = event.target as HTMLButtonElement;
    if (entry.matches('.roadmap-entry:focus-visible')) showTooltip(entry);
  });
  tree.addEventListener('focusout', (event) => {
    if (event.target === tooltipEntry && !tooltipEntry.matches(':hover')) hideTooltip();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') hideTooltip();
  });
  function repositionTooltip(): void {
    if (!tooltipEntry) return;
    if (!tooltipEntry.matches(':focus-visible, :hover')) return hideTooltip();
    const anchor = tooltipEntry.getBoundingClientRect();
    const viewport = sidebarViewport.getBoundingClientRect();
    if (anchor.bottom > viewport.top && anchor.top < viewport.bottom) positionTooltip(anchor);
    else hideTooltip();
  }
  window.addEventListener('resize', repositionTooltip);
  sidebarViewport.addEventListener('scroll', repositionTooltip);

  const tabs = [detailsTab, jobsTab, reviewTab, historyTab];
  const reviewJob = review.querySelector<HTMLSelectElement>('#review-job')!;
  const evidence = review.querySelector<HTMLElement>('#review-evidence')!;
  let reviewRequest: AbortController | undefined;
  const criterionStatus = review.querySelector<HTMLElement>('#criterion-status')!;
  const criterionError = review.querySelector<HTMLElement>('#criterion-error')!;
  const decisions = review.querySelector<HTMLElement>('#criterion-decisions')!;
  const decisionRows = review.querySelector<HTMLElement>('#criterion-rows')!;
  const currentAcceptance = 'current-acceptance';
  let reviewList: ReviewList | undefined;
  let latestEvidence: ReviewList['review'];
  let submittingCriterion: string | undefined;
  let reviewUnavailable = false;
  const counts = document.createElement('strong');
  const checkMessage = document.createElement('span');
  const hint = document.createElement('small');
  hint.textContent = 'Automatic checkpoint acceptance requires verified criteria and no REVIEW blockers.';
  criterionStatus.append(counts, checkMessage, hint);
  const historyDetails = document.createElement('details');
  const historyTitle = document.createElement('summary');
  historyTitle.textContent = 'Decision history';
  historyDetails.append(historyTitle);

  const retryCandidate = document.createElement('button');
  retryCandidate.type = 'button';
  retryCandidate.textContent = 'Retry candidate check';
  retryCandidate.addEventListener('click', retryCheck);
  criterionStatus.append(retryCandidate);

  function retryCheck() {
    if (busy || accept.hidden || (reviewReadOnly() && !recheckingDecision(reviewList)) ||
        acceptance?.state !== 'inspect_failed') return;
    if (currentGit?.inspection_pause) return void replacePausedInspection(currentGit.inspection_pause);
    if (retryInspection) return;
    retryInspection = true;
    updateDecisions();
    void refreshRoadmap();
  }

  function write(node: HTMLElement, value: string) {
    if (node.textContent !== value) node.textContent = value;
  }

  function createCriterion(id: string, text: string) {
    const entry = document.createElement('div');
    entry.className = 'review-row criterion-row';
    entry.dataset.criterion = id;
    const status = document.createElement('span');
    const content = document.createElement('div');
    const title = document.createElement('strong');
    title.title = id;
    title.textContent = text;
    const button = document.createElement('button');
    button.type = 'button';
    button.title = id;
    button.addEventListener('click', () => {
      if (busy || button.getAttribute('aria-disabled') === 'true' || accept.hidden) return;
      if (acceptance?.state === 'inspect_failed') retryCheck();
      else if (acceptance?.state === 'ready' && !reviewReadOnly()) void submitAcceptance(acceptance, id);
    });
    content.append(title);
    entry.append(status, content, button);
    return { entry, status, button };
  }

  const rows = new Map<string, ReturnType<typeof createCriterion>>();
  const validity = document.createElement('div');
  validity.className = 'review-validity';
  const validityLabel = document.createElement('strong');
  const reason = document.createElement('span');
  validity.append(validityLabel, reason);
  const serviceEvidence = document.createElement('div');
  const testEvidence = document.createElement('div');
  const introduction = document.createElement('div');
  const criteriaRows = document.createElement('div');
  const findings = document.createElement('div');
  const raw = document.createElement('details');
  const rawTitle = document.createElement('summary');
  rawTitle.textContent = 'Raw review';
  const rawText = document.createElement('pre');
  raw.append(rawTitle);
  const showRaw = jsonDisplay(rawText, raw);
  raw.append(rawText);
  evidence.append(validity, testEvidence, serviceEvidence, introduction, criteriaRows, findings);

  function resetReviews() {
    reviewRequest?.abort();
    reviewRequest = undefined;
    reviewList = undefined;
    latestEvidence = null;
    reviewUnavailable = false;
    rows.clear();
    criteriaRows.replaceChildren();
    decisionRows.replaceChildren();
    decisions.hidden = true;
    historyDetails.open = raw.open = technical.open = false;
    historyDetails.remove();
    raw.remove();
    historyDetails.replaceChildren(historyTitle);
    historyDetails.hidden = criterionStatus.hidden = true;
    criterionError.textContent = '';
    identity.replaceChildren();
    reviewJob.replaceChildren();
    reviewJob.hidden = evidence.hidden = true;
  }

  function reviewReadOnly(): boolean {
    if (review.hidden) return false;
    if (!reviewList || reviewUnavailable) return true;
    if (reviewJob.value === currentAcceptance) return false;
    const item = reviewList.review;
    return !!item && (item.id !== reviewList.jobs[0]?.id || item.status === 'stale' || acceptance?.state === 'stale' ||
      (item.status === 'valid' && !!item.report?.pass?.historical));
  }

  function recheckingDecision(list: ReviewList | undefined): boolean {
    const item = list?.review;
    const progress = acceptance?.criterion_state;
    const snapshot = progress?.snapshot;
    return !!item && !reviewUnavailable && item.id === list?.jobs[0]?.id && item.id === progress?.review?.job &&
      !!snapshot && snapshot.hash === item.report?.snapshot.hash && snapshot.head + ':' + snapshot.tree === item.candidate &&
      !!(submittingCriterion || progress.pending) &&
      (acceptance?.state !== 'ready' || !!submittingCriterion);
  }

  function updateDecisions() {
    updateAcceptButton();
    if (!reviewList) return;
    const checked = acceptance;
    const progress = checked?.criterion_state;
    const editable = !reviewReadOnly();
    const rechecking = recheckingDecision(reviewList);
    const showActions = editable || rechecking;
    validity.classList.toggle('bound-review', !!reviewList.review?.report && !!checked?.criteria_enabled);
    const state = checked?.state;
    const pending = progress?.pending?.criterion;
    const failed = state === 'inspect_failed';
    const checking = state === 'inspect_queued' || state === 'inspecting';
    const whole = state === 'completed' && !progress?.automatic;
    const manual = new Set(progress?.manual);
    const legacyPass = new Set(!progress && checked?.state === 'ready' && latestEvidence?.id === reviewList.jobs[0]?.id &&
      latestEvidence?.status === 'valid' && latestEvidence.candidate === checked.candidate_head + ':' + checked.candidate_tree
      ? latestEvidence.data?.criteria.filter(row => row.verdict === 'PASS').map(row => row.id) : []);
    let accepted = 0;
    for (const [id, { status, button }] of rows) {
      button.hidden = !showActions || (accept.hidden && !whole && !progress?.automatic);
      const result = progress?.verdicts?.[id];
      const automatic = result === 'PASS' || legacyPass.has(id);
      const done = manual.has(id) || automatic || whole;
      if (done) accepted++;
      const waiting = submittingCriterion === id || ((checking || (failed && retryInspection)) && pending === id);
      const canRetry = failed && !waiting && pending === id;
      write(status, manual.has(id) ? 'Accepted manually' : automatic ? 'Accepted automatically'
        : whole ? 'Accepted in full' : waiting ? 'Checking' : canRetry ? 'Pending' : 'Open');
      const label = done ? 'Accepted' : waiting ? 'Checking…' : canRetry ? 'Retry' : 'Accept';
      write(button, label);
      const name = (canRetry ? 'Retry candidate check' : label) + ' ' + id;
      if (button.ariaLabel !== name) button.ariaLabel = name;
      if (button.ariaBusy !== String(waiting)) button.ariaBusy = String(waiting);
      // Native disabled blurs the focused control in Chromium. Guard activation in the handler too.
      const actionable = (editable && state === 'ready') || (canRetry && showActions);
      const disabled = done || busy || accept.hidden || !actionable;
      if (button.ariaDisabled !== String(disabled)) button.ariaDisabled = String(disabled);
    }
    decisions.hidden = !(checked?.criteria_enabled ?? reviewList.criteria_enabled);
    criterionStatus.hidden = decisions.hidden;
    if (decisions.hidden) {
      historyDetails.hidden = true;
      return;
    }
    write(counts, accepted + '/' + rows.size + ' accepted · ' + (rows.size - accepted) + ' open');
    const reviewBlocked = progress?.review_blocked || Object.values(progress?.verdicts ?? {}).includes('BLOCKED');
    const readyMessage = reviewBlocked ? 'REVIEW blocked' : 'Candidate checked';
    write(checkMessage, failed ? 'Check blocked · Fix and retry' : checking || submittingCriterion ? 'Checking candidate…'
      : state === 'completed' ? 'Checkpoint accepted' : state === 'ready' ? readyMessage
      : state === 'provisional' ? 'Provisional · Personal acceptance in Development run'
      : state === 'integration_blocked' ? 'Private integration blocked'
      : state === 'blocked' ? 'Acceptance blocked' : state === 'stale' ? 'Candidate changed'
      : state ? 'Accepting checkpoint…' : 'Waiting for candidate check');
    checkMessage.title = criterionStatus.dataset.message ?? '';
    hint.hidden = !showActions || whole;
    retryCandidate.hidden = !editable || !failed || !!pending || accept.hidden;
    if (progress?.history.length && !historyDetails.isConnected) decisions.after(historyDetails);
    historyDetails.hidden = !progress?.history.length;
    for (const event of progress?.history.slice(historyDetails.childElementCount - 1) ?? []) {
      const actor = event.decision;
      const line = document.createElement('div');
      line.textContent = [actor && 'Operator · ' + actor.criterion + ' · ' + actor.at,
        event.review && 'REVIEW · ' + event.review.job, event.at, 'Check ' + event.check, event.head + ':' + event.tree,
        ...Object.entries(event.verdicts).map(([id, verdict]) => id + ' ' + verdict),
        event.automatic && 'Automatic checkpoint acceptance'].filter(Boolean).join(' · ');
      historyDetails.append(line);
    }
  }

  function renderReview(list: ReviewList) {
    const previous = reviewList;
    const showReport = reviewJob.value !== currentAcceptance;
    const item = showReport ? list.review : null;
    const prior = showReport ? previous?.review : null;
    // Keep an already displayed report readable during its pending decision check.
    // The returned status and the current acceptance still govern all controls.
    if (item?.report && !item.data && !item.report.data && prior?.id === item.id && prior.raw === item.raw &&
        prior.candidate === item.candidate && prior.report?.snapshot.hash === item.report.snapshot.hash &&
        ['pending', 'stale', 'unverified'].includes(item.status) && recheckingDecision(list)) {
      item.report = { ...item.report, data: prior.data ?? prior.report.data, pass: prior.report.pass };
    }
    if (previous && JSON.stringify(previous) === JSON.stringify(list)) return;
    reviewList = list;
    if (list.review?.id === list.jobs[0]?.id) latestEvidence = list.review;
    evidence.hidden = !showReport;
    if (JSON.stringify(previous?.jobs) !== JSON.stringify(list.jobs)) {
      const selected = reviewJob.value;
      reviewJob.replaceChildren(new Option('Latest review', ''), new Option('Current acceptance', currentAcceptance), ...list.jobs.map(job =>
        new Option(new Date(job.created_at).toLocaleString() + ' · ' + job.title + ' · ' + job.id, job.id)));
      reviewJob.value = selected;
      reviewJob.disabled = busy || !list.jobs.length;
    }
    const line = (parent: HTMLElement, text: string, tag = 'div') => {
      const node = document.createElement(tag);
      node.textContent = text;
      parent.append(node);
      return node;
    };
    write(validityLabel, item?.status.toUpperCase() ?? '');
    validity.dataset.status = item?.status ?? '';
    write(reason, item?.reason ?? (currentGit?.auto_code?.job_id
      ? 'No review yet. Successful CODE triggers an independent REVIEW.' : 'No review yet. REVIEW is optional.'));
    validityLabel.hidden = !item;
    if (!previous || prior?.id !== item?.id || prior?.raw !== item?.raw || prior?.candidate !== item?.candidate ||
        prior?.report?.snapshot.hash !== item?.report?.snapshot.hash) {
      identity.replaceChildren();
      if (item) {
        const job = list.jobs.find(job => job.id === item.id)!;
        line(identity, 'Job ' + item.id + ' · Created ' + new Date(job.created_at).toLocaleString());
        if (item.candidate) line(identity, 'Review HEAD · Tree ' + item.candidate);
        if (item.report) {
          line(identity, 'Review revision ' + item.report.snapshot.revision);
          line(identity, 'Criteria snapshot ' + item.report.snapshot.hash);
        }
      }
      if (!item?.raw) raw.remove();
      else if (!raw.isConnected) evidence.append(raw);
      showRaw(item?.raw ?? '');
    }
    if (!previous || JSON.stringify(prior?.testDiagnostics) !== JSON.stringify(item?.testDiagnostics)) {
      testEvidence.replaceChildren();
      if (item?.testDiagnostics?.length) {
        const labels = { test: 'Test failure', infrastructure: 'Blocked', timeout: 'Timed out',
          integrity: 'Unverified', cleanup: 'Unverified cleanup' };
        line(testEvidence, 'Private REVIEW tests', 'h4');
        for (const diagnostic of item.testDiagnostics) {
          const source = { base: 'Base', candidate: 'Candidate', exports: 'Exports', request: 'Request' }[diagnostic.source];
          line(testEvidence, [source, labels[diagnostic.kind], diagnostic.detail, diagnostic.path, diagnostic.event,
            'Runner exit ' + diagnostic.exit,
            diagnostic.process_exit !== undefined ? 'Process exit ' + diagnostic.process_exit :
              diagnostic.signal ? 'Process signal ' + diagnostic.signal : ''].filter(Boolean).join(' · '));
        }
      }
    }
    if (!previous || prior?.status !== item?.status || JSON.stringify(prior?.service) !== JSON.stringify(item?.service)) {
      serviceEvidence.replaceChildren();
      if (item?.service) {
        const label = item.status === 'stale' ? 'Historical strict REVIEW' : 'Strict REVIEW';
        line(serviceEvidence, label + ' · ' + item.service.state.toUpperCase() + ' · ' + item.service.reason);
        const services = 'comparison' in item.service ? Object.entries(item.service.comparison) : [['', item.service]] as const;
        for (const [source, service] of services) {
          if (source) line(serviceEvidence, (source === 'base' ? 'Base' : 'Candidate') +
            ' · ' + service.state.toUpperCase() + ' · ' + service.reason, 'h4');
          if (!('invocation' in service)) continue;
          if (service.binding.version === 2) {
            line(serviceEvidence, 'Tested HEAD · Tree ' + (source === 'base' ? service.binding.base : service.binding.candidate));
          }
          line(serviceEvidence, 'Service invocation ' + service.invocation);
          if (service.profile) line(serviceEvidence, 'Isolated service · UID ' + service.profile.uid + ' · Loopback only');
          const nodeExpected = service.node_expected ?? service.node;
          line(serviceEvidence, 'Go ' + service.go + '/5 · Node ' + service.node + (nodeExpected ? '/' + nodeExpected : ''));
          if (service.cases.length) line(serviceEvidence, 'Verified cases · ' + service.cases.join(' · '));
          if (service.logs) line(serviceEvidence, 'Service log directory ' + service.logs);
          for (const [name, stage] of Object.entries(service.stages)) {
              const label = name + ' · Exit ' + stage.exit + ' · SHA-256 ' + stage.sha256;
              if (stage.excerpt) {
                const details = document.createElement('details');
                line(details, label, 'summary');
                line(details, stage.excerpt, 'pre').className = 'review-text';
                serviceEvidence.append(details);
              } else line(serviceEvidence, label);
          }
        }
      }
    }
    if (!previous || JSON.stringify(prior?.report) !== JSON.stringify(item?.report) ||
        JSON.stringify(prior?.data) !== JSON.stringify(item?.data)) {
      introduction.replaceChildren();
      criteriaRows.replaceChildren();
      findings.replaceChildren();
      const report = item?.report;
      const data = item?.data ?? report?.data;
      if (data) {
        const totals = line(introduction, '');
        totals.className = 'review-totals';
        for (const verdict of ['PASS', 'FAIL', 'BLOCKED', 'MANUAL_REQUIRED']) {
          const count = data.criteria.filter(row => row.verdict === verdict).length;
          const value = verdict === 'PASS' && report?.pass ? report.pass.passed + '/' + report.pass.total : count;
          line(totals, verdict + ' ' + value, 'span').dataset.verdict = verdict;
        }
        line(introduction, data.summary, 'p').className = 'review-text';
        if (data.core_tests?.length) {
          line(findings, 'REVIEW evidence for original core tests', 'h4');
          for (const test of data.core_tests)
            line(findings, test.id + ' · ' + test.status.toUpperCase() + ' · ' + test.evidence).className = 'review-text';
        }
        if (data.additional_tests?.length) {
          line(findings, 'Additional REVIEW tests', 'h4');
          for (const test of data.additional_tests) {
            const entry = line(findings, '');
            line(entry, [test.id, test.criterion_id, test.work_package_id, test.status.toUpperCase()].filter(Boolean).join(' · '), 'strong');
            line(entry, 'Reason · ' + test.reason);
            line(entry, 'Preconditions · ' + test.preconditions);
            line(entry, 'Action · ' + test.action);
            line(entry, 'Expected · ' + test.expected_result);
            line(entry, 'Observed · ' + test.evidence).className = 'review-text';
          }
        }
        line(findings, 'Findings · ' + data.findings.length, 'h4');
        for (const finding of data.findings) {
          const entry = line(findings, '');
          entry.className = 'review-row review-finding';
          line(entry, finding.severity.toUpperCase(), 'strong').dataset.severity = finding.severity;
          const content = line(entry, '');
          line(content, finding.cause).className = 'review-text';
          if (finding.regression) {
            const test = finding.regression;
            line(content, 'Additional reproduction', 'strong');
            line(content, test.work_package_id + ' · ' + test.criterion_id, 'strong');
            line(content, test.action).className = 'review-text';
            line(content, 'Expected · ' + test.expected_result).className = 'review-text';
            line(content, 'Observed · ' + test.evidence).className = 'review-text';
          }
          line(content, [finding.file, finding.blocking ? 'Reviewer: blocking (advisory)' : 'Reviewer: non-blocking',
            finding.blocking && finding.repairable !== undefined &&
              (finding.repairable ? 'Repairable in CODE' : 'Requires resolution outside CODE')]
            .filter(Boolean).join(' · '), 'small');
        }
        if (data.regressions?.length) {
          line(findings, 'REVIEW evidence for assigned regression checks', 'h4');
          for (const test of data.regressions)
            line(findings, test.id + ' · ' + test.status.toUpperCase() + ' · ' + test.evidence).className = 'review-text';
        }
      }
      if (report) {
        if (report.snapshot.advisory_visual_review) {
          line(introduction, 'Advisory visual review', 'h4');
          line(introduction, report.snapshot.advisory_visual_review, 'p').className = 'review-text';
          if (data?.advisory_visual_note) line(introduction, data.advisory_visual_note, 'p').className = 'review-text';
        }
        line(introduction, 'Review criteria', 'h4');
        const byId = new Map(data?.criteria.map(result => [result.id, result]));
        for (const criterion of report.snapshot.criteria) {
          const entry = line(criteriaRows, '');
          entry.className = 'review-row';
          entry.dataset.reviewCriterion = criterion.id;
          const result = byId.get(criterion.id);
          const verdict = line(entry, result?.verdict ?? 'No verified verdict', 'span');
          if (result) verdict.dataset.verdict = result.verdict;
          const content = line(entry, '');
          line(content, criterion.text, 'strong').title = criterion.id;
          line(content, result?.evidence ?? '').className = 'review-text';
        }
      }
    }
    if (!previous || JSON.stringify(previous.criteria) !== JSON.stringify(list.criteria)) {
      const ids = new Set(list.criteria.map(row => row.id));
      for (const [id, row] of rows) if (!ids.has(id)) {
        row.entry.remove();
        rows.delete(id);
      }
      for (const [index, criterion] of list.criteria.entries()) {
        const row = rows.get(criterion.id) ?? createCriterion(criterion.id, criterion.text);
        rows.set(criterion.id, row);
        if (decisionRows.children[index] !== row.entry) decisionRows.insertBefore(row.entry, decisionRows.children[index] ?? null);
      }
    }
    updateDecisions();
  }

  async function loadReviews() {
    if (review.hidden || !current || !record || !('revision_id' in record) || reviewRequest) return;
    if (!reviewList) {
      reviewJob.hidden = false;
      criterionError.textContent = 'Loading review…';
    }
    const controller = reviewRequest = new AbortController();
    const selected = reviewJob.value;
    const path = '/revisions/' + record.revision_id + '/reviews' +
      (selected && selected !== currentAcceptance ? '/' + selected : '');
    try {
      const list = await request<ReviewList>(current, path, {
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(4500)]),
      });
      if (controller.signal.aborted) return;
      if (reviewUnavailable || !reviewList) criterionError.textContent = '';
      const recovered = reviewUnavailable;
      reviewUnavailable = false;
      renderReview(list);
      if (recovered) updateDecisions();
    } catch {
      if (!controller.signal.aborted) {
        reviewUnavailable = true;
        criterionError.textContent = 'Review evidence unavailable. Retrying…';
        updateDecisions();
      }
    } finally {
      if (reviewRequest === controller) reviewRequest = undefined;
    }
  }

  reviewJob.addEventListener('change', () => {
    reviewRequest?.abort();
    reviewRequest = undefined;
    reviewList = undefined;
    raw.open = false;
    evidence.hidden = decisions.hidden = true;
    updateAcceptButton();
    void loadReviews();
  });

  // Reserve reading space even when action labels wrap or feedback is long.
  // Measure only the fixed elements so switching scroll owners cannot feed back.
  function layoutDetails(showFeedback = false): void {
    if (details.hidden || !panel.clientHeight) return;
    const available = panel.clientHeight - actions.offsetHeight - message.offsetHeight;
    const compact = available < 7 * parseFloat(getComputedStyle(document.documentElement).fontSize);
    if (panel.hasAttribute('data-scroll-actions') !== compact) {
      const contentOffset = () => content.getBoundingClientRect().top - panel.getBoundingClientRect().top;
      const readingPosition = compact ? content.scrollTop : Math.max(0, -contentOffset());
      panel.toggleAttribute('data-scroll-actions', compact);
      if (compact && readingPosition) panel.scrollTop += readingPosition + contentOffset();
      if (!compact) content.scrollTop = readingPosition;
    }
    if (compact && showFeedback) {
      message.scrollIntoView({ block: 'nearest' });
    }
  }
  const layout = new ResizeObserver(() => layoutDetails());
  for (const element of [panel, actions, message]) layout.observe(element);

  function actionFeedback(text: string, error = false): void {
    feedback(message, text, error);
    if (text) layoutDetails(true);
  }

  function activateTab(tab: HTMLButtonElement): void {
    for (const [index, button] of tabs.entries()) {
      button.setAttribute('aria-selected', String(button === tab));
      button.tabIndex = button === tab ? 0 : -1;
      [details, jobsPanel, review, history][index].hidden = button !== tab;
    }
    // A changing action count must not move criterion rows during Review.
    if (tab === detailsTab) panel.prepend(actions, message);
    else {
      form.append(actions);
      gitStatus.before(message);
    }
    actions.hidden = form.hidden || tab === jobsTab;
    jobs.activate(tab === jobsTab);
    if (tab === reviewTab) void loadReviews();
    else resetReviews();
    updateAcceptButton();
  }

  for (const tab of tabs) {
    tab.addEventListener('click', () => openTabContent(tab));
    tab.addEventListener('keydown', (event) => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      const available = tabs.filter((button) => !button.hidden);
      const index = available.indexOf(tab);
      const offset = event.key === 'ArrowLeft' ? -1 : 1;
      const next = event.key === 'Home' ? available[0] : event.key === 'End' ? available.at(-1)!
        : available[(index + offset + available.length) % available.length];
      event.preventDefault();
      openTabContent(next);
      next.focus();
    });
  }

  function query(revisionId?: string): string {
    const params = new URLSearchParams();
    if (versionId) params.set('version', versionId);
    if (revisionId) params.set('revision', revisionId);
    return params.size ? '?' + params : '';
  }

  function treeQuery(): string {
    return query() + (changesOnly ? '&view=changes' : '');
  }

  function checkpointVersionTargets(checkpoint: Checkpoint): ProductVersion[] {
    const source = versions.find(version => version.id === checkpoint.project_version_id);
    if (!source || checkpoint.status === 'in_progress') return [];
    return versions.filter(version => !version.released_at && version.sequence_number > source.sequence_number &&
      (version.release_scope || version === versions.at(-1)));
  }

  function openTabContent(tab: HTMLButtonElement): void {
    activateTab(tab);
    if (tab === detailsTab) retryInspection = true;
    if (tab === historyTab) void loadHistory();
  }

  async function loadHistory(): Promise<void> {
    const project = current;
    const item = selection;
    if (!project || !item?.id || item.kind !== 'checkpoint') return;
    const requestGeneration = generation;
    historyPicker.replaceChildren();
    historyOpen.disabled = true;
    pendingFeedback(historyMessage, 'Loading history…');
    try {
      const entries = await request<RevisionSummary[]>(project, itemPath(item) + '/history' + query());
      if (requestGeneration !== generation) return;
      historyPicker.replaceChildren(...entries.map((entry) => new Option(
        `Version ${entry.version} · Revision ${entry.revision_number} · ${entry.discarded ? 'Discarded' : entry.latest_in_version ? statusLabels[entry.status] : 'Earlier revision'}`, entry.revision_id,
      )));
      if (historicalRevision) historyPicker.value = historicalRevision;
      historyOpen.disabled = false;
      feedback(historyMessage, '');
    } catch (error) {
      if (requestGeneration === generation) feedback(historyMessage, (error as Error).message, true);
    }
  }

  function itemPath(item: Selection): string {
    if (item.kind === 'milestone') return '/milestones' + (item.id ? '/' + item.id : '');
    return '/milestones/' + item.milestoneId + '/checkpoints' + (item.id ? '/' + item.id : '');
  }

  async function request<T>(project: Pick<Project, 'id'>, path: string, init?: RequestInit): Promise<T> {
    const response = await fetch('/api/projects/' + project.id + path, init);
    if (response.status === 401) throw new Error('Your session expired. Reload the page to sign in.');
    if (response.headers.get('Content-Type')?.startsWith('application/json')) {
      const body = await response.json();
      if (response.ok) return body;
      if (typeof body.error === 'string') throw new Error(body.error);
    }
    // A proxy refusal has no JSON body. Name the status instead of a generic outage.
    if (response.status === 413) throw new Error('Roadmap request is too large for the HTTPS proxy (HTTP 413).');
    throw new Error('Roadmap is unavailable. Try again.');
  }

  function updateAcceptButton(): void {
    accept.disabled = busy || reviewReadOnly() || ['apply_queued', 'applying', 'completed'].includes(acceptance?.state ?? '');
  }

  function setBusy(value: boolean): void {
    busy = value;
    planner.updateAvailability();
    if (value) {
      roadmapRefresh?.abort();
      openingItemPath = '';
    }
    review.disabled = value && !submittingCriterion;
    reviewJob.disabled = value || !reviewList?.jobs.length;
    updateDecisions();
    details.disabled = save.disabled = addCheckpoint.disabled = value;
    addCheckpointVersion.disabled = draftVersion.disabled = historyCurrent.disabled = release.disabled = value;
    discard.disabled = setAside.disabled = reactivate.disabled = resume.disabled = move.disabled = value;
    updateAcceptButton();
    for (const button of restartForm.querySelectorAll('button')) button.disabled = value;
    filter.disabled = value || !loaded;
    view.disabled = filter.disabled || !versionId;
    newVersion.disabled = value || !loaded;
    createMilestone.disabled = value || !loaded;
    for (const control of versionForm.querySelectorAll('input, button')) {
      (control as HTMLInputElement | HTMLButtonElement).disabled = value || !loaded;
    }
    for (const button of tree.querySelectorAll('button')) button.disabled = value;
  }

  function updateTreeSelection(): void {
    for (const button of tree.querySelectorAll<HTMLButtonElement>('button[data-id]')) {
      if (button.dataset.id === selection?.id) button.setAttribute('aria-current', 'true');
      else button.removeAttribute('aria-current');
    }
  }

  function showEditor(item?: Selection, itemRecord?: Milestone | Checkpoint, preserveTab = false): void {
    if (!preserveTab) content.scrollTop = panel.scrollTop = 0;
    showRevisionPending(false);
    acceptanceDialog.close();
    developmentDialog.close();
    acceptance = null;
    submittingCriterion = undefined;
    changedCandidate = false;
    retryInspection = true;
    accept.hidden = reviewCandidate.hidden = acceptancePanel.hidden = true;
    acceptanceNote.value = '';
    fitNote();
    acceptanceError.textContent = '';
    if (restartDialog.open) restartDialog.close();
    currentGit = undefined;
    discard.hidden = setAside.hidden = resume.hidden = true;
    gitStatus.hidden = true;
    feedback(gitStatus, '');
    resetReviews();
    if (selection?.id && selection.id !== item?.id) {
      const previous = codeLists.get(selection.id)?.list;
      previous?.querySelector('[aria-pressed=true]')?.setAttribute('aria-pressed', 'false');
      previous?.querySelector('[data-latest]')?.removeAttribute('data-latest');
      if (previous?.hasAttribute('data-historical')) previous.hidden = true;
    }
    selection = item;
    record = itemRecord;
    canMove = false;
    moveDialog.close();
    numberHint.hidden = true;
    numberHint.textContent = '';
    if (current && itemRecord) writePreference('roadmap-selection:' + current.id, itemRecord.id);
    updateTreeSelection();
    updateEditor(item, itemRecord);
    if (current && item?.id && itemRecord?.editable && !locked && !historicalRevision) {
      void request(current, itemPath(item) + '/move', { signal: AbortSignal.timeout(4500) }).then(() => {
        if (selection !== item) return;
        canMove = true;
        move.hidden = !record?.editable || locked || Boolean(historicalRevision) ||
          ('revision_id' in record && !record.metadata_editable);
      }).catch(() => {});
    }
    const checkpoint = itemRecord && 'revision_id' in itemRecord ? itemRecord : undefined;
    jobs.select(current, checkpoint?.revision_id, Boolean(checkpoint?.discarded || checkpoint?.released_at || historicalRevision));
    jobs.setCodeWorkspace();
    if (!preserveTab) activateTab(detailsTab);
    else void loadReviews();
  }

  function showRevisionPending(pending: boolean): void {
    const text = pending ? ' · Newer revision available. Unsaved edits stay with this revision.' : '';
    if (revisionMessage.textContent !== text) revisionMessage.textContent = text;
  }

  function hasDefinitionDraft(checkpoint: Checkpoint): boolean {
    return autoRelease.checked !== Boolean(checkpoint.auto_release) || number.valueAsNumber !== checkpoint.number || title.value !== checkpoint.title ||
      definitionControls.some(({ key, field }) => field.value !== (checkpoint[key] ?? ''));
  }

  function updateEditor(item?: Selection, itemRecord?: Milestone | Checkpoint,
    previous?: Milestone | Checkpoint): void {
    const isCheckpoint = item?.kind === 'checkpoint';
    const checkpoint = itemRecord && 'revision_id' in itemRecord ? itemRecord : undefined;
    const canWrite = !locked && !historicalRevision && !checkpoint?.fixes && developmentView(checkpoint);
    const editable = canWrite && (itemRecord?.editable ?? true);
    planEditor.update(checkpoint, editable);
    planProgress.select(checkpoint);
    const latest = versions.at(-1);
    heading.textContent = itemRecord ? titleFor(item!, itemRecord)
      : item ? isCheckpoint ? 'New checkpoint' : 'New milestone'
      : current ? 'Select a milestone or checkpoint.' : 'Select a project to view its roadmap.';
    const branch = item?.kind === 'milestone' ? branches.find(({ id }) => id === item.id) : undefined;
    metadata.textContent = checkpoint
      ? [`Revision ${checkpoint.revision_number} · Version ${checkpoint.version}`,
        checkpoint.discarded && (historicalRevision || !checkpoint.latest_in_version)
          ? 'Discarded' : checkpoint.latest_in_version ? statusLabels[checkpoint.status] : 'Earlier revision',
        checkpoint.set_aside && checkpoint.status === 'concept' && !historicalRevision && 'Discarded',
        checkpoint.latest_in_version && checkpoint.released_at && 'Published', historicalRevision && 'Selected revision',
        !editable && 'Read-only', checkpoint.revision_reason && `Revision reason: ${checkpoint.revision_reason}`,
        checkpoint.backlog_sources?.map(source => source.id + ' (revision ' + source.revision + ')').join(', '),
        checkpoint.discard_reason && `Discard reason: ${checkpoint.discard_reason}`]
        .filter(Boolean).join(' · ')
      : itemRecord && branch
        ? [statusLabels[branch.status], formatProgress(branch.progress), !editable && 'Read-only'].filter(Boolean).join(' · ')
        : itemRecord && !editable ? 'Read-only' : '';
    const base = checkpoint?.base_commit ? 'Base ' + checkpoint.base_commit : '';
    if (base) {
      const commit = document.createElement('span');
      commit.className = 'checkpoint-base';
      commit.textContent = ' · ' + base;
      metadata.append(commit);
    }
    review.querySelector('#review-base')!.textContent = base;
    review.querySelector('#review-policy')!.textContent = checkpoint?.advisory_visual_review
      ? 'Acceptance policy · Advisory visual review' : 'Acceptance policy · Standard';
    if (!previous || editable) instructions.open = editable;
    instructions.hidden = !editable && !checkpoint?.review_instructions;
    form.hidden = !item;
    reviewTab.hidden = !isCheckpoint;
    historyTab.hidden = !checkpoint;
    jobsTab.hidden = !checkpoint;
    checkpointFields.hidden = !isCheckpoint;
    const project = current;
    const reviewJob = checkpoint?.fixes?.review?.job;
    updateFixes(checkpoint, !locked && !historicalRevision && developmentView(checkpoint),
      project && item?.id && checkpoint && reviewJob ? input => request(project, itemPath(item) + '/fixes', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...input, revision_id: checkpoint.revision_id, review_job: reviewJob }),
      }) : undefined, refreshRoadmap);
    const unpublished = versions.filter(version => !version.released_at);
    const targets = checkpoint && canWrite && !versionId ? checkpointVersionTargets(checkpoint) : [];
    const choices = checkpoint ? targets : unpublished;
    if (checkpoint && draftVersionLabel.parentElement !== actions) addCheckpointVersion.before(draftVersionLabel);
    if (!checkpoint && draftVersionLabel.parentElement !== checkpointFields) checkpointFields.prepend(draftVersionLabel);
    draftVersionLabel.hidden = checkpoint ? targets.length < 2
      : !isCheckpoint || !unpublished.some(version => version.release_scope);
    if (!previous || choices.length !== draftVersion.length ||
        choices.some((version, index) => draftVersion.options[index].value !== version.id)) {
      const selected = previous && choices.find(version => version.id === draftVersion.value);
      draftVersion.replaceChildren(...choices.map(version => new Option(version.version, version.id)));
      const preferred = selected || targets.at(-1);
      if (preferred) draftVersion.value = preferred.id;
    }
    milestoneFields.hidden = isCheckpoint;
    const previousCheckpoint = previous && 'revision_id' in previous ? previous : undefined;
    function updateValue(field: HTMLInputElement | HTMLTextAreaElement, value: string, before: string): void {
      if ((!previous || field.value === before) && field.value !== value) field.value = value;
    }
    updateValue(number, itemRecord ? String(itemRecord.number) : '', previous ? String(previous.number) : '');
    updateValue(title, itemRecord?.title ?? '', previous?.title ?? '');
    updateValue(description, itemRecord && 'description' in itemRecord ? itemRecord.description : '',
      previous && 'description' in previous ? previous.description : '');
    if (!previous || autoRelease.checked === Boolean(previousCheckpoint?.auto_release)) {
      autoRelease.checked = Boolean(checkpoint?.auto_release);
    }
    autoRelease.disabled = !editable;
    for (const { key, field } of definitionControls) {
      updateValue(field, checkpoint?.[key] ?? '', previousCheckpoint?.[key] ?? '');
      field.readOnly = !editable;
    }
    number.readOnly = title.readOnly = !editable || checkpoint?.metadata_editable === false;
    description.readOnly = !editable;
    for (const updateView of definitionViews) updateView(!previous);
    const paused = checkpoint?.set_aside && checkpoint.latest_in_version &&
      checkpoint.status === 'concept' && !checkpoint.released_at &&
      (oldestUnpublished()?.release_scope ? oldestUnpublished()?.id : latest?.id) === checkpoint.project_version_id;
    const failedPlan = checkpoint?.status === 'concept' && !checkpoint.set_aside && Boolean(checkpoint.planning?.release);
    release.hidden = !canWrite || !checkpoint || (!editable && !paused && !failedPlan);
    if (checkpoint && oldestUnpublished()?.release_scope) {
      release.hidden ||= oldestUnpublished()?.id !== checkpoint.project_version_id ||
        versions.some(version => version.release && version.release.state !== 'published');
    }
    const fixesRecovery = checkpoint?.fixes && !locked && !historicalRevision && developmentView(checkpoint) &&
      (paused || failedPlan);
    reactivate.hidden = !fixesRecovery && (release.hidden || (!paused && !failedPlan));
    if (failedPlan || (paused && checkpoint?.planning?.plan)) release.hidden = true;
    move.hidden = !canMove || !editable || (checkpoint?.metadata_editable === false);
    release.textContent = checkpoint?.set_aside ? 'Release new revision on current main branch'
      : checkpoint?.planning?.plan ? 'Preview development release…' : 'Release for development';
    save.hidden = !editable;
    save.textContent = item?.id ? 'Save changes' : isCheckpoint ? 'Create checkpoint' : 'Create milestone';
    addCheckpoint.hidden = !canWrite || !item?.id || isCheckpoint || Boolean(latest?.released_at);
    addCheckpointVersion.hidden = !targets.length;
    addCheckpointVersion.textContent = 'Create checkpoint version';
    if (targets.length === 1) {
      const target = document.createElement('span');
      target.textContent = target.title = targets[0].version;
      addCheckpointVersion.append(' for ', target);
    }
    historyCurrent.hidden = !historicalRevision;
  }

  function showGit(operation: GitOperation): void {
    currentGit = operation;
    const checkpoint = record && 'revision_id' in record ? record : undefined;
    const active = checkpoint?.status === 'in_progress' && checkpoint.latest_in_version &&
      !checkpoint.released_at && !locked && developmentView(checkpoint) && !historicalRevision;
    const canDiscard = active && !checkpoint.discarded && !operation.set_aside && operation.status === 'succeeded' &&
      ![...acceptanceApplying, ...acceptancePending].includes(acceptance?.state ?? '');
    discard.hidden = setAside.hidden = !canDiscard;
    resume.textContent = operation.prepare_retry ? 'Retry Git preparation…' : 'Confirm Git recheck…';
    resume.hidden = !active || !(operation.prepare_retry || (operation.replaces_operation_id && operation.status === 'unclear'));
    if (operation.set_aside) {
      jobs.select(current, checkpoint?.revision_id, true);
      jobs.setCodeWorkspace();
      accept.hidden = reviewCandidate.hidden = acceptancePanel.hidden = true;
    }
    gitStatus.hidden = false;
    gitStatus.dataset.status = operation.status;
    const label = operation.set_aside
      ? operation.status === 'succeeded' ? 'Worktree and branch removal confirmed' : 'Set aside · ' + gitLabels[operation.status]
      : checkpoint?.discarded ? 'Historical Git assignment' : gitLabels[operation.status];
    const start = operation.auto_code;
    const text = [label, operation.detail,
      start?.state === 'blocked' && 'Automatic CODE blocked · ' + start.detail + ' Check Jobs before starting manually.',
      start?.job_id && 'CODE job ' + start.job_id,
      start?.state === 'armed' && ['queued', 'dispatched'].includes(operation.status) && 'CODE follows verified preparation',
      `${operation.repository_path} · ${operation.main_branch}`,
      operation.base_commit && `Base ${operation.base_commit}`,
      !operation.set_aside && operation.status !== 'failed' && operation.branch,
      !operation.set_aside && operation.status !== 'failed' && operation.worktree,
      `Operation ${operation.id}`].filter(Boolean).join(' · ');
    if (operation.status === 'queued' || operation.status === 'dispatched') pendingFeedback(gitStatus, text);
    else feedback(gitStatus, text, operation.status === 'failed' || operation.status === 'unclear' || start?.state === 'blocked');
  }

  function showAcceptance(checkpoint: Checkpoint, operation: Acceptance | null): void {
    acceptance = operation;
    if (currentGit?.set_aside) return;
    const active = checkpoint.status === 'in_progress' && checkpoint.latest_in_version &&
      !checkpoint.discarded && !checkpoint.released_at && !locked && developmentView(checkpoint) && !historicalRevision;
    const state = operation?.state ?? '';
    if (state === 'stale' || operation?.criterion_state?.changed) changedCandidate = true;
    if (state === 'ready') {
      retryInspection = false;
      acceptanceError.textContent = '';
    }
    reviewCandidate.hidden = acceptancePanel.hidden = !active && !operation;
    accept.hidden = !active;
    updateAcceptButton();
    acceptanceTest.hidden = !active || state === 'blocked';
    acceptanceNote.readOnly = acceptancePending.includes(state);
    renderDefinition(acceptanceInstructions, checkpoint.practical_test);
    if (state === 'completed') gitStatus.hidden = true;
    if (acceptanceApplying.includes(state) || acceptancePending.includes(state)) {
      discard.hidden = setAside.hidden = true;
    }
    const labels: Record<string, string> = {
      '': enabled === false ? 'Auto-Workflow disabled. Start REVIEW manually.' : currentGit?.auto_code?.job_id ? 'Successful CODE triggers a candidate check for REVIEW.' : 'Preparing candidate. REVIEW is optional.',
      inspect_queued: 'Candidate check queued',
      inspecting: 'Checking candidate',
      inspect_failed: 'Candidate check blocked. Fix the cause, then choose Accept or reopen Details to check again.',
      ready: changedCandidate
        ? 'Candidate checked again after a change. Repeat the practical test before accepting this identity.'
        : 'Candidate checked. Accept verifies the recorded tree again.',
      stale: 'Candidate changed. Previous authorization is invalid. Preparing a new check.',
      apply_queued: 'Acceptance queued',
      applying: 'Acceptance in progress',
      blocked: 'Acceptance blocked. Accept retries the same operation.',
      completed: ['Git consolidation and worktree cleanup confirmed', operation?.release_result?.detail].filter(Boolean).join(' · '),
    };
    if (currentGit?.inspection_pause && (!state || state === 'stale' || state === 'inspect_failed')) {
      retryInspection = false;
      labels[state] = 'Auto-Workflow paused. Use Resume Auto-Workflow or choose Accept to request a manual check and invalidate Resume.';
    }
    if (operation?.criterion_state?.stopped && state === 'ready') labels.ready += ' Automatic acceptance stopped. Accept manually.';
    criterionStatus.dataset.message = [labels[state], operation?.detail,
      operation?.criterion_state?.pending && 'Pending decision · ' + operation.criterion_state.pending.criterion,
      operation?.criterion_state?.automatic && 'Automatic checkpoint acceptance'].filter(Boolean).join(' · ');
    updateDecisions();
    const parts = [labels[state], operation?.detail, 'Revision ' + checkpoint.revision_number,
      operation && 'Check requested ' + new Date(operation.requested_at).toLocaleString(),
      operation?.base_commit && 'Base ' + operation.base_commit,
      operation?.candidate_head && 'Candidate HEAD ' + operation.candidate_head,
      operation?.candidate_tree && 'Candidate tree ' + operation.candidate_tree,
      operation?.target_tree && 'Target tree ' + operation.target_tree,
      operation?.target_commit && 'Target commit ' + operation.target_commit,
      operation?.note && 'Note: ' + operation.note].filter(Boolean);
    const text = parts.join(' · ');
    const error = ['blocked', 'inspect_failed', 'stale'].includes(state);
    if (currentGit) {
      const checking = state === 'inspect_queued' || state === 'inspecting';
      jobs.setCodeWorkspace(active && !acceptanceApplying.includes(state) ? currentGit.workspace_id : undefined, checking);
    }
    review.querySelector('#review-base')!.textContent = !operation?.base_commit && checkpoint.base_commit
      ? 'Base ' + checkpoint.base_commit : '';
    feedback(reviewCandidate, parts.join('\n'), error);
    feedback(acceptanceStatus, text, error);
    if (acceptanceDialog.open) {
      if (!active || acceptanceApplying.includes(state)) {
        acceptanceDialog.close();
      } else if (dialogProof && (state !== 'ready' || dialogProof.id !== operation?.id ||
          dialogProof.attempt !== operation.attempt)) {
        acceptanceDialog.close();
        acceptanceError.textContent = 'Candidate changed. Check the new identity before accepting.';
      } else {
        feedback(acceptanceProgress, text, error);
        if (state === 'ready') dialogProof ??= operation;
        proceed.disabled = !dialogProof;
      }
    }
  }

  async function submitAcceptance(checked: Acceptance, criterion?: string): Promise<void> {
    const [project, item, checkpoint] = [current, selection, record] as const;
    if (busy || !project || !item || !checkpoint || !('revision_id' in checkpoint)) return;
    const action = criterion ? 'accept-criterion' : checked.state === 'blocked' ? 'retry-acceptance' : 'accept';
    const currentGeneration = generation;
    submittingCriterion = criterion;
    setBusy(true);
    try {
      const body = {
        revision_id: checkpoint.revision_id,
        id: checked.id, attempt: checked.attempt, base_commit: checked.base_commit,
        candidate_head: checked.candidate_head, candidate_tree: checked.candidate_tree, target_tree: checked.target_tree,
        ...(criterion ? { criterion } : action === 'accept' ? { note: acceptanceNote.value } : {}),
      };
      const operation = await request<Acceptance>(project, itemPath(item) + '/' + action, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      if (currentGeneration !== generation || record !== checkpoint) return;
      acceptanceError.textContent = '';
      criterionError.textContent = '';
      showAcceptance(checkpoint, operation);
      void loadReviews();
    } catch (error) {
      if (criterion && currentGeneration === generation && record === checkpoint) criterionError.textContent = (error as Error).message;
      if (currentGeneration === generation && record === checkpoint) acceptanceError.textContent = (error as Error).message;
    } finally {
      if (currentGeneration === generation) {
        submittingCriterion = undefined;
        setBusy(false);
      }
    }
  }

  // Only an explicit click may replace the pause. Never carry consent into
  // a polling cycle, another selection or a subsequent pause.
  async function replacePausedInspection(pause: string) {
    const [project, item, checkpoint] = [current, selection, record] as const;
    if (busy || !project || !item || !checkpoint || !('revision_id' in checkpoint) || accept.hidden) return;
    if (!window.confirm('Check the candidate manually? This invalidates Resume Auto-Workflow for this pause.')) return;
    const owner = generation;
    setBusy(true);
    try {
      const queued = await request<Acceptance>(project, itemPath(item) + '/prepare-acceptance', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision_id: checkpoint.revision_id, supersede_pause: pause }),
      });
      if (owner === generation && record === checkpoint) showAcceptance(checkpoint, queued);
    } catch (error) {
      if (owner === generation) acceptanceError.textContent = criterionError.textContent = (error as Error).message;
    } finally {
      if (owner === generation) setBusy(false);
    }
  }

  accept.addEventListener('click', () => {
    if (accept.disabled || accept.hidden) return;
    if (acceptance && ['ready', 'blocked'].includes(acceptance.state)) {
      void submitAcceptance(acceptance);
      return;
    }
    if (currentGit?.inspection_pause) return void replacePausedInspection(currentGit.inspection_pause);
    dialogProof = null;
    proceed.disabled = true;
    feedback(acceptanceProgress, 'Checking candidate…');
    acceptanceDialog.showModal();
    // Join an existing check, or let the regular refresh prepare the missing proof.
    retryInspection = acceptance?.state === 'inspect_failed';
    void refreshRoadmap();
  });
  acceptanceDialog.querySelector('#acceptance-cancel')!.addEventListener('click', () => acceptanceDialog.close());
  proceed.addEventListener('click', () => {
    if (!acceptanceDialog.open || !dialogProof) return;
    acceptanceDialog.close();
    void submitAcceptance(dialogProof);
  });

  function titleFor(item: Selection, record: Pick<Milestone, 'number' | 'title'>): string {
    const prefix = item.kind === 'milestone' ? `M${record.number}`
      : `M${branches.find((branch) => branch.id === item.milestoneId)?.number}.${record.number}`;
    return `${prefix} – ${record.title}`;
  }

  function updateEntryLabel(button: HTMLButtonElement, label: string): void {
    if (button.getAttribute('aria-label') === label) return;
    button.setAttribute('aria-label', label);
    if (button === tooltipEntry) showTooltip(button);
  }

  function updateCodeTree(byCheckpoint?: Map<string, CodeTreeJob[]>): void {
    const { snapshot, selected } = jobs.treeState();
    planProgress.update(snapshot?.rows);
    for (const [checkpoint, { list, toggle, item }] of codeLists) {
      const current = selection?.id === checkpoint && !!record && 'revision_id' in record;
      if (!byCheckpoint && !current) continue;
      list.toggleAttribute('data-historical', current && Boolean(historicalRevision));
      let rows = byCheckpoint?.get(checkpoint) ?? [];
      if (current && snapshot) {
        rows = snapshot.tree;
      } else if (current && historicalRevision) {
        rows = [];
      }
      const running = rows.filter(job => job.status === 'running');
      const runningParents = new Set(running.map(job => job.parent_job_id));
      const checkpointIcon = toggle.parentElement!.querySelector('.status-icon')!;
      checkpointIcon.classList.toggle('dg-spinner', running.length > 0);
      const existing = new Map(Array.from(list.children, node => [(node as HTMLElement).dataset.jobId, node as HTMLLIElement]));
      // Remove evicted entries first. Moving surviving buttons through
      // insertBefore would drop keyboard focus as the five-row window slides.
      for (const [id, row] of existing) {
        if (rows.some(job => job.id === id)) continue;
        if (tooltipEntry && row.contains(tooltipEntry)) hideTooltip();
        row.remove();
      }
      for (const [index, job] of rows.entries()) {
        let row = existing.get(job.id);
        if (!row) {
          row = document.createElement('li');
          row.dataset.jobId = job.id;
          row.classList.toggle('roadmap-code-child', Boolean(job.parent_job_id));
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'roadmap-entry';
          const icon = document.createElement('span');
          icon.setAttribute('aria-hidden', 'true');
          const title = document.createElement('span');
          button.append(icon, title);
          button.addEventListener('click', async () => {
            if (busy) return;
            if (selection?.id !== item.id || !record) await select(item);
            if (selection?.id === item.id && record && button.isConnected) {
              openTab();
              activateTab(jobsTab);
              jobs.open(job.id);
            }
          });
          row.append(button);
        }
        const button = row.querySelector('button')!;
        if (button.disabled !== busy) button.disabled = busy;
        const icon = button.firstElementChild as HTMLElement;
        const title = (job.job_type === 'REVIEW' ? 'REVIEW · ' : '') + job.title;
        if (button.lastElementChild!.textContent !== title) button.lastElementChild!.textContent = title;
        const review = job.job_type === 'REVIEW' ? visualJobStatus(job) : undefined;
        if (review) button.dataset.statusTooltip = review.title;
        paintJobStatus(icon, review?.status ?? job.status, Boolean(current && job.id === snapshot?.latest));
        icon.classList.toggle('dg-spinner', job.status === 'running' || runningParents.has(job.id));
        const pressed = String(current && job.id === selected);
        if (button.getAttribute('aria-pressed') !== pressed) button.setAttribute('aria-pressed', pressed);
        updateEntryLabel(button, [title, review?.title ?? jobStatusLabel(job)].join(' · '));
        if (list.children[index] !== row) list.insertBefore(row, list.children[index] ?? null);
      }
      const hidden = !rows.length || collapsed.has(checkpoint);
      if (list.hidden !== hidden) list.hidden = hidden;
      if (toggle.hidden !== !rows.length) toggle.hidden = !rows.length;
      if (toggle.disabled !== busy) toggle.disabled = busy;
    }
    // Collapsing a branch only hides its list. Include all sibling checkpoints,
    // also when the live job stream refreshed just the selected checkpoint.
    for (const milestone of tree.children) {
      const icon = milestone.querySelector(':scope > .roadmap-branch .status-icon')!;
      icon.classList.toggle('dg-spinner', !!milestone.querySelector(':scope > ul .status-icon.dg-spinner'));
    }
  }

  async function refreshRoadmap(): Promise<void> {
    const project = current;
    if (!project || sidebar.closest('[hidden], .global-detail') || !loaded || busy || moveDialog.open || openingItemPath || roadmapRefresh) return;
    void syncWorkflow(project);
    void loadRun(project);
    void loadReviews();
    const controller = new AbortController();
    roadmapRefresh = controller;
    const init = { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(4500)]) };
    void jobs.pollDisconnected(init.signal);
    const requestGeneration = generation;
    const item = selection;
    const previous = record;
    const view = treeQuery();
    const valid = () => generation === requestGeneration && !init.signal.aborted && !sidebar.closest('[hidden], .global-detail');
    const code = new Map<string, CodeTreeJob[]>();
    let codePending = false;
    const applyCodeTree = () => {
      if (!codePending || !valid()) return;
      codePending = false;
      updateCodeTree(code);
    };
    try {
      const result = await request<RoadmapBranch[]>(project, '/roadmap' + view +
        (view ? '&' : '?') + 'include=code-jobs', init);
      if (!valid()) return;
      const latest = result.map(branch => ({ ...branch, checkpoints: branch.checkpoints.map(({ code_jobs, ...checkpoint }) => {
        code.set(checkpoint.id, code_jobs ?? []);
        return checkpoint;
      }) }));
      codePending = true;

      if (item?.id && previous && !latest.some(branch => item.kind === 'milestone' ? branch.id === item.id
        : branch.id === item.milestoneId && branch.checkpoints.some(checkpoint => checkpoint.id === item.id))) {
        updateTree(latest, applyCodeTree);
        showEditor();
        actionFeedback('This item is no longer in the selected roadmap.');
        return;
      }

      if (item?.kind === 'checkpoint' && item.id && previous && 'revision_id' in previous) {
        const path = itemPath(item);
        const checkpoint = await request<Checkpoint>(project, path + query(historicalRevision || undefined), init);
        if (!valid()) return;
        const revision = query(checkpoint.revision_id);
        const operation = await request<GitOperation | null>(project, path + '/git' + revision, init);
        if (!valid()) return;
        const checked = operation?.status === 'succeeded' && !operation.set_aside
          ? await request<Acceptance | null>(project, path + '/acceptance' + revision, init) : null;
        if (!valid()) return;

        // The separate reads can straddle a status transition. Apply them together on the next pass.
        const row = latest.find(branch => branch.id === item.milestoneId)?.checkpoints.find(row => row.id === item.id);
        if (!historicalRevision) {
          if (row && row.status !== checkpoint.status) return;
          if (checkpoint.status === 'in_progress' && (operation?.status === 'failed' ||
              (operation?.set_aside && operation.status === 'succeeded') || checked?.state === 'completed')) return;
          if (checkpoint.status === 'concept' && !checkpoint.set_aside && operation && operation.status !== 'failed') return;
          if (operation?.status === 'succeeded' && !operation.set_aside && !checkpoint.base_commit) return;
        }

        const treeChanged = updateTree(latest, applyCodeTree);
        const revisionChanged = checkpoint.revision_id !== previous.revision_id;
        if (revisionChanged || operation?.status !== 'succeeded' || operation.set_aside) acceptanceDialog.close();
        // The displayed record and job endpoint own the drafts until the editor is clean.
        const defer = revisionChanged && (hasDefinitionDraft(previous) || planEditor.hasDraft() || jobs.hasDraft() || restartDialog.open ||
          (!acceptancePanel.hidden && !acceptanceTest.hidden && acceptanceNote.value !== ''));
        showRevisionPending(defer);
        if (defer) return;

        const changed = JSON.stringify(checkpoint) !== JSON.stringify(previous);
        if (revisionChanged) {
          showEditor(item, checkpoint, true);
          feedback(message, '');
        } else if (changed || treeChanged) {
          record = checkpoint;
          updateEditor(item, checkpoint, previous);
        }
        if (changed || JSON.stringify(operation ?? undefined) !== JSON.stringify(currentGit) ||
            JSON.stringify(checked) !== JSON.stringify(acceptance)) {
          jobs.select(project, checkpoint.revision_id, Boolean(
            checkpoint.discarded || checkpoint.released_at || historicalRevision || operation?.set_aside));
          acceptance = checked;
          if (operation) showGit(operation);
          else {
            currentGit = undefined;
            gitStatus.hidden = discard.hidden = setAside.hidden = resume.hidden = true;
          }
          if (operation?.status === 'succeeded' && !operation.set_aside) showAcceptance(checkpoint, checked);
          else {
            accept.hidden = reviewCandidate.hidden = acceptancePanel.hidden = true;
            updateDecisions();
            jobs.setCodeWorkspace();
          }
        }
        const activeCode = (job: CodeTreeJob) => job.job_type === 'CODE' && (job.status === 'queued' || job.status === 'running');
        const codeActive = code.get(item.id)?.some(activeCode) || jobs.treeState().snapshot?.rows.some(activeCode);
        if (acceptanceDialog.open && codeActive && !dialogProof) {
          feedback(acceptanceProgress, 'Waiting for CODE to finish before checking the candidate.');
        }
        if ((!details.hidden || (!review.hidden && (!checked || checked.criteria_enabled))) && !accept.hidden && !acceptancePanel.hidden && !busy && !historicalRevision &&
            operation?.status === 'succeeded' && !operation.set_aside && checkpoint.status === 'in_progress' &&
            !runActive() && !operation.inspection_pause && !codeActive &&
            (!checked || checked.state === 'stale' || (checked.state === 'inspect_failed' && retryInspection))) {
          retryInspection = false;
          try {
            const queued = await request<Acceptance>(project, path + '/prepare-acceptance', {
              ...init, method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ revision_id: checkpoint.revision_id }),
            });
            if (!valid()) return;
            acceptanceError.textContent = '';
            criterionError.textContent = '';
            showAcceptance(checkpoint, queued);
          } catch (error) {
            if (valid()) {
              updateDecisions();
              acceptanceError.textContent = (error as Error).message;
              criterionError.textContent = (error as Error).message;
              if (acceptanceDialog.open) feedback(acceptanceProgress, acceptanceError.textContent, true);
            }
          }
        }
        if (previous.status !== 'accepted' && checkpoint.status === 'accepted' &&
            versions.some(version => version.release_scope)) void refreshRelease(project);
      } else if (item?.kind === 'milestone' && item.id && previous && 'description' in previous) {
        const milestone = await request<Milestone>(project, itemPath(item) + query(), init);
        if (!valid()) return;
        if (updateTree(latest, applyCodeTree) || JSON.stringify(milestone) !== JSON.stringify(previous)) {
          record = milestone;
          updateEditor(item, milestone, previous);
        }
      } else {
        updateTree(latest, applyCodeTree);
      }
    } catch {
      // Retain the last confirmed state while the connection recovers.
    } finally {
      roadmapRefresh = undefined;
      applyCodeTree();
    }
  }

  window.setInterval(() => void refreshRoadmap(), 1500);

  function updateTreeEntry(button: HTMLButtonElement, item: Selection,
    itemRecord: RoadmapBranch | RoadmapBranch['checkpoints'][number]): void {
    const [icon, name, value] = Array.from(button.children) as HTMLElement[];
    const label = titleFor(item, itemRecord);
    const marker = 'auto_release' in itemRecord && itemRecord.auto_release ? 'AutoRelease' : '';
    icon.dataset.status = itemRecord.status;
    if (name.textContent !== label) name.textContent = label;
    const percentage = 'progress' in itemRecord ? formatProgress(itemRecord.progress) : '';
    updateEntryLabel(button, [label, marker, statusLabels[itemRecord.status], percentage].filter(Boolean).join(' · '));
    if (value) value.textContent = 'progress' in itemRecord ? formatPercent(itemRecord.progress) : marker;
  }

  function updateTree(latest: RoadmapBranch[], applyCodeTree: () => void): boolean {
    if (JSON.stringify(latest) === JSON.stringify(branches)) return false;
    const sameStructure = latest.length === branches.length && latest.every((branch, index) => {
      const previous = branches[index];
      return branch.id === previous.id && branch.number === previous.number &&
        branch.checkpoints.length === previous.checkpoints.length &&
        branch.checkpoints.every((checkpoint, index) => checkpoint.id === previous.checkpoints[index].id &&
          checkpoint.number === previous.checkpoints[index].number);
    });
    branches = latest;
    if (sameStructure) {
      const entries = tree.querySelectorAll<HTMLButtonElement>('button[data-id]');
      let index = 0;
      for (const branch of branches) {
        updateTreeEntry(entries[index++], { kind: 'milestone', id: branch.id }, branch);
        for (const checkpoint of branch.checkpoints) {
          updateTreeEntry(entries[index++], { kind: 'checkpoint', milestoneId: branch.id, id: checkpoint.id }, checkpoint);
        }
      }
      updateProgress();
    } else {
      renderTree(applyCodeTree);
      showTreeMessage();
      if (current && versions.some(version => version.release_scope)) void refreshRelease(current);
    }
    return true;
  }

  function renderTree(applyCodeTree?: () => void): void {
    const focusKey = (button: Element) => button.getAttribute('data-id') ?? button.getAttribute('aria-controls') ??
      button.parentElement?.dataset.jobId;
    const focused = document.activeElement;
    const focusKeys = new Set<string>();
    if (focused && tree.contains(focused) && focused.matches('button')) {
      const key = focusKey(focused);
      if (key) focusKeys.add(key);
      // Fall back to the row entry or the nearest surviving ancestor.
      for (let row = focused.closest('li'); row && tree.contains(row); row = row.parentElement?.closest('li') ?? null) {
        for (const button of row.querySelectorAll(':scope > .roadmap-branch > button')) {
          const key = focusKey(button);
          if (key) focusKeys.add(key);
        }
      }
    }
    hideTooltip();
    codeLists.clear();
    function entry(item: Selection, record: RoadmapBranch | RoadmapBranch['checkpoints'][number]): HTMLLIElement {
      const li = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.id = record.id;
      button.className = 'roadmap-entry';
      const icon = document.createElement('span');
      icon.className = 'status-icon';
      icon.setAttribute('aria-hidden', 'true');
      const name = document.createElement('span');
      name.className = 'roadmap-entry-title';
      button.append(icon, name);
      if ('progress' in record || 'auto_release' in record) {
        const value = document.createElement('span');
        value.className = 'progress' in record ? 'roadmap-percentage' : 'auto-release-marker';
        button.append(value);
      }
      updateTreeEntry(button, item, record);
      button.addEventListener('click', () => void select(item));
      const row = document.createElement('div');
      row.className = 'roadmap-branch';
      row.append(button);
      li.append(row);
      return li;
    }

    function addBranch(li: HTMLLIElement, id: string, label: string, children: HTMLUListElement): HTMLButtonElement {
      const toggle = document.createElement('button');
      toggle.className = 'roadmap-toggle';
      toggle.type = 'button';
      toggle.setAttribute('aria-controls', children.id);
      function showChildren(): void {
        const expanded = !collapsed.has(id);
        children.hidden = toggle.hidden || !expanded;
        toggle.textContent = expanded ? '▾' : '▸';
        toggle.setAttribute('aria-expanded', String(expanded));
        toggle.setAttribute('aria-label', `${expanded ? 'Collapse' : 'Expand'} ${label}`);
      }
      toggle.addEventListener('click', () => {
        if (collapsed.has(id)) collapsed.delete(id);
        else collapsed.add(id);
        if (current) writePreference('roadmap-collapsed:' + current.id, [...collapsed].join(' '));
        if (tooltipEntry && children.contains(tooltipEntry)) hideTooltip();
        showChildren();
      });
      showChildren();
      li.firstElementChild!.prepend(toggle);
      li.append(children);
      return toggle;
    }

    tree.replaceChildren(...branches.map((branch) => {
      const li = entry({ kind: 'milestone', id: branch.id }, branch);
      if (branch.checkpoints.length) {
        const children = document.createElement('ul');
        children.id = 'milestone-children-' + branch.id;
        addBranch(li, branch.id, `M${branch.number}`, children);
        for (const checkpoint of branch.checkpoints) {
          const item: Selection = { kind: 'checkpoint', milestoneId: branch.id, id: checkpoint.id };
          const checkpointEntry = entry(item, checkpoint);
          const code = document.createElement('ul');
          code.className = 'roadmap-code-jobs';
          code.id = 'checkpoint-code-' + checkpoint.id;
          const toggle = addBranch(checkpointEntry, checkpoint.id, `M${branch.number}.${checkpoint.number}`, code);
          toggle.hidden = true;
          code.hidden = true;
          codeLists.set(checkpoint.id, { list: code, toggle, item });
          children.append(checkpointEntry);
        }
      }
      return li;
    }));
    updateTreeSelection();
    updateProgress();
    // Code jobs determine whether the rebuilt checkpoint toggles can receive focus.
    applyCodeTree?.();
    if (!focusKeys.size || document.activeElement !== document.body || tree.closest('[hidden]')) return;
    const buttons = [...tree.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
      .filter(button => !button.closest('[hidden]'));
    for (const key of focusKeys) {
      const replacement = buttons.find(button => focusKey(button) === key);
      if (!replacement) continue;
      replacement.focus({ preventScroll: true });
      return;
    }
    tree.tabIndex = -1;
    tree.focus({ preventScroll: true });
  }

  function updateProgress(): void {
    const counts = branches.reduce<Progress>((sum, branch) => ({
      accepted: sum.accepted + branch.progress.accepted,
      total: sum.total + branch.progress.total,
    }), { accepted: 0, total: 0 });
    const text = loaded ? `${changesOnly ? 'Changes' : versionId ? 'Version' : 'Project'} progress · ${formatProgress(counts)}` : '';
    if (progress.textContent !== text) progress.textContent = text;
  }

  function oldestUnpublished(): ProductVersion | undefined {
    return versions.find(version => !version.released_at);
  }

  function developmentView(checkpoint: Checkpoint | undefined): boolean {
    const oldest = oldestUnpublished();
    return !versionId || Boolean(oldest?.release_scope && oldest.id === versionId &&
      checkpoint?.project_version_id === versionId);
  }

  function selectedReleaseVersion(): ProductVersion | undefined {
    const selected = versionId || releaseFocus;
    return selected ? versions.find(version => version.id === selected) : oldestUnpublished() ?? versions.at(-1);
  }

  function renderRelease(): void {
    clearTimeout(releaseTimer);
    const version = selectedReleaseVersion();
    productRelease.hidden = !version?.release_scope;
    productReleaseAction.hidden = true;
    productReleaseNotes.hidden = true;
    if (!version?.release_scope) return;
    const release = version.release;
    const scope = version.release_scope;
    const eligible = version.id === oldestUnpublished()?.id && scope.total > 0 && scope.accepted === scope.total;
    const status = version.released_at
      ? 'Published ' + new Date(version.released_at).toLocaleString()
      : release?.state === 'blocked' ? 'Release blocked'
      : release?.state === 'queued' || release?.state === 'dispatched' ? 'Waiting for Git confirmation'
      : version.id !== oldestUnpublished()?.id ? 'Earlier version must be published first'
      : scope.total === 0 ? 'Release scope is empty'
      : scope.accepted !== scope.total ? 'Release scope is incomplete' : 'Ready to verify and publish';
    const text = [
      version.version, status, formatProgress(scope), release?.detail, release?.git_tag,
      release?.target_commit, release && 'Operation ' + release.id, release && 'Attempt ' + release.attempt,
    ].filter(Boolean).join(' · ');
    if (release?.state === 'queued' || release?.state === 'dispatched') pendingFeedback(productReleaseStatus, text);
    else feedback(productReleaseStatus, text, release?.state === 'blocked');
    productReleaseAction.hidden = locked || Boolean(version.released_at) || !eligible ||
      Boolean(release && release.state !== 'blocked');
    productReleaseAction.disabled = releaseSubmitting;
    productReleaseAction.textContent = release?.state === 'blocked' ? 'Recheck release' : 'Publish product version';
    if (release) {
      productReleaseNotes.hidden = false;
      productReleaseNotes.querySelector('pre')!.textContent = release.release_notes;
    }
    if (release?.state === 'queued' || release?.state === 'dispatched') {
      releaseTimer = setTimeout(() => { if (current) void refreshRelease(current); }, 1500);
    }
  }

  async function refreshRelease(project: Project): Promise<void> {
    try {
      const updated = await request<ProductVersion[]>(project, '/versions');
      if (current !== project) return;
      const changed = updated.some((version, index) => version.released_at !== versions[index]?.released_at);
      versions = updated;
      if (changed) renderVersions();
      else renderRelease();
    } catch (error) {
      if (current !== project) return;
      feedback(productReleaseStatus, (error as Error).message, true);
      releaseTimer = setTimeout(() => void refreshRelease(project), 1500);
    }
  }

  productReleaseAction.addEventListener('click', async () => {
    const project = current;
    const version = selectedReleaseVersion();
    if (!project || !version || productReleaseAction.hidden || releaseSubmitting) return;
    const retry = version.release?.state === 'blocked' ? version.release : undefined;
    if (!retry && !window.confirm(`Publish product version ${version.version} after verifying its consolidated Git commit?`)) return;
    releaseSubmitting = true;
    productReleaseAction.disabled = true;
    try {
      const release = await request<ProductRelease>(project, `/versions/${version.id}/release`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(retry ? { attempt: retry.attempt } : {}),
      });
      if (current !== project) return;
      productReleaseError.textContent = '';
      releaseFocus = version.id;
      versions = versions.map(row => row.id === version.id ? { ...row, release } : row);
      renderRelease();
    } catch (error) {
      if (current === project && selectedReleaseVersion()?.id === version.id) {
        productReleaseError.textContent = (error as Error).message;
      }
    } finally {
      releaseSubmitting = false;
      productReleaseAction.disabled = false;
    }
  });

  function renderVersions(): void {
    filter.replaceChildren(new Option('Latest overall', ''), ...versions.map((version, index) =>
      new Option(`${version.version} (${version.released_at ? 'published' : version.release_scope ? (oldestUnpublished()?.id === version.id ? 'unpublished' : 'planned') : index < versions.length - 1 ? 'historical' : 'version view'})`,
        version.id),
    ));
    filter.value = versionId;
    view.value = changesOnly ? 'changes' : 'all';
    createMilestone.hidden = locked || Boolean(versionId);
    newVersion.hidden = locked || Boolean(versionId);
    renderRelease();
  }

  function showTreeMessage(): void {
    feedback(treeMessage, branches.length ? '' : versionId ? (changesOnly ? 'No changes in this version.' : 'No checkpoints in this version.') : 'No milestones.');
  }

  async function load(project: Project, reopenId?: string, activateRoadmap = true, target?: DashboardTarget): Promise<void> {
    const requestGeneration = generation;
    loaded = false;
    progress.textContent = '';
    tree.hidden = true;
    setBusy(true);
    retry.hidden = true;
    pendingFeedback(treeMessage, 'Loading roadmap…');
    try {
      const [treeResult, versionResult] = await Promise.all([
        request<RoadmapBranch[]>(project, '/roadmap' + treeQuery()),
        request<ProductVersion[]>(project, '/versions'),
      ]);
      if (requestGeneration !== generation) return;
      branches = treeResult;
      versions = versionResult;
      loaded = true;
      renderVersions();
      renderTree();
      tree.hidden = false;
      setBusy(false);
      showTreeMessage();
      if (target) {
        const item = { kind: 'checkpoint' as const, id: target.checkpoint_id, milestoneId: target.milestone_id };
        await select(item, '', false, target.revision_id);
        if (target.job && current === project && record && 'revision_id' in record && record.revision_id === target.revision_id) {
          activateTab(jobsTab);
          jobs.open(target.job);
        }
        return;
      }
      if (!reopenId) return;
      for (const branch of branches) {
        if (branch.id === reopenId) {
          void select({ kind: 'milestone', id: reopenId }, '', activateRoadmap);
          break;
        }
        if (branch.checkpoints.some(checkpoint => checkpoint.id === reopenId)) {
          void select({ kind: 'checkpoint', id: reopenId, milestoneId: branch.id }, '', activateRoadmap);
          break;
        }
      }
    } catch (error) {
      if (requestGeneration !== generation) return;
      feedback(treeMessage, (error as Error).message, true);
      retry.hidden = false;
      setBusy(false);
    }
  }

  async function select(item: Selection, revision = '', activateRoadmap = true, targetRevision?: string): Promise<void> {
    const project = current;
    if (!project || busy || (!item.id && (locked || versionId))) return;
    const requestGeneration = ++generation;
    roadmapRefresh?.abort();
    historicalRevision = revision;
    if (activateRoadmap) openTab();
    const path = item.id ? itemPath(item) + query(revision || undefined) : '';
    if (failedItemPath !== path || !path) feedback(message, '');
    failedItemPath = '';
    openingItemPath = path;
    if (!item.id) {
      showEditor(item);
      number.focus();
      try {
        const suggestion = await request<{ number: number | null }>(project, itemPath(item) + '/next-number',
          { signal: AbortSignal.timeout(4500) });
        if (requestGeneration !== generation || number.value !== '') return;
        if (suggestion.number !== null) {
          number.value = String(suggestion.number);
          if (document.activeElement === number) number.select();
          return;
        }
        numberHint.textContent = 'No higher multiple of ten is available. Enter an unused number.';
      } catch {
        if (requestGeneration !== generation || number.value !== '') return;
        numberHint.textContent = 'Number suggestion unavailable. Enter an unused number.';
      }
      numberHint.hidden = false;
      return;
    }

    showEditor();
    selection = item;
    updateTreeSelection();
    heading.textContent = 'Opening roadmap item…';
    try {
      let result = await request<Milestone | Checkpoint>(project, path, { signal: AbortSignal.timeout(15_000) });
      if (requestGeneration !== generation) return;
      if (targetRevision && 'revision_id' in result && result.revision_id !== targetRevision) {
        historicalRevision = targetRevision;
        result = await request<Checkpoint>(project, itemPath(item) + query(targetRevision), { signal: AbortSignal.timeout(15_000) });
      }
      if (requestGeneration !== generation) return;
      showEditor(item, result);
      feedback(message, '');
    } catch (error) {
      if (requestGeneration !== generation) return;
      historicalRevision = '';
      failedItemPath = path;
      showEditor();
      actionFeedback((error as Error).message, true);
    } finally {
      if (requestGeneration === generation) openingItemPath = '';
    }
    void refreshRoadmap();
  }

  filter.addEventListener('change', changeView);
  view.addEventListener('change', changeView);
  function changeView() {
    if (!current || busy) return;
    ++generation;
    openingItemPath = '';
    failedItemPath = '';
    if (versionId !== filter.value) {
      versionId = filter.value;
      runInfo = undefined;
      runPanel.hidden = true;
      renderHistory();
    }
    void loadRun(current);
    changesOnly = Boolean(versionId) && view.value === 'changes';
    if (!versionId) view.value = 'all';
    releaseFocus = '';
    feedback(treeMessage, '');
    productReleaseError.textContent = '';
    renderRelease();
    historicalRevision = '';
    const reopen = selection?.id;
    branches = [];
    loaded = false;
    showEditor();
    renderTree();
    versionForm.hidden = true;
    feedback(versionMessage, '');
    feedback(message, '');
    void load(current, reopen);
  }

  newVersion.addEventListener('click', () => {
    if (locked || busy || versionId) return;
    versionName.value = '';
    versionForm.hidden = false;
    feedback(versionMessage, '');
    versionName.focus();
  });
  versionForm.querySelector('#product-version-cancel')!.addEventListener('click', () => {
    versionForm.hidden = true;
    newVersion.focus();
  });
  versionForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const project = current;
    if (!project || locked || busy || versionId) return;
    const requestGeneration = ++generation;
    setBusy(true);
    try {
      await request<ProductVersion>(project, '/versions', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ version: versionName.value }),
      });
      if (requestGeneration !== generation) return;
      versionForm.hidden = true;
      feedback(versionMessage, 'Product version created.');
      const reopen = selection?.id;
      historicalRevision = '';
      showEditor();
      await load(project, reopen);
    } catch (error) {
      if (requestGeneration === generation) feedback(versionMessage, (error as Error).message, true);
    } finally {
      if (requestGeneration === generation) setBusy(false);
    }
  });

  historyOpen.addEventListener('click', () => {
    if (selection?.id && historyPicker.value) void select(selection, historyPicker.value);
  });
  historyCurrent.addEventListener('click', () => {
    if (selection?.id) void select(selection);
  });
  addCheckpointVersion.addEventListener('click', async () => {
    const project = current;
    const item = selection;
    if (!project || !item?.id || !record || !('revision_id' in record)
      || busy || locked || versionId || historicalRevision || addCheckpointVersion.hidden) return;
    const target = draftVersion.value;
    const requestGeneration = ++generation;
    setBusy(true);
    pendingFeedback(message, 'Creating checkpoint version…');
    try {
      const result = await request<Checkpoint>(project, itemPath(item) + '/versions', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ project_version_id: target, revision_id: record.revision_id }),
      });
      if (requestGeneration !== generation) return;
      await load(project);
      if (requestGeneration !== generation) return;
      showEditor(item, result);
      actionFeedback('Checkpoint version created.');
    } catch (error) {
      if (requestGeneration === generation) actionFeedback((error as Error).message, true);
    } finally {
      if (requestGeneration === generation) setBusy(false);
    }
  });

  createMilestone.addEventListener('click', () => void select({ kind: 'milestone' }));
  addCheckpoint.addEventListener('click', () => {
    if (selection?.kind === 'milestone' && selection.id) {
      void select({ kind: 'checkpoint', milestoneId: selection.id });
    }
  });
  retry.addEventListener('click', () => {
    if (current) void load(current, selection?.id ?? readPreference('roadmap-selection:' + current.id) ?? undefined, Boolean(selection));
  });

  function setMovePending(value: boolean) {
    movePending = value;
    moveProject.disabled = moveVersion.disabled = moveMilestone.disabled = moveCancel.disabled = value;
    moveConfirm.disabled = value || !moveProject.value || !moveVersion.value || (moveMilestone.required && !moveMilestone.value);
  }

  function resetMovePreview() {
    moveToken = undefined;
    movePreview.replaceChildren();
    moveConfirm.textContent = 'Preview move';
    feedback(moveError, '');
  }

  move.addEventListener('click', async () => {
    const [project, item, draft] = [current, selection, record] as const;
    if (busy || move.hidden || !project || !item?.id || !draft) return;
    if ('revision_id' in draft ? hasDefinitionDraft(draft)
      : number.valueAsNumber !== draft.number || title.value !== draft.title || description.value !== draft.description) {
      actionFeedback('Save your changes before moving this item.', true);
      return;
    }
    const epoch = ++moveEpoch;
    moveMilestone.required = item.kind === 'checkpoint';
    moveMilestone.hidden = moveForm.querySelector<HTMLLabelElement>('label[for="roadmap-move-milestone"]')!.hidden = !moveMilestone.required;
    for (const select of [moveProject, moveVersion, moveMilestone]) select.replaceChildren();
    resetMovePreview();
    moveForm.querySelector<HTMLElement>('#roadmap-move-heading')!.textContent = 'Move ' + titleFor(item, draft) + ' to project';
    moveDialog.showModal();
    setMovePending(true);
    try {
      const response = await fetch('/api/projects');
      if (!response.ok) throw new Error('Destination projects are unavailable.');
      const projects: Project[] = await response.json();
      if (epoch !== moveEpoch || !moveDialog.open) return;
      const destinations = projects.filter(target => target.id !== project.id && !target.archived && !target.readonly);
      moveProject.replaceChildren(new Option('Choose a project', ''), ...destinations.map(target => new Option(target.name, target.id)));
      if (!destinations.length) feedback(moveError, 'No writable destination project is available.', true);
    } catch (error) {
      if (epoch === moveEpoch && moveDialog.open) feedback(moveError, (error as Error).message, true);
    } finally {
      if (epoch === moveEpoch && moveDialog.open) setMovePending(false);
    }
  });

  moveProject.addEventListener('change', async () => {
    const epoch = ++moveEpoch;
    const id = moveProject.value;
    resetMovePreview();
    moveVersion.replaceChildren();
    moveMilestone.replaceChildren();
    setMovePending(Boolean(id));
    if (!id) return;
    try {
      const target = { id };
      const [versions, milestones] = await Promise.all([
        request<ProductVersion[]>(target, '/versions'),
        moveMilestone.required ? request<RoadmapBranch[]>(target, '/roadmap') : [],
      ]);
      if (epoch !== moveEpoch || !moveDialog.open) return;
      const versionsOpen = versions.filter(version => !version.released_at && !version.release);
      moveVersion.replaceChildren(new Option('Choose a product version', ''), ...versionsOpen.map(version => new Option(version.version, version.id)));
      moveMilestone.replaceChildren(new Option('Choose a milestone', ''), ...milestones.map(milestone =>
        new Option(`M${milestone.number} – ${milestone.title}`, milestone.id)));
      if (!versionsOpen.length) feedback(moveError, 'The destination has no available unpublished product version.', true);
      else if (moveMilestone.required && !milestones.length) feedback(moveError, 'The destination has no milestone.', true);
    } catch (error) {
      if (epoch === moveEpoch && moveDialog.open) feedback(moveError, (error as Error).message, true);
    } finally {
      if (epoch === moveEpoch && moveDialog.open) setMovePending(false);
    }
  });

  for (const control of [moveVersion, moveMilestone]) control.addEventListener('change', () => {
    resetMovePreview();
    setMovePending(false);
  });
  moveCancel.addEventListener('click', () => moveDialog.close());
  moveDialog.addEventListener('cancel', event => { if (movePending) event.preventDefault(); });
  moveForm.addEventListener('submit', async event => {
    event.preventDefault();
    const [project, item] = [current, selection] as const;
    if (moveConfirm.disabled || !project || !item?.id) return;
    const epoch = ++moveEpoch;
    setMovePending(true);
    try {
      const result = await request<MovePreview & ({ confirmation: string } | { source_progress: Progress; target_progress: Progress })>(
        project, itemPath(item) + '/move', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ project_id: moveProject.value, project_version_id: moveVersion.value,
            milestone_id: moveMilestone.required ? moveMilestone.value : undefined, confirmation: moveToken }),
        });
      if (epoch !== moveEpoch || !moveDialog.open || selection !== item) return;
      if ('confirmation' in result) {
        moveToken = result.confirmation;
        movePreview.textContent = `${result.source} · ${result.before} → ${result.target} · Version ${result.version} · ${result.after}. ` +
          (item.kind === 'milestone' ? `${result.checkpoints.length} checkpoints. ` : '') + 'AutoRelease will be off.';
        moveConfirm.textContent = 'Confirm move';
      } else {
        const requestGeneration = ++generation;
        moveDialog.close();
        showEditor();
        await load(project);
        if (requestGeneration !== generation) return;
        actionFeedback(`Moved ${result.after} to ${result.target} · Version ${result.version}. ` +
          `${result.source} progress ${formatProgress(result.source_progress)} · ${result.target} progress ${formatProgress(result.target_progress)}.`);
      }
    } catch (error) {
      if (epoch !== moveEpoch || !moveDialog.open) return;
      resetMovePreview();
      feedback(moveError, (error as Error).message, true);
    } finally {
      if (epoch === moveEpoch && moveDialog.open) setMovePending(false);
    }
  });

  reactivate.addEventListener('click', async () => {
    const [project, item, checkpoint] = [current, selection, record] as const;
    if (busy || reactivate.hidden || !project || !item?.id || !checkpoint || !('revision_id' in checkpoint)) return;
    const requestGeneration = ++generation;
    setBusy(true);
    try {
      const next = await request<Checkpoint>(project, itemPath(item) + '/reactivate', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision_id: checkpoint.revision_id }),
      });
      if (requestGeneration !== generation) return;
      await load(project);
      if (requestGeneration !== generation) return;
      showEditor(item, next);
      actionFeedback(`Revision ${next.revision_number} is ready to edit. AutoRelease is off.`);
    } catch (error) {
      if (requestGeneration === generation) actionFeedback((error as Error).message, true);
    } finally {
      if (requestGeneration === generation) setBusy(false);
    }
  });

  function clearDevelopmentPreview() {
    previewRequest++;
    developmentApproval = undefined;
    developmentPreview.hidden = true;
    developmentConfirm.disabled = true;
    developmentLoad.disabled = false;
    feedback(developmentError, '');
  }
  developmentBase.addEventListener('input', clearDevelopmentPreview);
  developmentDialog.addEventListener('close', clearDevelopmentPreview);
  developmentDialog.querySelector('#development-cancel')!.addEventListener('click', () => developmentDialog.close());

  developmentLoad.addEventListener('click', async () => {
    const project = current;
    const item = selection;
    const target = record;
    if (!project || !item?.id || !target || !('revision_id' in target) || !developmentDialog.open) return;
    clearDevelopmentPreview();
    const attempt = previewRequest;
    developmentLoad.disabled = true;
    try {
      const result = await request<DevelopmentPreview>(project, itemPath(item) + '/development-preview', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ project_version_id: target.project_version_id, checkpoint_version_id: target.checkpoint_version_id,
          revision_id: target.revision_id, base_commit: developmentBase.value.trim() }),
      });
      if (attempt !== previewRequest || !developmentDialog.open) return;
      if (!result.plan_release || result.reconciliation_only) throw new Error('The plan or release state changed. Reopen the checkpoint.');
      const { planning, editable, metadata_editable, ...definition } = result.definition;
      developmentPreview.textContent = JSON.stringify({
        definition, criteria: planning?.criteria, workspace: result.workspace, plan: planning?.plan, binding: result.plan_release,
        release_contract: result.release_contract, execution_scope: result.execution_scope,
      }, null, 2);
      developmentPreview.hidden = false;
      developmentApproval = result;
      developmentConfirm.disabled = false;
    } catch (error) {
      if (attempt === previewRequest) feedback(developmentError, (error as Error).message, true);
    } finally {
      if (attempt === previewRequest) developmentLoad.disabled = false;
    }
  });

  release.addEventListener('click', () => {
    const checkpoint = record;
    if (!checkpoint || !('revision_id' in checkpoint) || busy || release.hidden) return;
    if (hasDefinitionDraft(checkpoint) || planEditor.hasDraft()) {
      actionFeedback('Save your changes before releasing the checkpoint.', true);
      return;
    }
    if (checkpoint.planning?.plan) {
      clearDevelopmentPreview();
      developmentBase.value = checkpoint.planning.release?.base_commit ?? '';
      developmentBase.readOnly = Boolean(checkpoint.planning.release);
      developmentDialog.showModal();
    } else void releaseCheckpoint();
  });
  developmentConfirm.addEventListener('click', () => {
    if (developmentApproval) void releaseCheckpoint(developmentApproval);
  });

  async function releaseCheckpoint(preview?: DevelopmentPreview) {
    const project = current;
    const item = selection;
    const checkpoint = record;
    if (!project || !item?.id || !checkpoint || !('revision_id' in checkpoint) || busy || release.hidden) return;
    if (hasDefinitionDraft(checkpoint) || planEditor.hasDraft()) {
      actionFeedback('Save your changes before releasing the checkpoint.', true);
      return;
    }
    const requestGeneration = ++generation;
    setBusy(true);
    developmentConfirm.disabled = true;
    try {
      const operation = await request<GitOperation>(project, itemPath(item) + '/git', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ project_version_id: checkpoint.project_version_id, revision_id: checkpoint.revision_id,
          ...(preview && { release: {
            checkpoint_version_id: preview.definition.checkpoint_version_id, workspace_id: preview.workspace.id,
            base_commit: preview.plan_release?.base_commit, target_fingerprint: preview.target_fingerprint,
            release_contract: preview.release_contract, execution_scope: preview.execution_scope,
          } }),
        }),
      });
      if (requestGeneration !== generation) return;
      const started = !preview && operation.revision_id === checkpoint.revision_id
        ? { ...checkpoint, status: 'in_progress' as const, editable: false, metadata_editable: false }
        : await request<Checkpoint>(project, itemPath(item) + query());
      if (requestGeneration !== generation) return;
      showEditor(item, started, true);
      showGit(operation);
      actionFeedback(`Released for development. ${gitLabels[operation.status]}.`);
      const latestTree = await request<RoadmapBranch[]>(project, '/roadmap' + treeQuery());
      if (requestGeneration === generation) {
        branches = latestTree;
        renderTree();
      }
    } catch (error) {
      if (requestGeneration === generation) {
        if (preview && developmentDialog.open) {
          clearDevelopmentPreview();
          feedback(developmentError, (error as Error).message, true);
        } else actionFeedback((error as Error).message, true);
      }
    } finally {
      if (requestGeneration === generation) setBusy(false);
    }
  }

  function openDiscardDialog(aside: boolean): void {
    const checkpoint = record;
    if (busy || (aside ? setAside.hidden : discard.hidden) || !checkpoint || !('revision_id' in checkpoint)) return;
    settingAside = aside;
    restartRevision = checkpoint.revision_id;
    restartHeading.textContent = aside ? `Set revision ${checkpoint.revision_number} aside to Planned`
      : `Discard revision ${checkpoint.revision_number} and start revision ${checkpoint.revision_number + 1}`;
    restartConfirm.textContent = aside ? 'Discard implementation and set aside' : 'Discard and start new revision';
    restartDefinition.hidden = restartDefinition.disabled = aside;
    restartReason.value = '';
    restartMessage.textContent = '';
    for (const { key, field } of restartControls) field.value = checkpoint[key] ?? '';
    if (!aside) restartDefinition.append(restartFields);
    restartDialog.showModal();
    restartReason.focus();
  }
  discard.addEventListener('click', () => openDiscardDialog(false));
  setAside.addEventListener('click', () => openDiscardDialog(true));
  restartForm.querySelector('#revision-restart-cancel')!.addEventListener('click', () => restartDialog.close());
  restartDialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
  restartDialog.addEventListener('close', () => { if (!restartDialog.open) restartFields.remove(); });

  restartForm.addEventListener('submit', async event => {
    event.preventDefault();
    const [project, item, checkpoint] = [current, selection, record] as const;
    if (busy || (settingAside ? setAside.hidden : discard.hidden) || !project || !item?.id || !checkpoint || !('revision_id' in checkpoint)) return;
    if (restartRevision !== checkpoint.revision_id) {
      restartMessage.textContent = 'The revision changed. Reopen this dialog to review the current revision.';
      return;
    }
    const requestGeneration = generation;
    setBusy(true);
    try {
      if (settingAside) {
        const queued = await request<GitOperation>(project, itemPath(item) + '/set-aside', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ revision_id: checkpoint.revision_id, confirm_discard: true, reason: restartReason.value }),
        });
        if (requestGeneration !== generation) return;
        restartDialog.close();
        showGit(queued);
        return;
      }
      const next = await request<Checkpoint>(project, itemPath(item) + '/discard', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          revision_id: checkpoint.revision_id, reason: restartReason.value,
          definition: Object.fromEntries(restartControls.map(({ key, field }) => [key, field.value])),
        }),
      });
      if (requestGeneration !== generation) return;
      showEditor(item, next);
      actionFeedback(`Revision ${next.revision_number} created.`);
    } catch (error) {
      if (requestGeneration === generation) restartMessage.textContent = (error as Error).message;
    } finally {
      if (requestGeneration === generation) setBusy(false);
    }
  });

  resume.addEventListener('click', async () => {
    const [project, item, checkpoint, operation] = [current, selection, record, currentGit] as const;
    if (busy || resume.hidden || !project || !item?.id || !checkpoint || !('revision_id' in checkpoint) || !operation ||
        !window.confirm(operation.set_aside ? 'Recheck the Git state and continue the confirmed worktree and branch removal?'
          : operation.prepare_retry
          ? 'Verify the workspace state and retry Git worktree preparation for this revision? The agent will check for clean state and re-attempt preparation.'
          : 'Recheck the Git state and continue the verified restart for this revision?')) return;
    const requestGeneration = generation;
    setBusy(true);
    try {
      const queued = await request<GitOperation>(project, itemPath(item) + '/resume', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision_id: checkpoint.revision_id, attempt: operation.attempt, prepare_retry: operation.prepare_retry }),
      });
      if (requestGeneration !== generation) return;
      feedback(message, '');
      showGit(queued);
    } catch (error) {
      if (requestGeneration === generation) actionFeedback((error as Error).message, true);
    } finally {
      if (requestGeneration === generation) setBusy(false);
    }
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const project = current;
    const item = selection;
    if (!project || !item || locked || busy || form.hidden || save.hidden) return;
    // Details can be hidden when submitting from Review.
    if (!number.checkValidity() || !title.checkValidity()) {
      activateTab(detailsTab);
      form.reportValidity();
      return;
    }
    const fields = {
      number: number.valueAsNumber, title: title.value,
      ...(item.kind === 'milestone' ? { description: description.value }
        : {
          ...(!autoRelease.parentElement!.hidden && (!record || !('revision_id' in record) ||
            autoRelease.checked !== record.auto_release) ? { auto_release: autoRelease.checked } : {}),
          ...Object.fromEntries(definitionControls.map(({ key, field }) => [key, field.value])),
          ...(record && 'revision_id' in record ? { revision_id: record.revision_id }
            : { project_version_id: (draftVersionLabel.hidden ? versions.at(-1)?.id : draftVersion.value) ?? null }),
        }),
    };
    const requestGeneration = ++generation;
    setBusy(true);
    pendingFeedback(message, 'Saving…');
    try {
      const record = await request<Milestone | Checkpoint>(project, itemPath(item), {
        method: item.id ? 'PUT' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(fields),
      });
      if (requestGeneration !== generation) return;
      if (item.kind === 'checkpoint' && !item.id && collapsed.delete(item.milestoneId)) {
        writePreference('roadmap-collapsed:' + project.id, [...collapsed].join(' '));
      }
      await load(project);
      if (requestGeneration !== generation) return;
      showEditor({ ...item, id: record.id }, record, true);
      actionFeedback(item.id ? 'Changes saved.' : item.kind === 'milestone' ? 'Milestone created.' : 'Checkpoint created.');
    } catch (error) {
      if (requestGeneration === generation) actionFeedback((error as Error).message, true);
    } finally {
      if (requestGeneration === generation) setBusy(false);
    }
  });

  return (project?: Project, target?: DashboardTarget) => {
    if (!target && current?.id === project?.id && current?.archived === project?.archived && current?.readonly === project?.readonly) return;
    ++generation;
    planner.close();
    current = project;
    ++workflowRequest;
    ++runRead;
    runInfo = undefined;
    renderHistory();
    runChoices = '';
    runPanel.hidden = true;
    runPanel.open = false;
    runStart.replaceChildren();
    runEnd.replaceChildren();
    runError.textContent = '';
    protection.hidden = true;
    retryPanel.hidden = true;
    renderedRetries = '';
    retryPending = false;
    retryMessage.textContent = '';
    savedLimit = undefined;
    ++usageRequest;
    budget.hidden = true;
    budget.open = false;
    usageData.replaceChildren();
    usageMessage.textContent = '';
    download.onclick = null;
    download.disabled = true;
    switching = readingWorkflow = false;
    enabled = null;
    workflow.hidden = false;
    workflow.disabled = true;
    workflow.textContent = 'Auto-Workflow · Loading…';
    workflow.removeAttribute('aria-pressed');
    workflowError.textContent = '';
    autoRelease.parentElement!.hidden = true;
    if (project) void syncWorkflow(project);
    openingItemPath = '';
    failedItemPath = '';
    locked = Boolean(project?.archived || project?.readonly);
    branches = [];
    versions = [];
    versionId = target?.project_version_id ?? '';
    if (project) void loadRun(project);
    changesOnly = false;
    releaseFocus = '';
    feedback(treeMessage, '');
    productReleaseError.textContent = '';
    historicalRevision = '';
    loaded = false;
    versionForm.hidden = true;
    feedback(versionMessage, '');
    renderVersions();
    collapsed = new Set((project && readPreference('roadmap-collapsed:' + project.id) || '').split(' ').filter(Boolean));
    renderTree();
    setBusy(false);
    showEditor();
    sidebar.hidden = !project;
    mode.textContent = [project?.archived && 'Archived', project?.readonly && 'Read-only'].filter(Boolean).join(' · ');
    mode.hidden = !locked;
    feedback(message, '');
    if (project) void load(project, readPreference('roadmap-selection:' + project.id) ?? undefined, false, target);
  };
}
