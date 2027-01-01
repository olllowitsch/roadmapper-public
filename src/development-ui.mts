import { feedback } from './feedback.mjs';
import { formatDuration, validationSummaryText } from './job-grid.mjs';
import type { ValidationJob, ValidationReport } from './milestone-validation.js';
import { checkpointSummary, checkpoints, details, element, validationReport, rawResult, type BacklogTarget } from './validation-report.mjs';

type Verdict = 'PASS' | 'FAIL' | 'BLOCKED' | 'OPEN';
type RunUsage = Awaited<ReturnType<typeof import('./usage.js').milestoneUsage>>;
type View = {
  id: string | null; generation: number; auto: boolean; stage: string; paused: boolean; stopped: boolean;
  detail: string | null; access: string; actions: string[]; candidate: string | null; target_commit: string | null;
  branch?: string; worktree?: string; operation_id?: string; base_commit?: string | null;
  description?: string; validation_job?: string | null;
  validation_summary?: { counts: Record<Verdict, number>; total: number };
  checkpoints: ValidationReport['checkpoints'];
  validation_report?: ValidationReport | null;
  attempts: (ValidationReport & { created_at: string; validation_summary?: ValidationJob['validation_summary'] })[];
  jobs: (ValidationJob & { status: string; title: string; result?: string | null; failure?: string | null; cancelling?: boolean })[];
  usage?: RunUsage | null;
};

export function runUsageLabel(stats: RunUsage) {
  return [
    stats.jobs + (stats.jobs === 1 ? ' job' : ' jobs'),
    stats.duration_ms === null ? 'Unknown duration' : formatDuration(BigInt(Math.round(stats.duration_ms))) +
      ' job time' + (stats.timed < stats.jobs ? ' (' + stats.timed + '/' + stats.jobs + ' timed)' : ''),
    (stats.known ?? 'Unknown') + ' measured tokens' + (stats.incomplete ? ' (' + stats.incomplete + ' incomplete jobs)' : ''),
    stats.reserved_api_microusd != null && 'API reservation ≤ ' + stats.reserved_api_microusd + ' µUSD',
    'Sessions · ' + stats.sessions.length,
  ].filter(Boolean).join(' · ');
}

const stages: Record<string, string> = {
  plan: 'PLAN', preparing: 'Preparing Git workspace', code_ready: 'Ready for CODE', coding: 'CODE',
  inspecting: 'Inspecting candidate', validate_ready: 'Ready for VALIDATE', validating: 'VALIDATE',
  decision: 'Personal decision', integrating: 'Integrating in Git', accepted: 'Accepted',
};

// Only the report lists are replaced. Keep disclosures and keyboard focus
// bound to the same entry when a job finishes or an attempt is added.
type OpenOutput = (run: string, job: string) => void;

function renderReports(host: HTMLElement, view: View, openOutput: OpenOutput, target?: BacklogTarget) {
  const open = new Set(Array.from(host.querySelectorAll<HTMLDetailsElement>('details[open]'), item => item.dataset.key));
  const focus = host.contains(document.activeElement) ? document.activeElement?.closest('details')?.dataset.key : undefined;
  const list = view.validation_report && view.validation_report.job_id === view.validation_job
    ? validationReport(view.validation_report, 'current', false, target) : checkpoints(view.checkpoints, 'current');
  list.id = 'development-checkpoints';
  const attempts = details('attempts', 'Validation history · ' + view.attempts.length);
  for (const attempt of view.attempts) {
    const summary = validationSummaryText({ ...(attempt.validation_summary ?? checkpointSummary(attempt.checkpoints)),
      historical: attempt.job_id !== view.validation_job });
    const entry = details(attempt.job_id, new Date(attempt.created_at).toLocaleString() + ' · ' + summary);
    entry.append(element('p', 'Candidate · ' + attempt.candidate), element('small', 'Job ' + attempt.job_id),
      validationReport(attempt, 'history', attempt.job_id !== view.validation_job, target));
    attempts.append(entry);
  }
  const jobs = details('jobs', 'Milestone jobs · ' + view.jobs.length);
  for (const job of view.jobs) {
    const summary = job.validation_summary && validationSummaryText(job.validation_summary);
    const entry = details('job/' + job.id, [job.job_type, job.status, job.title, summary].filter(Boolean).join(' · '));
    entry.append(button('Open job output', () => { if (view.id) openOutput(view.id, job.id); }),
      element('small', 'Job ' + job.id), job.job_type === 'VALIDATE' && job.result
        ? rawResult(job.result, job.id) : element('pre', job.result || job.failure || 'No result yet.'));
    jobs.append(entry);
  }
  host.replaceChildren(list);
  if (view.attempts.length) host.append(attempts);
  if (view.jobs.length) host.append(jobs);
  for (const node of host.querySelectorAll<HTMLDetailsElement>('details')) {
    node.open = open.has(node.dataset.key);
    if (focus && focus === node.dataset.key) node.querySelector('summary')!.focus({ preventScroll: true });
  }
}

function button(label: string, click: () => void) {
  const control = element('button', label);
  control.type = 'button';
  control.onclick = click;
  return control;
}

function editor(id: string, title: string, help: string) {
  const label = element('label', title);
  const field = element('textarea');
  field.rows = 2;
  field.id = label.htmlFor = id;
  field.autocomplete = 'off';
  const hint = element('small', help);
  hint.id = id + '-hint';
  field.setAttribute('aria-describedby', hint.id);
  const container = element('div');
  container.append(label, field, hint);
  return { container, field };
}

function startLabel(view: View) {
  if (!view.id) return 'Start milestone';
  if (view.stopped || view.paused) return 'Resume';
  if (view.stage === 'code_ready') return 'Start CODE';
  if (view.stage === 'validate_ready') return 'Start VALIDATE';
  return 'Start';
}

function nextStep(view: View) {
  if (view.stage === 'accepted') return 'Git integration confirmed.';
  if (!view.checkpoints.length) return 'No open checkpoints in this version.';
  if (view.actions.includes('start')) return view.id
    ? 'Next step · ' + startLabel(view)
    : 'Review the checkpoints and any required access before starting.';
  if (view.stage === 'integrating' && view.actions.includes('accept'))
    return 'Resolve the Git error, then retry integration of this candidate.';
  if (view.actions.includes('accept'))
    return 'Review the evidence, then accept the candidate or request a correction.';
  if (view.stopped || view.paused) return 'Waiting for the active operation to finish.';
  if (view.actions.includes('correct')) return 'Describe the correction for CODE.';
  if (view.stage === 'plan') return 'Check the plan and project permissions.';
  return 'Waiting for the agent. This view updates automatically.';
}

export function mountDevelopment(panel: HTMLElement, openOutput: OpenOutput, selectRun: (id: string | null) => void) {
  let session: ReturnType<typeof open> | undefined;
  function close() {
    session?.close();
    session = undefined;
    panel.replaceChildren();
    delete panel.dataset.stage;
    delete panel.dataset.stale;
  }
  function open(project: string, milestone: string, version: string, name: string, locked: boolean) {
    const url = '/api/projects/' + project + '/milestones/' + milestone + '/development?version=' + encodeURIComponent(version);
    let current: View | undefined;
    let saving = false;
    let stale = true;
    let activeRead: AbortController | undefined;
    let reportKey = '';
    let reportTarget: string | undefined;
    let autoEdited = false;
    let draftCandidate: string | undefined;
    const scope = new AbortController();
    const status = element('strong');
    status.setAttribute('role', 'status');
    const next = element('div');
    const shared = details('shared', 'Shared milestone description');
    const description = element('pre');
    shared.append(description);
    const problem = element('div');
    const notice = element('div');
    const connection = element('div');
    const access = editor('development-access', 'Required access (optional)',
      'Name the test service, permissions and how to obtain access. Never enter passwords, keys or tokens.');
    const correction = editor('development-instruction', 'Correction instruction',
      'CODE receives your instruction, current findings and evidence for all FAIL, BLOCKED and OPEN checkpoints and any others named in the findings. Suggestions stay separate.');
    access.field.maxLength = 8000;
    correction.field.maxLength = 32000;
    const toolbar = element('div');
    toolbar.className = 'development-actions';
    const autoLabel = element('label', ' Auto');
    const auto = element('input');
    auto.type = 'checkbox';
    auto.id = 'development-auto';
    autoLabel.prepend(auto);
    autoLabel.title = 'Continue CODE and VALIDATE automatically. Acceptance is always manual.';
    const buttons = new Map<string, HTMLButtonElement>();
    for (const [action, label] of [['start', 'Start'], ['pause', 'Pause'], ['stop', 'Stop'],
      ['review', 'Request REVIEW'], ['correct', 'Correct'], ['accept', 'Accept…']]) {
      const control = button(label, () => void submit(action));
      control.dataset.action = action;
      control.hidden = true;
      buttons.set(action, control);
      toolbar.append(control);
    }
    toolbar.append(autoLabel);
    const retry = button('Refresh status', () => void refresh());
    retry.hidden = true;
    const candidate = element('code');
    const usage = details('usage', '');
    usage.id = 'development-usage';
    const sessions = element('div');
    usage.append(sessions);
    const total = element('div');
    total.id = 'development-summary';
    const progress = element('progress');
    progress.setAttribute('aria-label', 'Checkpoints that passed VALIDATE');
    const report = element('div');
    const content = element('section');
    content.hidden = true;
    content.append(status, next, shared, access.container, correction.container, toolbar, notice, problem,
      candidate, usage, total, progress, report);
    panel.append(content, connection, retry);
    connection.textContent = 'Loading development status…';

    const can = (action: string) => !locked && !!current?.actions.includes(action);
    const conflict = () => draftCandidate !== undefined && draftCandidate !== current?.candidate;
    function controls() {
      if (!current) return;
      const plan = !current.id;
      auto.disabled = stale || saving || !can(plan ? 'start' : 'auto');
      autoLabel.hidden = !plan && !can('auto') && !current.auto;
      access.field.readOnly = saving || !plan || !can('start');
      correction.field.readOnly = saving || !can('correct');
      for (const [action, control] of buttons) {
        control.hidden = !can(action);
        control.disabled = stale || saving || action === 'correct' && conflict() ||
          action === 'accept' && !current.candidate;
      }
    }

    function revealReport(checkpoint = reportTarget) {
      reportTarget = checkpoint;
      if (!checkpoint || stale) return;
      reportTarget = undefined;
      const row = Array.from(report.querySelectorAll<HTMLDetailsElement>('#development-checkpoints [data-checkpoint]'))
        .find(node => node.dataset.checkpoint === checkpoint);
      if (!row) {
        feedback(notice, 'No validation report is available for this checkpoint in this version.');
        return;
      }
      row.open = true;
      const heading = row.querySelector('summary')!;
      heading.focus({ preventScroll: true });
      heading.scrollIntoView({ block: 'start' });
    }

    function render(view: View) {
      const first = !current;
      if (first || current?.id !== view.id) selectRun(view.id);
      usage.hidden = !view.id;
      if (view.id && (current?.id !== view.id || current?.base_commit !== view.base_commit ||
          JSON.stringify(current?.usage) !== JSON.stringify(view.usage))) {
        const stats = view.usage;
        const run = 'Milestone run · ' + view.id;
        const summary = usage.querySelector('summary')!;
        summary.textContent = stats ? runUsageLabel(stats) : 'Milestone run';
        const git = [view.operation_id && 'Git operation · ' + view.operation_id, view.branch && 'Branch · ' + view.branch,
          view.worktree && 'Worktree · ' + view.worktree, view.base_commit && 'Base · ' + view.base_commit];
        sessions.replaceChildren(element('p', run), ...git.filter(Boolean).map(line => element('p', line ?? '')),
          ...(stats?.sessions ?? []).map(session => element('p',
          [session.job_type, session.session_id, session.executor, session.provider, session.agent].filter(Boolean).join(' · '))));
      }
      current = view;
      stale = false;
      panel.dataset.stage = view.stage;
      delete panel.dataset.stale;
      if (content.hidden) notice.after(connection, retry);
      content.hidden = false;
      retry.hidden = true;
      feedback(connection, '');
      const job = view.jobs.find(j => j.status === 'running' || j.status === 'queued');
      const phase = job ? job.job_type + ' · ' + (job.cancelling ? 'Cancellation requested' : job.status)
        : stages[view.stage] ?? view.stage;
      status.textContent = [view.stopped ? 'Stopped' : view.paused ? 'Paused' : '', phase,
        view.auto ? 'Auto' : '', locked ? 'Read-only' : ''].filter(Boolean).join(' · ');
      next.textContent = locked ? 'This project is read-only.' : nextStep(view);
      shared.hidden = !view.description;
      if (description.textContent !== (view.description ?? '')) description.textContent = view.description ?? '';
      feedback(problem, view.detail ?? '', !!view.detail && !(view.detail.startsWith('Paused.') || view.detail.startsWith('Stopped.')));
      if (first || view.id) {
        auto.checked = view.auto;
        if (access.field.value !== view.access) access.field.value = view.access ?? '';
      } else if (!autoEdited) auto.checked = view.auto;
      access.container.hidden = !!view.id && !view.access;
      correction.container.hidden = !can('correct') && !correction.field.value;
      if (conflict()) feedback(notice, 'The candidate changed. Check the new evidence and edit your instruction before sending.', true);
      buttons.get('start')!.textContent = startLabel(view);
      buttons.get('accept')!.textContent = view.stage === 'integrating' ? 'Retry Git integration…' : 'Accept…';
      candidate.textContent = view.stage === 'accepted' && view.target_commit ? 'Integrated commit · ' + view.target_commit :
        view.candidate ? 'Candidate · ' + view.candidate : '';
      const summary = view.validation_summary ?? checkpointSummary(view.checkpoints);
      total.textContent = 'VALIDATE · Checkpoints · ' + validationSummaryText(summary);
      progress.max = summary.total || 1;
      progress.value = summary.counts.PASS;
      progress.hidden = !summary.total;
      const key = JSON.stringify([view.checkpoints, view.attempts, view.jobs, view.validation_job, view.validation_report]);
      if (reportKey !== key) {
        renderReports(report, view, openOutput, !locked && view.id ? { project, run: view.id } : undefined);
        reportKey = key;
      }
      controls();
      revealReport();
    }

    async function request(signal: AbortSignal, body?: object): Promise<View> {
      const response = await fetch(url, {
        signal: AbortSignal.any([signal, scope.signal, AbortSignal.timeout(10000)]),
        ...(body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
      });
      if (response.status === 401) throw new Error('Your session expired. Reload the page to sign in.');
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Request refused (HTTP ' + response.status + ').');
      return data;
    }

    async function refresh() {
      if (activeRead || saving || scope.signal.aborted) return;
      const read = activeRead = new AbortController();
      try {
        const view = await request(read.signal);
        if (!read.signal.aborted && !scope.signal.aborted) render(view);
      } catch (error) {
        if (read.signal.aborted || scope.signal.aborted) return;
        stale = true;
        panel.dataset.stale = 'true';
        retry.hidden = false;
        feedback(connection, 'Status unavailable. Refresh before continuing. ' + (error as Error).message, true);
        controls();
      } finally {
        if (activeRead === read) activeRead = undefined;
      }
    }

    async function submit(action: string) {
      const view = current;
      if (!view || saving || stale || !can(action) || scope.signal.aborted) return;
      const body = { action, id: view.id, generation: view.generation };
      if (action === 'correct') {
        if (conflict() || !correction.field.value.trim()) {
          feedback(notice, 'Enter a correction instruction for this candidate.', true);
          correction.field.focus();
          return;
        }
        Object.assign(body, { instruction: correction.field.value });
      } else if (action === 'start' && !view.id) {
        Object.assign(body, { auto: auto.checked, access: access.field.value });
      } else if (action === 'accept') {
        if (!view.candidate || !window.confirm([name, view.stage === 'integrating'
          ? 'Retry Git integration for this accepted candidate?' : 'Personally accept and integrate this candidate?',
          view.candidate, 'VALIDATE · Checkpoints · ' + validationSummaryText(view.validation_summary ?? checkpointSummary(view.checkpoints)),
          'This decision applies to all listed checkpoints, including any unresolved findings.'].join('\n'))) return;
        Object.assign(body, { candidate: view.candidate, confirmed: true });
      } else if (action === 'auto') Object.assign(body, { auto: auto.checked });
      activeRead?.abort();
      saving = true;
      controls();
      feedback(notice, 'Submitting…');
      try {
        const updated = await request(scope.signal, body);
        if (scope.signal.aborted) return;
        if (action === 'correct') {
          correction.field.value = '';
          draftCandidate = undefined;
        }
        feedback(notice, '');
        render(updated);
      } catch (error) {
        if (scope.signal.aborted) return;
        stale = true;
        feedback(notice, (error as Error).message + ' Check the refreshed status before retrying.', true);
      } finally {
        saving = false;
        if (!scope.signal.aborted) {
          controls();
          if (stale) void refresh();
        }
      }
    }
    auto.onchange = () => {
      if (current?.id) void submit('auto');
      else autoEdited = true;
    };
    correction.field.oninput = () => {
      if (conflict()) feedback(notice, '');
      draftCandidate = correction.field.value ? current?.candidate ?? undefined : undefined;
      controls();
    };
    return { version, close: () => scope.abort(), refresh, revealReport };
  }
  return {
    select(project: string, milestone: string, version: string, name: string, locked: boolean) {
      close();
      if (!version) {
        panel.textContent = 'Select a product version in the roadmap to view this milestone’s development plan.';
        return;
      }
      session = open(project, milestone, version, name, locked);
      void session.refresh();
    },
    get version() { return session?.version; },
    close,
    revealReport: (checkpoint: string) => session?.revealReport(checkpoint),
    refresh: () => session?.refresh(),
  };
}
