import type { ValidationReport } from './milestone-validation.js';
import { validationSummaryText } from './job-grid.mjs';

type Checkpoint = ValidationReport['checkpoints'][number];
type Verdict = Checkpoint['status'];
export type BacklogTarget = { project: string; run: string };

export function element<K extends keyof HTMLElementTagNameMap>(tag: K, text = '') {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

export function details(key: string, label: string) {
  const section = element('details');
  section.dataset.key = key;
  section.append(element('summary', label));
  return section;
}

function verdict(value: Verdict) {
  const node = element('strong', value);
  node.dataset.verdict = value;
  return node;
}

export function checkpointSummary(items: Checkpoint[]) {
  const counts = { PASS: 0, FAIL: 0, BLOCKED: 0, OPEN: 0 };
  for (const cp of items) counts[cp.status]++;
  return { counts, total: items.length };
}

export function checkpoints(items: Checkpoint[], prefix: string) {
  const list = element('div');
  for (const cp of items) {
    const key = prefix + '/' + cp.id;
    const row = details(key, '');
    row.dataset.checkpoint = cp.id;
    const summary = row.querySelector('summary')!;
    summary.append(verdict(cp.status), ' · ' + cp.number + ' · ' + cp.title);
    const requirement = element('pre', cp.requirement ?? cp.goal);
    requirement.dataset.requirement = '';
    const test = element('pre', cp.test_instruction ?? cp.practical_test ?? '');
    test.dataset.testInstruction = '';
    row.append(element('small', 'Revision ' + cp.revision), element('h4', 'Requirement'), requirement);
    if (cp.criteria.length === 1 && cp.criteria[0].text !== requirement.textContent)
      row.append(element('h4', 'Acceptance criteria'), element('pre', cp.criteria[0].text));
    row.append(element('h4', 'Test instruction'), test, element('h4', 'Evidence'));
    if (cp.criteria.length <= 1) {
      const evidence = element('pre', cp.evidence || cp.criteria[0]?.evidence || 'No evidence submitted.');
      evidence.dataset.evidence = '';
      row.append(evidence);
    } else {
      // Older frozen plans have independent observations. Show each without
      // treating those observations as separate checkpoints.
      for (const criterion of cp.criteria) {
        const item = element('div');
        item.dataset.criterion = criterion.id;
        const evidence = element('pre', criterion.evidence || 'No evidence submitted.');
        evidence.dataset.evidence = '';
        item.append(verdict(criterion.status), ' · ' + criterion.text, element('br'),
          element('small', criterion.id), evidence);
        row.append(item);
      }
    }
    list.append(row);
  }
  return list;
}

export function rawResult(value: string, job: string) {
  const section = details('raw/' + job, 'Original JSON');
  section.dataset.rawResult = '';
  section.append(element('pre', value));
  return section;
}

// Use the immutable job and position, never text or a client-supplied backlog entry.
function addSuggestion(host: HTMLElement, target: BacklogTarget, job: string, index: number) {
  const path = '/api/projects/' + encodeURIComponent(target.project) + '/milestone-runs/' + encodeURIComponent(target.run) +
    '/jobs/' + encodeURIComponent(job) + '/suggestions/' + index + '/backlog';
  const save = element('button', 'Add to backlog');
  save.type = 'button';
  const status = element('span');
  status.setAttribute('role', 'status');
  host.append(save, ' ', status);
  save.onclick = async () => {
    save.disabled = true;
    status.textContent = 'Saving…';
    try {
      const response = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: '{}', signal: AbortSignal.timeout(10000) });
      if (response.status === 401) throw new Error('Your session expired. Reload the page to sign in.');
      const entry = await response.json();
      if (!response.ok || !entry.id) throw new Error(entry.error || 'Could not save this suggestion.');
      status.textContent = 'Backlog entry · ' + entry.id;
      window.dispatchEvent(new CustomEvent('backlog-changed', { detail: target.project }));
    } catch (error) {
      status.textContent = (error as Error).message;
      save.disabled = false;
    }
  };
}

// The milestone already presents its candidate and checkpoint counts above the
// current report and each history entry. Result needs those labels inline.
export function validationReport(report: ValidationReport, location: 'current' | 'history' | 'result',
  historical: boolean, target?: BacklogTarget) {
  const host = element('section');
  host.dataset.validationReport = report.job_id;
  host.dataset.historical = String(historical);
  if (location === 'result') {
    const totals = validationSummaryText({ ...checkpointSummary(report.checkpoints), historical });
    host.append(element('strong', 'VALIDATE · Checkpoints · ' + totals), element('p', 'Candidate · ' + report.candidate));
  }
  if (location !== 'history') host.append(element('small', 'Job ' + report.job_id));
  host.append(element('p', 'VALIDATE does not grant personal acceptance.'));
  if (report.summary) {
    const summary = element('pre', report.summary);
    summary.dataset.summary = '';
    host.append(element('h3', 'Summary'), summary);
  } else host.append(element('p', 'Legacy report · Only checkpoint evidence is available.'));
  host.append(element('h3', 'Checkpoints'), checkpoints(report.checkpoints, location === 'current' ? 'current' : report.job_id));
  if (report.legacy || !report.summary) return host;

  const names = new Map(report.checkpoints.map(cp => [cp.id, cp.number + ' · ' + cp.title]));
  host.append(element('h3', 'Findings · ' + report.findings.length));
  if (!report.findings.length) host.append(element('p', 'No findings reported.'));
  for (const [index, finding] of report.findings.entries()) {
    const row = element('article');
    row.dataset.finding = String(index);
    const affected = element('ul');
    for (const id of finding.checkpoint_ids) {
      const item = element('li', names.get(id) ?? id);
      item.dataset.checkpointId = id;
      affected.append(item);
    }
    row.append(element('h4', 'Affected checkpoints'), affected);
    for (const [key, label] of [['problem', 'Problem'], ['cause', 'Cause'], ['recommendation', 'Recommendation']] as const) {
      const value = finding[key];
      if (!value) continue;
      const field = element('pre', value);
      field.dataset[key] = '';
      row.append(element('h4', label), field);
    }
    host.append(row);
  }

  host.append(element('h3', 'Suggestions · ' + report.suggestions.length));
  if (!report.suggestions.length) host.append(element('p', 'No suggestions reported.'));
  else host.append(element('p', 'Suggestions are optional. Adding one to the backlog does not start a job.'));
  for (const [index, suggestion] of report.suggestions.entries()) {
    const row = element('article');
    row.dataset.suggestion = String(index);
    row.append(element('h4', suggestion.title), element('pre', suggestion.description));
    if (target) addSuggestion(row, target, report.job_id, index);
    host.append(row);
  }
  return host;
}
