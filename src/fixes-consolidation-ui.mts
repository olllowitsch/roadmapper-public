import type { FixesApproval } from './fixes-consolidation.js';
import type { Checkpoint } from './roadmap.js';
import { feedback } from './feedback.mjs';

type Draft = FixesApproval['consolidation'];
type Preview = Pick<FixesApproval, 'fingerprint' | 'consolidation' | 'closures' | 'profiles' | 'severity'>;

function node<K extends keyof HTMLElementTagNameMap>(tag: K, value?: string) {
  const element = document.createElement(tag);
  if (value) element.textContent = value;
  return element;
}

function button(label: string) {
  const element = node('button', label);
  element.type = 'button';
  return element;
}

function renderPlan(panel: HTMLElement, value: Preview, findings: NonNullable<Checkpoint['fixes']>['findings']) {
  panel.replaceChildren();
  const packages = new Map(value.consolidation.plan.work_packages.map(pkg => [pkg.id, pkg]));
  for (const pkg of packages.values()) {
    const profile = value.profiles.package_profiles.find(entry => entry.id === pkg.id);
    const severity = value.severity[pkg.id];
    panel.append(node('h4', [pkg.order + '. ' + pkg.title, severity?.toUpperCase(), profile?.model, profile?.reasoning_effort].filter(Boolean).join(' · ')));
    const scope = node('dl');
    for (const [label, text] of [['Cause and goal', pkg.goal], ['Scope', pkg.scope], ['Exclusions', pkg.out_of_scope],
      ['Verification', pkg.verification], ['Expected artifacts', pkg.expected_artifacts]]) {
      scope.append(node('dt', label), node('dd', text));
    }
    const checks = node('ul');
    for (const test of value.consolidation.plan.core_tests.filter(test => test.work_package_id === pkg.id)) {
      checks.append(node('li', [test.id, test.preconditions, test.action, test.expected_result, test.evidence].join(' · ')));
    }
    panel.append(scope, checks);
  }
  const common = value.consolidation.plan.core_tests.filter(test => !test.work_package_id);
  if (common.length) {
    const checks = node('ul');
    for (const test of common)
      checks.append(node('li', [test.id, test.preconditions, test.action, test.expected_result, test.evidence].join(' · ')));
    panel.append(node('h4', 'Checkpoint-wide checks'), checks);
  }
  const assignments = node('ul');
  for (const item of value.consolidation.assignments) {
    const original = findings.find(finding => finding.id === item.finding);
    const proof = value.closures.find(proof => proof.finding === item.finding);

    const decision = item.action === 'correct' ? 'Correct in ' + packages.get(item.package)?.title :
      item.action === 'investigate' ? 'Investigate in check ' + item.test + (item.measurement ?
        ' · Authorize measurement of the final step · ' + JSON.stringify(item.measurement) : '') :
      item.action === 'defer' ? 'Defer · ' + item.reason :
      [proof?.decision === 'personal' ? 'Personally confirmed' : 'Historical assertion · MANUAL_REQUIRED', proof?.reason,
        proof?.check, proof?.action, proof?.expected_result, proof?.evidence,
        proof?.review.job, proof?.review.candidate].filter(Boolean).join(' · ');
    assignments.append(node('li', [original?.severity.toUpperCase(), original?.original.cause, item.finding, decision].filter(Boolean).join(' · ')));
  }
  panel.append(node('h4', 'Finding assignments'), assignments);
}

export function fixesConsolidationEditor(panel: HTMLElement) {
  const findings = node('div');
  const controls = node('div');
  const bound = node('p');
  const history = node('details');
  const priorPlan = node('section');
  history.append(node('summary', 'Historical finding decisions'), priorPlan);
  const actions = node('div');
  const propose = button('Request consolidation proposal');
  const load = button('Load consolidation proposal');
  const label = node('label', 'Consolidation draft (JSON)');
  const draft = node('textarea');
  draft.rows = 12;
  draft.spellcheck = false;
  const previewButton = button('Preview consolidation');
  const approve = button('Approve consolidation and release CODE packages');
  const status = node('p');
  status.setAttribute('role', 'status');
  const displayed = node('section');
  label.append(draft);
  actions.append(propose, load);
  const guidance = node('p', 'MANUAL_REQUIRED · REVIEW assertions alone cannot close findings. Assign a correction or investigation, or enter personal evidence for an earlier candidate below. For an automated check, bind an investigation to a package test with the original action and expectation. Its measurement needs metric (count or http_status), expected_value and ordered steps with source and argv. Only the last step supplies the number.');
  controls.append(actions, guidance, label, previewButton, status, displayed, approve);
  panel.append(bound, findings, history, controls);
  let key = '';
  let lastFindings: NonNullable<Checkpoint['fixes']>['findings'] = [];
  let release: Preview | undefined;
  let run: ((input: object) => Promise<unknown>) | undefined;
  let refresh: (() => Promise<void>) | undefined;
  let proposal: string | undefined;
  let busy = false;

  function clearPreview() {
    release = undefined;
    displayed.replaceChildren();
    approve.hidden = true;
  }
  function onClick(element: HTMLButtonElement, submit: () => Promise<void>) {
    element.addEventListener('click', () => {
      if (busy) return;
      const selected = key;
      busy = true;
      for (const control of [propose, load, approve, previewButton]) control.disabled = true;
      feedback(status, '');
      void submit().catch(error => {
        if (key === selected) feedback(status, (error as Error).message, true);
      }).finally(() => {
        busy = false;
        for (const control of [propose, load, approve, previewButton]) control.disabled = false;
      });
    });
  }
  onClick(propose, async () => {
    const selected = key;
    const result = await run!({ action: 'request' }) as { job: string };
    if (key !== selected) return;
    proposal = result.job;
    load.hidden = false;
    feedback(status, 'Proposal job queued. Load its result here when it finishes.');
  });
  onClick(load, async () => {
    const selected = key;
    const result = await run!({ action: 'load', job: proposal }) as { consolidation: Draft };
    if (key !== selected) return;
    draft.value = JSON.stringify(result.consolidation, null, 2);
    clearPreview();
  });
  draft.addEventListener('input', clearPreview);
  onClick(previewButton, async () => {
    const selected = key;
    const source = draft.value;
    clearPreview();
    const result = await run!({ action: 'preview', consolidation: JSON.parse(source) }) as Preview;
    if (key !== selected || source !== draft.value) return;
    renderPlan(displayed, result, lastFindings);
    release = result;
    approve.textContent = release.consolidation.plan.work_packages.length ?
      'Approve consolidation and release CODE packages' : 'Approve finding decisions';
    approve.hidden = false;
  });
  onClick(approve, async () => {
    if (!release) return;
    const { fingerprint, consolidation } = release;
    await run!({ action: 'release', fingerprint, consolidation });
    await refresh?.();
  });

  return (checkpoint?: Checkpoint, writable = false, submit?: (input: object) => Promise<unknown>, reload?: () => Promise<void>) => {
    const state = checkpoint?.fixes;
    panel.hidden = !state;
    if (!state) { key = ''; return; }
    const selected = [checkpoint?.revision_id, state.review?.job, state.basis_hash, state.approval?.fingerprint, state.approval_current, writable].join('/');
    const approval = state.approval;
    const currentApproval = state.approval_current;
    if (selected !== key) {
      key = selected;
      lastFindings = [];
      draft.value = '';
      proposal = undefined;
      clearPreview();
      feedback(status, '');
    }
    run = submit;
    refresh = reload;
    const model = state.proposal;
    if (model && model.basis_hash === state.basis_hash) proposal = model.job;
    load.hidden = !proposal;
    const editable = writable && !currentApproval && checkpoint?.status === 'concept' && state.ready;
    controls.hidden = !currentApproval && !editable;
    actions.hidden = guidance.hidden = label.hidden = previewButton.hidden = !editable;
    if (!editable) approve.hidden = true;
    const labelText = state.review ? 'Reviewed candidate ' + state.review.candidate + ' · REVIEW ' + state.review.job :
      'Waiting for the regular checkpoints and their first verified Milestone REVIEW.';
    bound.textContent = labelText + (state.basis_hash ? ' · Basis ' + state.basis_hash :
      state.review ? ' · Consolidation basis unavailable' : '') +
      (approval && !currentApproval ? ' · Earlier consolidation approval · Basis ' + approval.binding.basis_hash : '');
    if (JSON.stringify(lastFindings) !== JSON.stringify(state.findings) || !findings.firstChild) {
      lastFindings = state.findings;
      const closed = new Set(currentApproval ? approval?.closures.map(item => item.finding) : []);
      findings.replaceChildren(node('h3', 'Open findings · ' + state.findings.filter(item => !closed.has(item.id)).length));
      for (const item of state.findings) {
        const detail = node('details');
        const summary = node('summary', [item.source === 'checkpoint' ? 'Checkpoint REVIEW' : 'Milestone REVIEW',
          item.severity.toUpperCase(), item.original.cause, closed.has(item.id) && 'Personally confirmed'].filter(Boolean).join(' · '));
        const evidence = node('pre', JSON.stringify(item, null, 2));
        evidence.className = 'job-output';
        detail.append(summary, evidence);
        if (editable && state.review && item.candidate !== state.review.candidate && item.severity !== 'critical') {
          const record = button('Add personal decision to draft');
          onClick(record, async () => {
            const value: Draft = draft.value.trim() ? JSON.parse(draft.value) :
              { plan: { work_packages: [], core_tests: [] }, assignments: [] };
            const reason = window.prompt('Why is ' + item.id + ' resolved on ' + state.review!.candidate + '?');
            if (!reason?.trim()) return;
            const observation = window.prompt('Personal evidence · record the test step, source and observed result');
            if (!observation?.trim()) return;
            value.assignments = value.assignments.filter(row => row.finding !== item.id);
            value.assignments.push({ action: 'manual', finding: item.id, binding: state.basis_hash!,
              reason, evidence: observation });
            draft.value = JSON.stringify(value, null, 2);
            clearPreview();
            feedback(status, 'Personal decision added to the draft. Preview and approve to record it.');
          });
          detail.append(record);
        }
        findings.append(detail);
      }
    }
    history.hidden = !approval || currentApproval;
    if (approval && !currentApproval) renderPlan(priorPlan, approval, state.findings);
    if (approval && currentApproval && !release) renderPlan(displayed, approval, state.findings);
  };
}
