import { routingText } from './provider-ui.mjs';
import { ollamaSummary, ollamaMessage, claudeMessage, onCatalogExpiry, staleCatalog } from './health-ui.mjs';
import { jsonDisplay } from './json-display.mjs';
import { element, rawResult, validationReport, type BacklogTarget } from './validation-report.mjs';
import type { ValidationReport } from './milestone-validation.js';
import { PanelLayout } from '@brosoft/ui/layout';
import { readPreference, writePreference } from './ui-storage.mjs';
import { feedback } from './feedback.mjs';
import type { EscalatedRetry } from './ai-profiles.js';
import type { SessionContext } from './session-context.js';
import type { Project } from './projects.js';
import type { ContextDocument, ContextSummary } from './project-contexts.js';
import type { Workspace } from './workspaces.js';
import { jobSnapshot, isActive, jobDuration, jobStatusLabel, localTime, missing, mountJobGrid, paintJobStatus,
  resolutionFields, startResolution, visualJobStatus, type Job } from './job-grid.mjs';

const lifetime: Record<string, string> = { job: 'New session per job', checkpoint: 'Per checkpoint revision',
  milestone: 'Per milestone', product_version: 'Per product version', project: 'Per project' };

type OutputChange = { text: string } | { append: string };
type JobOwner = { revision: string } | { run: string };
type JobDetails = Job & {
  validation_report?: ValidationReport | null;
  executor_error?: { code: string; preflight?: { code: string; phase: string; action: string } } | null;
  review_diagnostic?: string | null;
  dispatch_wait?: string | null;
  package_receipt?: { detail?: string; commands?: { id: string; exit_code: number; runner: string;
    start_candidate?: string; end_candidate?: string; candidate?: string; command: string }[] } | null;
  auto_review?: { state: string; detail?: string; job_id?: string };
  workspace_name: string;
  isolated_test_status?: string | null;
  codex_finished_at?: string | null;
  isolated_test?: {
    plan_version: number;
    authorized_at: string | null;
    finished_at: string | null;
    result: { reason: string } | null;
  };
  working_directory: string;
  assignment_text?: string | null;
  session_context?: SessionContext;
  measurement_gap?: boolean;
  token_usage?: { known: number | string | null; complete: boolean; delta: Record<string, number>;
    prior_gap?: boolean; unallocated_delta?: Record<string, number>;
    events?: { sequence: number; end_sequence?: number; type: string; usage: Record<string, number> }[] } | null;
  ai_profile?: { routing?: import('./provider-policy.js').Routing; strategy: string; version: number; source: Record<string, string>; escalation?: EscalatedRetry } | null;
  prompt: string;
  context_snapshot: Pick<ContextDocument, 'id' | 'name' | 'content' | 'updated_at'>[] | null;
  session_id: string | null;
  definition_snapshot?: Record<string, unknown> | null;
  result: string | null;
  output_order: number[] | null;
  stdout?: OutputChange;
  stderr?: OutputChange;
  stdout_truncated: boolean;
  stdout_purged_at?: string | null;
  stderr_truncated: boolean;
};

function sameJobState(row: Job, detail: JobDetails) {
  const lifecycle = ['id', 'waiting_for_input', 'execution_id', 'executor', 'provider', 'resolved_provider', 'status', 'started_at', 'finished_at', 'exit_code', 'failure', 'cancel_requested_at', 'session_id'] as const;
  const left = startResolution(row);
  const right = startResolution(detail);
  const value = (field?: { value?: string; source: string }) => field?.value;
  // The job's start resolution and final token usage are committed with their
  // respective lifecycle changes. Both streams must represent that same state.
  return lifecycle.every(key => row[key] === detail[key]) &&
    Boolean(row.tokens) === Boolean(detail.token_usage) &&
    row.observed?.status === detail.observed?.status &&
    row.validation_summary?.historical === detail.validation_summary?.historical &&
    (row.job_type !== 'REVIEW' || visualJobStatus(row).title === visualJobStatus(detail).title) &&
    left?.cli_version === right?.cli_version &&
    resolutionFields.every(key => row[key] === detail[key] &&
      left?.[key].source === right?.[key].source &&
      value(left?.[key]) === value(right?.[key]));
}

const failures: Record<string, string> = {
  workspace_unavailable: 'Workspace is unavailable to the agent. Check directory access and use a canonical path without symlinks.',
  codex_profile_conflict: 'The resolved executor configuration conflicts with this profile. Check legacy sandbox settings and inherited permissions.',
  codex_profile_external_tools: 'Enabled external tools conflict with the selected local execution profile.',
  codex_model_unavailable: 'The executor could not confirm the requested model and reasoning effort.',
  codex_profile_unsupported: 'This agent cannot run the selected execution profile. Check the agent and executor versions and, for development, the test-host provisioning.',
  sandbox_start_failed: 'The agent could not start the executor.',
  codex_session_unavailable: 'The CLI session, configuration or candidate no longer matches the saved binding. Start a fresh session.',
  execution_interrupted: 'Execution was interrupted. The agent recovered the saved output.',
  codex_protocol_error: 'The executor did not confirm a complete result.',
};

function setText(view: HTMLElement, value: string) {
  if (view.textContent !== value) view.textContent = value;
}

type Delivery = {
  bytes: number; characters: number; order_bytes: number; limits: { order_bytes: number; prompt_bytes: number };
  tokens: { low: number; high: number; method: string }; session_tokens: number | null;
  model_context: { status: 'known' | 'observed' | 'unknown' | 'not_applicable'; tokens: number | null; source: string; observed_at?: string | null };
  share_percent: { low: number; high: number } | null; warnings: string[];
};

// Sizes are exact UTF-8 and JSON byte counts. Tokens and context use are labeled estimates.
export function deliveryText(d: Delivery | undefined) {
  if (!d) return '';
  const n = (value: number) => value.toLocaleString();
  const c = d.model_context;
  const context = c.status === 'not_applicable' ? c.source : c.tokens === null ? 'Model context unknown · ' + c.source
    : (c.status === 'known' ? 'Known model context ' : 'Last reported model context ') + n(c.tokens) + ' tokens · ' + c.source +
      (c.observed_at ? ' · ' + localTime(c.observed_at) : '') +
      (d.share_percent ? ' · estimated use ' + d.share_percent.low + '–' + d.share_percent.high + ' %' : '');
  return ['Delivery · ' + n(d.bytes) + ' bytes UTF-8 · ' + n(d.characters) + ' characters · agent order ' +
      n(d.order_bytes) + ' of ' + n(d.limits.order_bytes) + ' bytes',
    c.status === 'not_applicable' ? '' : 'Estimated tokens ≈ ' + n(d.tokens.low) + '–' + n(d.tokens.high) + ' (' + d.tokens.method + ')' +
      (d.session_tokens !== null ? ' plus ' + n(d.session_tokens) + ' reported tokens of the resumed session' : ''),
    context, ...d.warnings.map(warning => 'Warning · ' + warning)].filter(Boolean).join('\n');
}

export function mountJobs(panel: HTMLElement, changed: () => void) {
  const fields = panel.querySelector<HTMLFieldSetElement>('#helper-fields')!;
  const kind = 'HELPER';
  const workspace = panel.querySelector<HTMLSelectElement>('#helper-workspace')!;
  const executor = panel.querySelector<HTMLSelectElement>('#helper-kind')!;
  const provider = panel.querySelector<HTMLSelectElement>('#job-provider')!;
  const model = panel.querySelector<HTMLInputElement>('#helper-model-input')!;
  const reasoning = panel.querySelector<HTMLSelectElement>('#helper-reasoning-input')!;
  const cliReasoning = Array.from(reasoning.options, option => ({ value: option.value, label: option.text }));
  const context = panel.querySelector<HTMLSelectElement>('#helper-context-input')!;
  const title = panel.querySelector<HTMLInputElement>('#helper-title')!;
  const prompt = panel.querySelector<HTMLTextAreaElement>('#helper-prompt')!;
  const start = panel.querySelector<HTMLButtonElement>('#helper-start')!;
  const cancel = panel.querySelector<HTMLButtonElement>('#helper-cancel')!;
  const cancelError = panel.querySelector<HTMLElement>('#helper-cancel-error')!;
  const dismissCancelError = panel.querySelector<HTMLButtonElement>('#helper-cancel-dismiss')!;
  const result = panel.querySelector<HTMLElement>('#helper-result')!;
  const roadmap = panel.closest<HTMLElement>('#roadmap-panel')!;
  const message = panel.querySelector<HTMLElement>('#helper-message')!;
  const workspaceError = panel.querySelector<HTMLElement>('#helper-workspace-error')!;
  const contextError = panel.querySelector<HTMLElement>('#helper-context-error')!;
  const streamError = panel.querySelector<HTMLElement>('#helper-stream-error')!;
  const output = (id: string) => panel.querySelector<HTMLElement>(id)!;
  const dialog = panel.querySelector<HTMLDialogElement>('#job-dialog')!;
  const create = output('#job-new');
  const startError = output('#job-start-error');
  create.addEventListener('click', () => {
    startError.textContent = '';
    dialog.showModal();
    loadProfile(true);
    void loadWorkspaces();
    if (executor.value !== 'shell') void loadContexts();
  });
  output('#job-close').addEventListener('click', () => dialog.close());

  const host = output('#job-layout');
  const saved = Number(readPreference('jobs-height'));
  const height = Number.isFinite(saved) && saved >= 90 ? saved : 200;
  host.style.setProperty('--jobs-height', height + 'px');
  const layout = new PanelLayout({
    rows: [
      { id: 'jobs', height, minHeight: 90, resizable: true, scroll: 'none' },
      { id: 'jobDetails', height: 'fill', minHeight: 78, scroll: 'none' },
    ],
    onEvent(event) {
      if (event.type !== 'resizeEnd') return;
      const pixels = layout.getState().sizes.jobs;
      host.style.setProperty('--jobs-height', pixels + 'px');
      writePreference('jobs-height', String(pixels));
    },
  }).mount(host);
  layout.setContent('jobs', output('#job-grid')).setContent('jobDetails', result);

  const tabs = Array.from(result.querySelectorAll<HTMLButtonElement>('#job-tabs button'));
  const showResult = jsonDisplay(output('#helper-summary'), output('#helper-result .job-toolbar'));
  const showDefinition = jsonDisplay(output('#code-definition'), output('#code-definition-label'));
  const combined = output('#job-output');
  for (const [index, tab] of tabs.entries()) {
    tab.addEventListener('click', () => {
      for (const button of tabs) {
        button.tabIndex = button === tab ? 0 : -1;
        button.setAttribute('aria-selected', String(button === tab));
        output('#' + button.getAttribute('aria-controls')).hidden = button !== tab;
      }
    });
    tab.addEventListener('keydown', event => {
      const next = { ArrowLeft: (index + tabs.length - 1) % tabs.length, ArrowRight: (index + 1) % tabs.length,
        Home: 0, End: tabs.length - 1 }[event.key];
      if (next === undefined) return;
      event.preventDefault();
      tabs[next].click();
      tabs[next].focus();
    });
  }

  let streams = { stdout: '', stderr: '' };
  function receiveOutput(job: JobDetails) {
    for (const key of ['stdout', 'stderr'] as const) {
      const change = job[key];
      if (change) streams[key] = 'text' in change ? change.text : streams[key] + change.append;
    }
  }
  function renderOutput(job: JobDetails) {
    const top = combined.scrollTop;
    const left = combined.scrollLeft;
    const follow = !combined.hidden && combined.scrollHeight - combined.clientHeight - top <= 1;
    const offsets = { stdout: 0, stderr: 0 };
    let index = 0;
    function segment(stream: string, value: string) {
      if (!value) return;
      let span = combined.children[index++] as HTMLElement | undefined;
      if (!span) {
        span = document.createElement('span');
        combined.append(span);
      }
      if (span.dataset.stream !== stream) span.dataset.stream = stream;
      const text = span.firstChild;
      if (text instanceof Text && value.startsWith(text.data)) {
        if (value.length > text.length) text.appendData(value.slice(text.length));
      } else setText(span, value);
    }
    if (job.stdout_purged_at) {
      streams.stdout = '';
      segment('notice', 'AI stdout removed after checkpoint acceptance. The result is retained.\n');
    } else if (!job.output_order && streams.stdout && streams.stderr) {
      segment('notice', 'Legacy output · stream order unavailable (stdout, then stderr)\n');
    }
    for (const size of job.output_order ?? [streams.stdout.length, -streams.stderr.length]) {
      const key = size < 0 ? 'stderr' : 'stdout';
      const start = offsets[key];
      offsets[key] += Math.abs(size);
      segment(key, streams[key].slice(start, offsets[key]));
    }
    while (combined.children.length > index) combined.lastElementChild!.remove();
    if (!combined.hidden) {
      combined.scrollTop = follow ? combined.scrollHeight : top;
      combined.scrollLeft = left;
    }
  }
  const codexDetails = panel.querySelectorAll<HTMLElement>('[data-codex-detail]');
  let base = '';
  let projectPath = '';
  let projectName = '';
  let backlogTarget: BacklogTarget | undefined;
  let scope = 0;
  let active = false;
  let starting = false;
  let helperExecutor = 'shell';
  let helperWorkspace = '';
  let listReady = false;
  let requestedJob = '';
  let selected = '';
  let selectionGeneration = 0;
  const cancelling = new Set<string>();
  let detail: JobDetails | undefined;
  let paintedDetail: JobDetails | undefined;
  let listStream: EventSource | undefined;
  let detailStream: EventSource | undefined;
  let jobs: Job[] = [];
  let snapshot: ReturnType<typeof jobSnapshot> | undefined;
  let rendered: typeof snapshot;
  let lastMessage = '';
  let polling = false;
  const enqueued = new Map<string, Job>();

  type Options = {
    executor_contract: boolean;
    catalog: { executors: import('./executors.js').Matrix; agent_id: string; name: string; source: string; catalog_at: string | null; stale: boolean;
      models: { model: string; efforts: string[] }[] | null };
  };
  const preview = panel.querySelector<HTMLButtonElement>('#job-preview')!;
  const previewText = panel.querySelector<HTMLTextAreaElement>('#job-preview-text')!;
  const previewSize = panel.querySelector<HTMLElement>('#job-preview-size')!;
  let previewHash: string | undefined;
  const promptSize = panel.querySelector<HTMLElement>('#helper-prompt-size')!;
  const count = (value: number) => value.toLocaleString();
  // Bytes are the technical unit of the server limit; characters only inform.
  function showPromptSize() {
    const bytes = new TextEncoder().encode(prompt.value).length;
    promptSize.textContent = prompt.value ? count([...prompt.value].length) + ' characters · ' + count(bytes) +
      ' bytes UTF-8 · technical maximum ' + count(Number(promptSize.dataset.limit)) + ' bytes' : '';
  }
  prompt.addEventListener('input', showPromptSize);
  let options: Options | undefined;
  let profileKey = '';
  let loading = false;
  let requestNumber = 0;
  let previewNumber = 0;
  function clearPreview() {
    ++previewNumber;
    previewHash = undefined;
    previewText.value = previewSize.textContent = '';
    previewText.hidden = previewSize.hidden = true;
  }
  dialog.addEventListener('input', clearPreview);
  let cancelExpiry: (() => void) | undefined;
  function showCatalog(selectedEffort = reasoning.value) {
    const data = options?.catalog;
    if (!data) return;
    const cap = data.executors?.find(c => c.executor === executor.value && c.provider === (provider.value || null));
    const models = cap?.models ?? (executor.value === 'codex' ? data.models : null);
    output('#model-options').replaceChildren(...(models ?? []).map(item => new Option(item.model, item.model)));
    const efforts = models?.find(item => item.model === model.value)?.efforts;
    const availableEfforts = executor.value === 'ollama'
      ? cliReasoning.filter(option => option.value === '' || efforts?.some(e => e === option.value))
      : cliReasoning;
    reasoning.replaceChildren(...availableEfforts.map(option =>
      new Option(executor.value === 'ollama' && !option.value ? 'Local default'
        : executor.value === 'ollama' && option.value === 'none' ? 'Off' : option.label, option.value)));
    if (executor.value === 'ollama' && selectedEffort && !availableEfforts.some(option => option.value === selectedEffort))
      reasoning.add(new Option(selectedEffort + ' (unsupported)', selectedEffort));
    reasoning.value = selectedEffort;
    if (executor.value !== 'codex') {
      output('#model-note').textContent = cap ? [data.name, ollamaSummary(cap) ?? claudeMessage(cap.status) ?? cap.executor,
        efforts?.length && 'Reported efforts ' + efforts.join(', '), cap.features.join(', '), 'Tokens ' + cap.tokens,
        'Quota ' + cap.quota].filter(Boolean).join(' · ') : 'Selected adapter unavailable.';
      return;
    }
    const match = data.models?.find(item => item.model === model.value);
    const stale = staleCatalog(data);
    const status = !data.catalog_at ? 'No catalog' : stale ? 'Stale catalog'
      : !data.models?.length ? 'Catalog unavailable' : 'Reported catalog';
    output('#model-note').textContent = [data.name, data.source, status, data.catalog_at && localTime(data.catalog_at),
      match?.efforts.length ? 'Reported efforts: ' + match.efforts.join(', ') : 'Efforts unknown',
      'Access unverified. Free entry allowed.'].filter(Boolean).join(' · ');
  }
  for (const control of [model, reasoning]) control.addEventListener('input', () => showCatalog());
  output('#model-default').onclick = () => {
    model.value = '';
    model.dispatchEvent(new Event('input', { bubbles: true }));
  };

  function providers(value = '') {
    const available = options?.catalog.executors.filter(c => c.executor === executor.value && c.roles.some(r => r === kind)) ?? [];
    const ids = new Set(available.map(c => c.provider ?? ''));
    if (executor.value === 'codex' || value) ids.add(value);
    provider.replaceChildren(...[...ids].map(id => new Option(id || 'CLI default · unknown', id)));
    if (ids.has(value)) provider.value = value;
  }

  function loadProfile(refresh = false) {
    if (!dialog.open) return;
    const key = executor.value !== 'shell' && workspace.value
      ? [scope, kind, workspace.value, workspace.selectedOptions[0]?.dataset.agent].join('/') : '';
    if (key === profileKey && !refresh) return;
    const number = ++requestNumber;
    if (key !== profileKey) {
      model.value = reasoning.value = '';
    }
    cancelExpiry?.();
    profileKey = key;
    clearPreview();
    options = undefined;
    output('#model-options').replaceChildren();
    preview.hidden = true;
    output('#model-note').textContent = key ? 'Loading model catalog…' : 'Select a workspace for model suggestions.';
    loading = Boolean(key);
    if (loading) start.disabled = true;
    if (!key) return;
    void request<Options>(projectPath + '/ai-profiles/' + workspace.value, { signal: AbortSignal.timeout(5000) }).then(data => {
      if (number !== requestNumber) return;
      options = data;
      const selected = executor.value;
      const ids = new Set(['codex', selected]);
      if (data.executor_contract) for (const c of data.catalog.executors)
        if (c.roles.some(r => r === kind)) ids.add(c.executor);
      executor.length = 1;
      for (const id of ids) executor.add(new Option(id === 'codex' ? 'Codex' : id === 'claude' ? 'Claude Code' : id === 'ollama' ? 'Ollama via Codex' : id, id));
      executor.value = selected;
      providers(provider.value);
      showCatalog();
      if (dialog.open) cancelExpiry = onCatalogExpiry(data.catalog, () => showCatalog());
    }).catch(() => {
      if (number === requestNumber) output('#model-note').textContent =
        'Executor and model catalog unavailable. Reopen the job dialog to retry.';
    }).finally(() => {
      if (number === requestNumber) { loading = false; updateForm(); }
    });
  }

  function order() {
    return { job_type: kind, executor: executor.value, workspace_id: workspace.value,
      title: title.value, prompt: prompt.value,
      ...(executor.value !== 'shell' ? {
        provider: options?.executor_contract ? provider.value || null : undefined,
        agent_id: options?.catalog.agent_id ?? workspace.selectedOptions[0]?.dataset.agent,
        model: model.value || null,
        reasoning_effort: reasoning.value || null,
        context_ids: Array.from(context.selectedOptions, option => option.value),
      } : {}),
    };
  }
  const jsonRequest = (method: string, data: unknown) =>
    ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  preview.onclick = async () => {
    clearPreview();
    const number = previewNumber;
    startError.textContent = '';
    try {
      const { preview_hash, delivery, ...assignment } = await request<{ preview_hash: string; delivery?: Delivery; ai_profile: JobDetails['ai_profile'] | null; assignment_text: string | null }>(base + '/preview', jsonRequest('POST', order()));
      if (number !== previewNumber) return;
      // The text area shows the stored order unchanged. Sizes and estimates stay outside it.
      previewSize.textContent = deliveryText(delivery);
      previewSize.hidden = !delivery;
      previewText.value = (assignment.ai_profile?.routing ? routingText(assignment.ai_profile.routing) + '\n\n' : '') +
        (assignment.assignment_text ?? JSON.stringify(assignment, null, 2));
      previewText.hidden = false;
      previewHash = preview_hash;
    } catch (error) {
      if (number === previewNumber) feedback(startError, (error as Error).message, true);
    }
  };

  function settings() {
    return JSON.stringify([helperExecutor, helperWorkspace, executor.value, provider.value, model.value, reasoning.value,
      Array.from(context.selectedOptions, option => option.value).sort()]);
  }
  let settingsBaseline = settings();

  const copyFeedback = output('#helper-copy-feedback');
  let grid: ReturnType<typeof mountJobGrid> | undefined;
  let gridProject: string | undefined;
  function selectJob(id: string) {
    selected = id;
    requestedJob = '';
    changed();
    ++selectionGeneration;
    showCancelError('');
    result.hidden = true;
    result.removeAttribute('data-syncing');
    detail = paintedDetail = undefined;
    showResult('');
    output('#helper-job-id').textContent = '';
    copyFeedback.textContent = '';
    updateCancelButton();
    streams = { stdout: '', stderr: '' };
    for (const id of ['#job-output', '#helper-summary', '#helper-script', '#helper-context']) {
      const view = output(id);
      view.replaceChildren();
      view.scrollTop = view.scrollLeft = 0;
    }
    openDetails();
  }

  async function request<T>(path: string, init?: RequestInit): Promise<T> {
    const response = await fetch(path, init);
    if (response.status === 401) throw new Error('Your session expired. Reload the page to sign in.');
    if (response.headers.get('Content-Type')?.startsWith('application/json')) {
      const body = await response.json();
      if (response.ok) return body;
      if (typeof body.error === 'string') throw new Error(body.error);
    }
    throw new Error('Job request failed. Try again.');
  }

  function showJobs(autoSelect = '') {
    const rows = enqueued.size ? [...jobs, ...enqueued.values()].sort(
      (left, right) => left.created_at.localeCompare(right.created_at) || left.id.localeCompare(right.id),
    ) : jobs;
    const fromTree = requestedJob && rows.some(job => job.id === requestedJob);
    snapshot = jobSnapshot(rows);
    changed();
    if (active && !roadmap.hidden) {
      rendered = snapshot;
      grid?.show(snapshot, fromTree ? requestedJob : autoSelect, Boolean(fromTree), listReady);
    }
    if (detail) syncDetails();
    if (fromTree) requestedJob = '';
    updateForm();
  }

  function showCancelError(text: string): void {
    cancelError.textContent = text;
    dismissCancelError.hidden = !text;
  }

  dismissCancelError.addEventListener('click', () => {
    showCancelError('');
    if (!cancel.hidden && !cancel.disabled) cancel.focus();
    else result.focus();
  });

  output('#helper-copy-job-id').addEventListener('click', async () => {
    if (!detail) return;
    const generation = selectionGeneration;
    const id = detail.id;
    try {
      await navigator.clipboard.writeText(id);
      if (generation === selectionGeneration) copyFeedback.textContent = 'Copied.';
    } catch {
      if (generation === selectionGeneration) copyFeedback.textContent = 'Could not copy. Select the job ID to copy it.';
    }
  });

  function updateCancelButton() {
    const job = paintedDetail;
    cancel.hidden = fields.hidden || result.hasAttribute('data-syncing') || !job ||
      job.job_type !== 'HELPER' || !isActive(job) || Boolean(job.cancel_requested_at);
    cancel.disabled = Boolean(detail && cancelling.has(detail.id));
    cancel.textContent = 'Cancel ' + (detail?.job_type ?? 'HELPER');
  }

  function syncDetails() {
    if (!detail) return;
    const row = snapshot?.rows.find(job => job.id === selected);
    const ready = Boolean(row && sameJobState(row, detail));
    result.toggleAttribute('data-syncing', !ready);
    if (ready) {
      if (paintedDetail !== detail) showDetails(detail);
      else paintDetailStatus(detail);
    } else {
      paintDetailStatus();
      result.hidden = false;
    }
    updateCancelButton();
  }

  function paintDetailStatus(job?: JobDetails) {
    const field = output('#helper-status');
    const icon = field.firstElementChild as HTMLElement;
    const label = field.lastElementChild as HTMLElement;
    const review = job?.job_type === 'REVIEW' ? visualJobStatus(job) : undefined;
    icon.hidden = !review;
    if (review) {
      paintJobStatus(icon, review.status, false);
      field.title = review.title;
    } else field.removeAttribute('title');
    setText(label, review?.title ?? (job ? statusLabel(job) : 'Updating job details…'));
  }

  function statusLabel(job: JobDetails) {
    const label = jobStatusLabel(job, Boolean(job.isolated_test));
    if (job.package_execution) return [label, job.package_state, job.package_receipt?.detail].filter(Boolean).join(' · ');
    const start = job.auto_review;
    if (start?.state === 'blocked') return label + ' · Automatic REVIEW blocked · ' + start.detail;
    if (start?.state === 'checking') return label + ' · Checking candidate for REVIEW';
    return start?.job_id ? label + ' · REVIEW job ' + start.job_id : label;
  }

  function showDetails(job: JobDetails) {
    paintedDetail = job;
    paintDetailStatus(job);
    const ai = job.executor !== 'shell';
    for (const element of codexDetails) element.hidden = !ai;
    const context = job.session_context;
    const showContext = ai && ['CODE', 'REVIEW'].includes(job.job_type);
    for (const element of panel.querySelectorAll<HTMLElement>('[data-session-context]')) element.hidden = !showContext;
    const percent = context?.last != null && context.window && context.last <= context.window ? ' (' + (context.last * 100 / context.window).toFixed(1) + '%)' : '';
    const privateReview = job.job_type === 'REVIEW' && job.definition_snapshot?.review_environment === 1;
    const testBlocked = job.isolated_test_status === 'blocked_unsupported';
    const testStatus = output('#helper-isolated-test');
    output('#helper-isolated-test-label').hidden = testStatus.hidden = !job.isolated_test_status;
    const test = job.isolated_test;
    testStatus.textContent = testBlocked ? 'Blocked · No isolated test plan bound to this job' :
      [job.isolated_test_status, test && 'Plan v' + test.plan_version, test?.result?.reason].filter(Boolean).join(' · ');
    for (const [field, value] of Object.entries({
      'codex-finished': job.codex_finished_at,
      'test-authorized': test?.authorized_at,
      'test-finished': test?.finished_at,
    })) {
      const fieldOutput = output('#helper-' + field);
      output('#helper-' + field + '-label').hidden = fieldOutput.hidden = !value;
      fieldOutput.textContent = localTime(value ?? null);
    }
    output('#helper-exit-label').textContent = job.executor === 'codex' ? 'Codex exit code' : 'Exit code';
    const jobContext = [projectName, job.job_type, job.title, job.id].filter(Boolean).join(' · ');
    output('#helper-script-label').textContent = (ai ? 'Prompt' : 'Script') + ' · ' + jobContext;
    output('#helper-result').setAttribute('aria-label', 'Job details · ' + jobContext);
    const resolved = startResolution(job);
    const unavailable = ai ? 'Unknown' : 'N/A';
    const observed = job.observed && 'samples' in job.observed ? job.observed : undefined;
    const observedValues = (field: typeof resolutionFields[number]) =>
      observed?.samples.flatMap(sample => sample[field] ? ['#' + sample.turn + ' ' + sample[field]] : []).join(' · ') || unavailable;
    const fieldLabels = { model: 'model', reasoning_effort: 'reasoning' };
    const resolvedLabel = (field?: { value?: string; source: string }) =>
      field?.value ? field.value + ' · ' + field.source : unavailable;
    const values: Record<string, string> = {
      'job-id': job.id, executor: job.executor, provider: job.resolved_provider ?? job.provider ?? unavailable, 'workspace-name': job.workspace_name ?? missing,
      profile: privateReview ? job.codex_profile + ' · Private review copy' : job.codex_profile ?? missing,
      ai: job.ai_profile ? (job.ai_profile.strategy ?? job.job_type) + ' v' + job.ai_profile.version + ' · ' +
        Object.entries(job.ai_profile.source ?? {}).map(([field, source]) => field + ' ' + source).join(', ') +
        (job.ai_profile.routing ? ' · ' + routingText(job.ai_profile.routing) : '') +
        (job.ai_profile.escalation ? ' · Model escalation on CODE retry ' + job.ai_profile.escalation.retry +
          ' · ' + job.ai_profile.escalation.reason : '') : unavailable,
      model: job.model ?? unavailable,
      reasoning: job.reasoning_effort ?? unavailable,
      'resolved-model': resolvedLabel(resolved?.model),
      'resolved-reasoning': resolvedLabel(resolved?.reasoning_effort),
      'observed-model': observedValues('model'),
      'observed-reasoning': observedValues('reasoning_effort'),
      'turn-evidence': observed?.samples.length ? [
        observed.incomplete ? 'Incomplete CLI turn evidence' : 'CLI turn evidence',
        observed.changes.length && 'Changes observed · ' + observed.changes.map(field => fieldLabels[field]).join(', '),
        observed.differs_from_resolved.length && 'Differs from start resolution · ' +
          observed.differs_from_resolved.map(field => fieldLabels[field]).join(', '),
      ].filter(Boolean).join(' · ') : unavailable,
      'cli-version': resolved?.cli_version ?? unavailable,
      tokens: 'Measured job tokens ' + (job.tokens?.total ?? 'unknown') +
        (job.token_usage && !job.token_usage.complete ? ' (partial)' : '') +
        (job.measurement_gap ? ' · Resume measurement gap' : '') +
        (job.token_usage?.prior_gap ? ' · Earlier resume measurement gap' : '') +
        (job.tokens?.sessionOnly ? ' · Session ledger increase ' + (job.token_usage?.known ?? 'unknown') : '') + ' · ' +
        ['input_tokens', 'cached_input_tokens', 'output_tokens', ...Object.keys({ ...job.token_usage?.delta, ...job.token_usage?.unallocated_delta })
        .filter(key => !['input_tokens', 'cached_input_tokens', 'output_tokens'].includes(key))]
        .map(key => key.replaceAll('_', ' ') + ' ' + (job.token_usage?.unallocated_delta?.[key] !== undefined
          ? 'unknown (session increase ' + job.token_usage.unallocated_delta[key] + ')' : job.token_usage?.delta[key] ?? 'unknown')).join(' · ') +
        (job.token_usage?.events?.map(event => ' · #' + event.sequence + (event.end_sequence ? '–' + event.end_sequence : '') + ' ' + event.type + ' cumulative ' +
          (Object.entries(event.usage).map(([key, n]) => key + '=' + n).join(', ') || 'unknown')).join('') ?? ''),
      'session-context': job.job_type + ' · Latest estimated context ' + (context?.last ?? 'unknown') + percent +
        ' · Reported window ' + (context?.window ?? 'unknown') + ' · Session peak observed ' + (context?.peak ?? 'unknown') +
        (context?.observed_at ? ' · Observed ' + localTime(context.observed_at) : '') +
        ' · Session jobs ' + (context?.jobs ?? 'unknown') + ' · Known cumulative tokens ' + (context?.cumulative ?? 'unknown') +
        ' · Observed compactions ' + (context?.observed_compactions ?? 'unknown') +
        ' · This job ' + (context?.job_compactions ?? 'unknown') +
        (context?.job_compaction_times.length ? ' (latest timestamps: ' + context.job_compaction_times.map(localTime).join(', ') + ')' : '') +
        ' · Manual compact unavailable in exec',
      session: [job.session_id ?? context?.session ?? missing, job.session_binding && lifetime[job.session_binding.mode],
        job.session_binding?.source_job && 'From job ' + job.session_binding.source_job, job.session_binding?.reason].filter(Boolean).join(' · '),
      directory: job.working_directory, created: localTime(job.created_at), started: localTime(job.started_at),
      finished: localTime(job.finished_at), duration: jobDuration(job), exit: job.exit_code?.toString() ?? missing,
    };
    for (const [field, value] of Object.entries(values)) {
      const element = output('#helper-' + field);
      if (element.textContent !== value) element.textContent = value;
    }
    output('#code-resume-label').hidden = output('#code-resume-session').hidden = !job.resume_session_id;
    output('#code-resume-session').textContent = job.resume_session_id ?? '';
    result.hidden = false;
    const reviewFailure = privateReview && job.codex_profile !== 'administrative-review' && job.failure === 'workspace_unavailable'
      ? 'Cannot export this review candidate or its Git comparison. Check the pinned base and candidate, missing objects, protected paths, links and size limits.'
      : undefined;
    const claudeFailure = job.executor === 'claude' ? claudeMessage(job.executor_error?.code) : undefined;
    const localFailure = job.executor === 'ollama' ? ollamaMessage(job.executor_error?.code) : undefined;
    const preflight = job.executor_error?.preflight;
    const startFailure = preflight && [preflight.phase, preflight.code, preflight.action].join(' · ');
    const completion = startFailure ?? job.result ?? job.review_diagnostic ?? job.dispatch_wait ?? reviewFailure ?? localFailure ?? claudeFailure ?? (job.failure ? failures[job.failure] ?? job.failure :
      job.exit_code === null ? missing : 'Exit code ' + job.exit_code);
    const truncated = [job.stdout_truncated && !job.stdout_purged_at && 'stdout', job.stderr_truncated && 'stderr'].filter(Boolean).join(', ');
    const diagnostic = job.result && job.review_diagnostic ? '\n' + job.review_diagnostic : '';
    const commands = job.package_receipt?.commands?.map(row =>
      [row.id + ' · Exit ' + row.exit_code + (row.runner === 'agent' ? ' · expected 0 · executed by agent' : ''),
        row.runner === 'agent' ? 'Before ' + (row.start_candidate ?? 'unavailable') + '\nAfter ' + (row.end_candidate ?? 'unavailable') : row.candidate,
        row.command].filter(Boolean).join('\n')) ?? [];
    const notice = diagnostic + (commands.length ? '\n\nAgent CODE check evidence\n\n' + commands.join('\n\n') : '') +
      (truncated ? '\nCapture limit reached: ' + truncated : '');
    // Revision-bound links to older milestone jobs have no run in the URL.
    // Other historical VALIDATE workflows do not expose validation_report.
    if (job.job_type === 'VALIDATE' && job.validation_report !== undefined && job.result) {
      const report = job.validation_report?.job_id === job.id ? job.validation_report : null;
      const historical = !!job.validation_summary?.historical;
      const target = backlogTarget?.run === job.milestone_run_id ? backlogTarget : undefined;
      // Repeated snapshots for the same immutable attempt preserve open details
      // and the selected suggestion while the job's live output changes.
      showResult(job.result, notice, {
        key: [job.id, !!report, historical, target?.project].join('/'),
        render() {
          const section = report ? validationReport(report, 'result', historical, target)
            : element('section', 'No verified validation report is available for this job.');
          section.append(rawResult(job.result!, job.id));
          return section;
        },
      });
    } else showResult(completion, notice);
    setText(output('#helper-script'), job.assignment_text ?? job.prompt);
    if (job.context_snapshot) {
      const snapshot = job.context_snapshot.map(doc =>
        doc.name + '\n' + doc.id + ' · ' + localTime(String(doc.updated_at)) + '\n\n' + doc.content,
      ).join('\n\n');
      setText(output('#helper-context'), snapshot || 'No project documents selected.');
    }
    output('#code-definition-panel').hidden = !job.definition_snapshot;
    if (job.definition_snapshot) {
      showDefinition(JSON.stringify(job.definition_snapshot));
    }
    renderOutput(job);
  }

  function retryClosed(source: EventSource, current: () => boolean, reconnect: () => void) {
    if (source.readyState !== EventSource.CLOSED) return;
    window.setTimeout(async () => {
      if (!current()) return;
      const response = await fetch('/api/status').catch(() => undefined);
      if (!current()) return;
      if (response?.status === 401) {
        streamError.textContent = 'Your session expired. Reload the page to sign in.';
        return;
      }
      reconnect();
    }, 1500);
  }

  function openDetails() {
    detailStream?.close();
    detailStream = undefined;
    if (!active || roadmap.hidden || !selected || !listStream) return;
    const source = new EventSource(base + '/' + selected);
    detailStream = source;
    source.onmessage = event => {
      if (source !== detailStream) return;
      const job = JSON.parse(event.data) as JobDetails;
      if (job.id !== selected) return;
      receiveOutput(job);
      detail = job;
      syncDetails();
    };
    source.onerror = () => retryClosed(source, () => source === detailStream, openDetails);
  }

  function receiveList(data: string) {
    if (data === lastMessage) return;
    lastMessage = data;
    listReady = true;
    // Revision URLs remain readable for pre-upgrade links. Shared jobs
    // have a single home in the milestone grid, including those older runs.
    jobs = (JSON.parse(data) as Job[]).filter(job => !job.milestone_run_id || base.includes('/milestone-runs/'));
    for (const job of jobs) enqueued.delete(job.id);
    showJobs();
  }

  function connect() {
    // The sidebar remains visible across application tabs. Only the
    // selected job owner needs a list stream. Output stays Jobs-tab-only.
    if (!base) {
      listStream?.close();
      detailStream?.close();
      listStream = detailStream = undefined;
      return;
    }
    if (active && !roadmap.hidden && snapshot && rendered !== snapshot) {
      rendered = snapshot;
      grid?.show(snapshot, '', false, listReady);
    }
    if (listStream) {
      if (!active || roadmap.hidden || !detailStream) openDetails();
      return;
    }
    const source = new EventSource(base);
    listStream = source;
    source.onmessage = event => {
      if (source !== listStream) return;
      receiveList(event.data);
    };
    const disconnected = 'Live updates disconnected. Reconnecting…';
    source.onopen = () => {
      if (source === listStream && streamError.textContent === disconnected) streamError.textContent = '';
    };
    source.onerror = () => {
      if (source !== listStream) return;
      streamError.textContent = disconnected;
      retryClosed(source, () => source === listStream, () => {
        listStream = undefined;
        connect();
      });
    };
    if (!detailStream) openDetails();
    if (dialog.open) {
      void loadWorkspaces();
      if (executor.value !== 'shell') void loadContexts();
    }
  }

  async function loadWorkspaces(): Promise<void> {
    const generation = scope;
    start.disabled = true;
    try {
      const entries = await request<Workspace[]>(projectPath + '/workspaces');
      if (generation !== scope || !active) return;
      workspaceError.textContent = '';
      workspace.replaceChildren(new Option(entries.length ? 'Select a workspace' : 'No assigned workspaces', ''),
        ...entries.map(entry => {
          const option = new Option(entry.name, entry.id);
          option.dataset.agent = entry.agent_id;
          option.dataset.codeProfile = entry.code_profile ?? 'restricted';
          return option;
        }));
      updateForm();
    } catch (error) {
      if (generation === scope) workspaceError.textContent = (error as Error).message;
    } finally {
      if (generation === scope) updateForm();
    }
  }

  async function loadContexts() {
    const generation = scope;
    try {
      const entries = await request<ContextSummary[]>(projectPath + '/contexts');
      if (generation !== scope || !active) return;
      contextError.textContent = '';
      const selected = new Set(Array.from(context.selectedOptions, option => option.value));
      context.replaceChildren(...entries.map(entry => new Option(entry.name, entry.id, false, selected.has(entry.id))));
    } catch (error) {
      if (generation === scope) contextError.textContent = (error as Error).message;
    }
  }

  function updateForm() {
    workspace.value = helperWorkspace;
    if (executor.value !== helperExecutor) {
      executor.value = helperExecutor;
      showExecutor();
    }
    loadProfile();
    preview.hidden = !workspace.value;
    showPromptSize();
    start.disabled = loading || starting || !workspace.value || (executor.value !== 'shell' && !options);
  }

  function showExecutor() {
    const ai = executor.value !== 'shell';
    output('#helper-codex-settings').hidden = !ai;
    output('#helper-prompt-label').textContent = ai ? 'Prompt' : 'Shell script';
    if (!ai) contextError.textContent = '';
    else if (dialog.open && active && base) void loadContexts();
  }

  cancel.addEventListener('click', async () => {
    if (!detail || cancel.hidden || cancel.disabled) return;
    const generation = scope;
    const job = detail.id;
    const selection = selectionGeneration;
    cancelling.add(job);
    updateCancelButton();
    try {
      await request<Job>(base + '/' + job + '/cancel', { method: 'POST' });
      if (generation === scope && selection === selectionGeneration) showCancelError('');
    } catch (error) {
      if (generation === scope && selection === selectionGeneration) showCancelError((error as Error).message);
    } finally {
      if (generation === scope) {
        cancelling.delete(job);
        updateCancelButton();
      }
    }
  });

  executor.addEventListener('change', () => {
    helperExecutor = executor.value;
    // A provider change must not submit an inherited model or session from the previous route.
    if (executor.value === 'claude' || provider.value === 'anthropic' || executor.value === 'ollama' || /^(local|remote)-[a-f0-9]{24}$/.test(provider.value)) {
      model.value = reasoning.value = '';
    }
    providers();
    if (executor.value === 'ollama')
      model.value = options?.catalog.executors.find(c => c.executor === 'ollama' && c.provider === provider.value)?.ollama?.profile?.model ?? '';
    showExecutor();
    updateForm();
    showCatalog();
  });
  provider.addEventListener('change', () => {
    if (executor.value === 'ollama') {
      model.value = options?.catalog.executors.find(c => c.executor === 'ollama' && c.provider === provider.value)?.ollama?.profile?.model ?? '';
      reasoning.value = '';
    }
    showCatalog();
  });
  workspace.addEventListener('change', () => { helperWorkspace = workspace.value; updateForm(); });
  title.addEventListener('keydown', event => { if (event.key === 'Enter') event.preventDefault(); });
  start.addEventListener('click', async () => {
    if (!base || start.disabled || fields.hidden) return;
    const submittedSettings = settings();
    const submittedTitle = title.value;
    const submittedPrompt = prompt.value;
    starting = true;
    start.disabled = true;
    startError.textContent = '';
    const generation = scope;
    try {
      const job = await request<Job>(base, jsonRequest('POST', { ...order(), preview_hash: previewHash }));
      if (generation !== scope) return;
      if (!jobs.some(row => row.id === job.id)) {
        enqueued.set(job.id, job);
      }
      showJobs(selected ? '' : job.id);
      if (settings() === submittedSettings) {
        context.selectedIndex = -1;
        settingsBaseline = settings();
      } else settingsBaseline = submittedSettings;
      if (title.value === submittedTitle) title.value = '';
      if (prompt.value === submittedPrompt) prompt.value = '';
      dialog.close();
      profileKey = '';
      ++requestNumber;
      clearPreview();
      feedback(message, job.job_type + ' queued.');
    } catch (error) {
      if (generation === scope) feedback(dialog.open ? startError : message, (error as Error).message, true);
    } finally {
      if (generation === scope) {
        starting = false;
        updateForm();
      }
    }
  });

  new MutationObserver(connect).observe(roadmap, { attributes: true, attributeFilter: ['hidden'] });
  dialog.addEventListener('close', () => { if (!dialog.open) cancelExpiry?.(); });
  window.setInterval(() => { if (active && !roadmap.hidden) grid?.tick(); }, 500);
  return {
    treeState() {
      return { snapshot, selected };
    },
    async pollDisconnected(signal: AbortSignal) {
      const source = listStream;
      if (polling || !source || source.readyState === EventSource.OPEN) return;
      polling = true;
      const previous = lastMessage;
      try {
        const rows = await request<Job[]>(base, { signal });
        if (source === listStream && previous === lastMessage && source.readyState !== EventSource.OPEN && !signal.aborted) {
          receiveList(JSON.stringify(rows));
        }
      } catch {
        // Keep the last snapshot until the stream or the next poll recovers.
      } finally {
        polling = false;
      }
    },
    hasDraft() {
      return starting || title.value !== '' || prompt.value !== '' || settings() !== settingsBaseline;
    },
    select(project: Project | undefined, owner: JobOwner | undefined, discarded = false) {
      projectName = project?.name ?? '';
      const path = project && owner ? '/api/projects/' + project.id : '';
      const endpoint = path && owner ? path + ('run' in owner
        ? '/milestone-runs/' + owner.run : '/revisions/' + owner.revision) + '/jobs' : '';
      const writable = project && !project.readonly && !project.archived && owner && 'run' in owner
        ? { project: project.id, run: owner.run } : undefined;
      if (!!writable !== !!backlogTarget) paintedDetail = undefined;
      backlogTarget = writable;
      create.hidden = fields.hidden = !endpoint || !owner || 'run' in owner || discarded || Boolean(project?.readonly || project?.archived);
      if (fields.hidden || endpoint !== base) dialog.close();
      if (gridProject !== project?.id) {
        grid?.reset();
        grid?.destroy();
        gridProject = project?.id;
        grid = project ? mountJobGrid(project.id, output('#job-grid'), output('#job-title-filter-error'), selectJob)
          : undefined;
      } else if (endpoint !== base) {
        grid?.reset();
      }
      if (endpoint === base) {
        if (!paintedDetail && detail) syncDetails();
        updateCancelButton();
        return;
      }
      listStream?.close();
      listStream = undefined;
      base = endpoint;
      ++requestNumber;
      profileKey = '';
      options = undefined;
      loading = false;
      clearPreview();
      projectPath = path;
      ++scope;
      starting = false;
      cancelling.clear();
      showCancelError('');
      start.disabled = true;
      feedback(message, '');
      workspaceError.textContent = contextError.textContent = streamError.textContent = '';
      title.value = prompt.value = '';
      jobs = [];
      snapshot = rendered = undefined;
      lastMessage = '';
      listReady = false;
      requestedJob = helperWorkspace = '';
      enqueued.clear();
      workspace.replaceChildren();
      context.replaceChildren();
      executor.value = helperExecutor = 'shell';
      model.value = reasoning.value = '';
      settingsBaseline = settings();
      updateForm();
      showExecutor();
      connect();
    },
    open(id: string) {
      if (snapshot?.rows.some(row => row.id === id)) grid?.open(id);
      else requestedJob = id;
    },
    activate(value: boolean) {
      active = value;
      connect();
    },
  };
}
