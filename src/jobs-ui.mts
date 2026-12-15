import { feedback } from './feedback.mjs';
import type { Project } from './projects.js';
import type { ContextDocument, ContextSummary } from './project-contexts.js';
import type { Workspace } from './workspaces.js';
import { isActive, jobDuration, jobStatusLabel, localTime, missing, mountJobGrid, type Job } from './job-grid.mjs';

type OutputChange = { text: string } | { append: string };
type JobDetails = Job & {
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
  prompt: string;
  model: string | null;
  reasoning_effort: string | null;
  context_snapshot: Pick<ContextDocument, 'id' | 'name' | 'content' | 'updated_at'>[] | null;
  session_id: string | null;
  definition_snapshot?: Record<string, unknown> | null;
  result: string | null;
  stdout?: OutputChange;
  stderr?: OutputChange;
  stdout_truncated: boolean;
  stdout_purged_at?: string | null;
  stderr_truncated: boolean;
};

const failures: Record<string, string> = {
  workspace_unavailable: 'Workspace is unavailable to the agent. Check directory access and use a canonical path without symlinks.',
  codex_profile_conflict: 'The resolved Codex configuration conflicts with this profile. Check legacy sandbox settings and inherited permissions.',
  codex_profile_external_tools: 'Enabled Codex MCP servers conflict with the selected local execution profile.',
  codex_profile_unsupported: 'This agent cannot run the selected execution profile. Check the agent and Codex CLI versions and, for development, the test-host provisioning.',
  sandbox_start_failed: 'The agent could not start the executor.',
  codex_session_unavailable: 'Codex could not continue the selected session. See stderr for details.',
  execution_interrupted: 'Execution was interrupted. The agent recovered the saved output.',
  codex_protocol_error: 'Codex did not confirm a complete result.',
};

function changeOutput(view: HTMLElement, change: OutputChange) {
  let text = view.firstChild as Text | null;
  if (!text) {
    text = document.createTextNode('');
    view.append(text);
  }
  if ('text' in change && text.data === change.text) return;
  const top = view.scrollTop;
  const left = view.scrollLeft;
  const atEnd = view.scrollHeight - view.clientHeight - top <= 1;
  if ('append' in change) text.appendData(change.append);
  else if (change.text.startsWith(text.data)) text.appendData(change.text.slice(text.length));
  else {
    // When the next block completes a split UTF-8 character, correct only the suffix.
    let prefix = 0;
    while (prefix < text.length && text.data[prefix] === change.text[prefix]) prefix++;
    text.replaceData(prefix, text.length - prefix, change.text.slice(prefix));
  }
  view.scrollTop = atEnd ? view.scrollHeight : top;
  view.scrollLeft = left;
}

export function mountJobs(panel: HTMLElement) {
  const fields = panel.querySelector<HTMLFieldSetElement>('#helper-fields')!;
  const kind = panel.querySelector<HTMLSelectElement>('#job-create-kind')!;
  const sessionChoice = panel.querySelector<HTMLSelectElement>('#code-session-choice')!;
  const workspace = panel.querySelector<HTMLSelectElement>('#helper-workspace')!;
  const executor = panel.querySelector<HTMLSelectElement>('#helper-kind')!;
  const model = panel.querySelector<HTMLInputElement>('#helper-model-input')!;
  const reasoning = panel.querySelector<HTMLSelectElement>('#helper-reasoning-input')!;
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
  const codexDetails = panel.querySelectorAll<HTMLElement>('[data-codex-detail]');
  let base = '';
  let projectPath = '';
  let scope = 0;
  let active = false;
  let starting = false;
  let codeWorkspace = '';
  let jobKind = 'HELPER';
  let helperExecutor = 'shell';
  let helperWorkspace = '';
  let chosenSession = '';
  let listReady = false;
  let requestedJob = '';
  let selected = '';
  let selectionGeneration = 0;
  const cancelling = new Set<string>();
  let detail: JobDetails | undefined;
  let listStream: EventSource | undefined;
  let detailStream: EventSource | undefined;
  let jobs: Job[] = [];
  const enqueued = new Map<string, Job>();

  function settings() {
    // Code can supply an executor, workspace and session without a user edit.
    return JSON.stringify([jobKind, helperExecutor, helperWorkspace, model.value, reasoning.value,
      Array.from(context.selectedOptions, option => option.value).sort()]);
  }
  let settingsBaseline = settings();

  const copyFeedback = output('#helper-copy-feedback');
  const grid = mountJobGrid(output('#job-grid'), output('#job-title-filter-error'), id => {
    selected = id;
    ++selectionGeneration;
    showCancelError('');
    result.hidden = true;
    detail = undefined;
    output('#helper-job-id').textContent = '';
    copyFeedback.textContent = '';
    updateCancelButton();
    delete result.dataset.reserve;
    delete result.dataset.live;
    for (const id of ['#helper-stdout', '#helper-stderr', '#helper-summary', '#helper-script', '#helper-context']) {
      const view = output(id);
      view.replaceChildren();
      view.scrollTop = view.scrollLeft = 0;
    }
    openDetails();
  });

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
    grid.show(rows, fromTree ? requestedJob : autoSelect, Boolean(fromTree));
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
    cancel.hidden = fields.hidden || !detail ||
      (detail.job_type === 'REVIEW' && !detail.git_operation_id) || !isActive(detail) || Boolean(detail.cancel_requested_at);
    cancel.disabled = Boolean(detail && cancelling.has(detail.id));
    cancel.textContent = 'Cancel ' + (detail?.job_type ?? 'HELPER');
  }

  function showDetails(job: JobDetails) {
    detail = job;
    updateCancelButton();
    const codex = job.executor === 'codex';
    for (const element of codexDetails) element.hidden = !codex;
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
    output('#helper-exit-label').textContent = codex ? 'Codex exit code' : 'Exit code';
    output('#helper-script-label').textContent = codex ? 'Prompt' : 'Script';
    const live = isActive(job);
    result.toggleAttribute('data-live', live);
    if (live) result.setAttribute('data-reserve', '');
    const values: Record<string, string> = {
      'job-id': job.id, status: jobStatusLabel(job, Boolean(test)), executor: job.executor, 'workspace-name': job.workspace_name ?? missing,
      profile: job.codex_profile ?? missing,
      model: job.model ?? (codex ? 'CLI default' : missing),
      reasoning: job.reasoning_effort ?? (codex ? 'CLI default' : missing),
      session: job.session_id ?? missing,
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
    const completion = job.result ?? (job.failure ? failures[job.failure] ?? job.failure :
      job.exit_code === null ? missing : 'Exit code ' + job.exit_code);
    const truncated = [job.stdout_truncated && !job.stdout_purged_at && 'stdout', job.stderr_truncated && 'stderr'].filter(Boolean).join(', ');
    changeOutput(output('#helper-summary'), { text: completion + (truncated ? '\nCapture limit reached: ' + truncated : '') });
    changeOutput(output('#helper-script'), { text: job.prompt });
    if (job.context_snapshot) {
      const snapshot = job.context_snapshot.map(doc =>
        doc.name + '\n' + doc.id + ' · ' + localTime(String(doc.updated_at)) + '\n\n' + doc.content,
      ).join('\n\n');
      changeOutput(output('#helper-context'), { text: snapshot || 'No project documents selected.' });
    }
    output('#code-definition-panel').hidden = !job.definition_snapshot;
    if (job.definition_snapshot) {
      changeOutput(output('#code-definition'), { text: JSON.stringify(job.definition_snapshot, null, 2) });
    }
    if (job.stdout_purged_at) changeOutput(output('#helper-stdout'), { text: 'AI stdout removed after checkpoint acceptance. The result is retained.' });
    else if (job.stdout) changeOutput(output('#helper-stdout'), job.stdout);
    if (job.stderr) changeOutput(output('#helper-stderr'), job.stderr);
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
    if (!selected || !listStream) return;
    const source = new EventSource(base + '/' + selected);
    detailStream = source;
    source.onmessage = event => {
      if (source !== detailStream) return;
      showDetails(JSON.parse(event.data) as JobDetails);
    };
    source.onerror = () => retryClosed(source, () => source === detailStream, openDetails);
  }

  function connect() {
    if (!active || !base || roadmap.hidden) {
      listStream?.close();
      detailStream?.close();
      listStream = detailStream = undefined;
      return;
    }
    if (listStream) return;
    const source = new EventSource(base);
    listStream = source;
    source.onmessage = event => {
      if (source !== listStream) return;
      listReady = true;
      jobs = JSON.parse(event.data) as Job[];
      for (const job of jobs) enqueued.delete(job.id);
      showJobs();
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
    openDetails();
    if (!fields.hidden) {
      void loadWorkspaces();
      if (executor.value === 'codex') void loadContexts();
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

  const codeParent = () => jobs.find(job => job.job_type === 'CODE' && job.git_operation_id && !job.parent_job_id)
    ?? Array.from(enqueued.values()).find(job => job.job_type === 'CODE' && !job.parent_job_id);

  function updateForm() {
    const allowCode = Boolean(codeWorkspace && listReady && !fields.hidden);
    output('#job-create-type').hidden = !allowCode;
    kind.value = allowCode ? jobKind : 'HELPER';
    const code = kind.value === 'CODE';
    const review = kind.value === 'REVIEW';
    const development = code || review;
    const parent = code ? codeParent() : undefined;
    workspace.value = development ? codeWorkspace : helperWorkspace;
    workspace.disabled = executor.disabled = development;
    const nextExecutor = development ? 'codex' : helperExecutor;
    if (executor.value !== nextExecutor) {
      executor.value = nextExecutor;
      showExecutor();
    }
    const freshSession = code && workspace.selectedOptions[0]?.dataset.codeProfile === 'development';
    output('#code-session-settings').hidden = !parent || freshSession;
    if (parent && !freshSession) {
      const completed = jobs.filter(job => job.job_type === 'CODE' && job.codex_profile !== 'development' && job.session_id && job.finished_at && !job.failure &&
        job.git_operation_id === parent.git_operation_id && job.assigned_agent_id === parent.assigned_agent_id);
      completed.sort((a, b) => b.finished_at!.localeCompare(a.finished_at!) || b.id.localeCompare(a.id));
      const sessions = new Map<string, Job>();
      for (const job of completed) {
        if (!sessions.has(job.session_id!)) sessions.set(job.session_id!, job);
      }
      const signature = [...sessions.values()].map(job => job.id).join(',');
      if (sessionChoice.dataset.jobs !== signature) {
        sessionChoice.length = 2;
        for (const [id, job] of sessions) sessionChoice.add(new Option(job.title + ' · ' + localTime(job.finished_at), id));
        sessionChoice.dataset.jobs = signature;
      }
      sessionChoice.value = chosenSession === 'new' || sessions.has(chosenSession) ? chosenSession : '';
      sessionChoice.options[0].text = sessions.size ? 'Latest eligible session' : 'No eligible session (select New session)';
    } else {
      sessionChoice.value = freshSession ? 'new' : '';
    }
    output('#job-form-legend').textContent = development ? kind.value + ' (Codex)' : 'HELPER';
    prompt.placeholder = review ? 'Optional additions to the prepared review instructions' : '';
    start.textContent = code ? parent ? 'Start CODE child' : 'Start CODE parent' : 'Start ' + kind.value;
    start.disabled = starting || !workspace.value || Boolean(parent && !parent.finished_at);
    if (code && parent && !parent.finished_at) start.textContent = 'Wait for CODE parent to finish';
  }

  function showExecutor() {
    const codex = executor.value === 'codex';
    output('#helper-codex-settings').hidden = !codex;
    output('#helper-prompt-label').textContent = codex ? 'Prompt' : 'Shell script';
    if (!codex) contextError.textContent = '';
    else if (active && base) void loadContexts();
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

  kind.addEventListener('change', () => { jobKind = kind.value; updateForm(); });
  sessionChoice.addEventListener('change', () => { chosenSession = sessionChoice.value; });
  executor.addEventListener('change', () => { helperExecutor = executor.value; showExecutor(); });
  workspace.addEventListener('change', () => { helperWorkspace = workspace.value; updateForm(); });
  title.addEventListener('keydown', event => { if (event.key === 'Enter') event.preventDefault(); });
  start.addEventListener('click', async () => {
    if (!base || start.disabled || fields.hidden) return;
    const code = kind.value === 'CODE';
    const parent = code ? codeParent()?.id : undefined;
    const submittedSettings = settings();
    const submittedSession = chosenSession;
    const submittedTitle = title.value;
    const submittedPrompt = prompt.value;
    starting = true;
    start.disabled = true;
    const generation = scope;
    try {
      const job = await request<Job>(base, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ job_type: kind.value, parent_job_id: parent, executor: executor.value, workspace_id: workspace.value,
          title: submittedTitle, prompt: submittedPrompt, resume_session_id: parent && sessionChoice.value ? sessionChoice.value : undefined,
          ...(executor.value === 'codex' ? {
            model: model.value.trim() || undefined, reasoning_effort: reasoning.value || undefined,
            context_ids: Array.from(context.selectedOptions, option => option.value),
          } : {}),
        }),
      });
      if (generation !== scope) return;
      if (!jobs.some(row => row.id === job.id)) {
        enqueued.set(job.id, job);
      }
      showJobs(selected ? '' : job.id);
      settingsBaseline = submittedSettings;
      if (chosenSession === submittedSession) chosenSession = '';
      if (title.value === submittedTitle) title.value = '';
      if (prompt.value === submittedPrompt) prompt.value = '';
      feedback(message, job.job_type + ' queued.');
    } catch (error) {
      if (generation === scope) feedback(message, (error as Error).message, true);
    } finally {
      if (generation === scope) {
        starting = false;
        updateForm();
      }
    }
  });

  new MutationObserver(connect).observe(roadmap, { attributes: true, attributeFilter: ['hidden'] });
  window.setInterval(() => { if (listStream) grid.tick(); }, 500);
  return {
    hasDraft() {
      return starting || title.value !== '' || prompt.value !== '' || chosenSession !== '' || settings() !== settingsBaseline;
    },
    select(project: Project | undefined, revision: string | undefined, discarded = false) {
      const path = project && revision ? '/api/projects/' + project.id : '';
      const endpoint = path ? path + '/revisions/' + revision + '/jobs' : '';
      fields.hidden = !endpoint || discarded || Boolean(project?.readonly || project?.archived);
      if (endpoint === base) {
        updateCancelButton();
        return;
      }
      listStream?.close();
      listStream = undefined;
      grid.reset();
      base = endpoint;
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
      listReady = false;
      requestedJob = codeWorkspace = helperWorkspace = '';
      enqueued.clear();
      workspace.replaceChildren();
      context.replaceChildren();
      jobKind = 'HELPER';
      chosenSession = '';
      executor.value = helperExecutor = 'shell';
      model.value = reasoning.value = '';
      settingsBaseline = settings();
      updateForm();
      showExecutor();
      connect();
    },
    setCodeWorkspace(id = '') {
      codeWorkspace = id;
      updateForm();
    },
    open(id: string) {
      requestedJob = id;
      showJobs();
    },
    activate(value: boolean) {
      active = value;
      connect();
    },
  };
}
