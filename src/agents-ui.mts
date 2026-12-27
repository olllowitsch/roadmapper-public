import { editProviders } from './provider-ui.mjs';
import { ollamaSummary, claudeMessage, codexSummary, hostMeasurements, renderExecutionReadiness, onCatalogExpiry, staleCatalog } from './health-ui.mjs';
import type { getSystemHealth } from './health.js';
import { feedback } from './feedback.mjs';
import type { Agent } from './agents.js';
import type { Project } from './projects.js';
import type { Workspace, WorkspaceFields } from './workspaces.js';

type Health = Awaited<ReturnType<typeof getSystemHealth>>;
type Issued = { id: string; token: string };

function control<T extends HTMLElement>(id: string): T {
  return document.querySelector<T>('#' + id)!;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init);
  if (response.status === 204) return undefined as T;
  const registration = path === '/api/agents' && init?.method === 'POST';
  const fallback = response.status === 401 ? 'Your session expired. Reload the page to sign in.'
    : response.status === 413 ? 'Request is too large.'
      : registration ? 'Agent registration unavailable. Try again.'
        : 'Agent or workspace data unavailable. Try again.';
  if (!registration && (response.status === 401 || response.status === 413)) throw new Error(fallback);
  if (response.headers.get('Content-Type')?.startsWith('application/json')) {
    const body = await response.json();
    if (response.ok) return body;
    if (typeof body?.error === 'string') {
      const message = response.status === 401 ? fallback : body.error;
      const reference = path.startsWith('/api/agents') && typeof body.correlation_id === 'string' &&
        /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(body.correlation_id)
        ? ` Reference: ${body.correlation_id}` : '';
      throw new Error(message + reference);
    }
  }
  throw new Error(fallback);
}

export function mountAgents(tab: HTMLButtonElement): void {
  const table = control<HTMLTableElement>('agents-table');
  const message = control('agents-message');
  const create = control<HTMLButtonElement>('agent-new');
  const form = control<HTMLFormElement>('agent-form');
  const fields = form.querySelector('fieldset')!;
  const name = control<HTMLInputElement>('agent-name');
  const hostname = control<HTMLInputElement>('agent-hostname');
  const notice = control('agent-create-message');
  const provisioning = control<HTMLDialogElement>('agent-provisioning');
  const id = control('agent-created-id');
  const token = control('agent-created-token');

  function showToken(issued: Issued, rotated: boolean): void {
    control('agent-provisioning-title').textContent = rotated ? 'Replace the agent token' : 'Install the agent';
    control('agent-install').hidden = rotated;
    control('agent-replace').hidden = !rotated;
    provisioning.showModal();
    id.textContent = issued.id;
    token.textContent = issued.token;
  }

  function clearProvisioning(): void {
    id.textContent = '';
    token.textContent = '';
  }

  provisioning.addEventListener('close', clearProvisioning);
  window.addEventListener('pagehide', () => {
    clearProvisioning();
    provisioning.close();
  });
  create.addEventListener('click', () => {
    feedback(notice, '');
    create.hidden = true;
    form.hidden = false;
    name.focus();
  });
  control('agent-cancel').addEventListener('click', () => {
    form.reset();
    form.hidden = true;
    create.hidden = false;
    feedback(notice, '');
    create.focus();
  });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (fields.disabled || form.hidden) return;
    fields.disabled = true;
    try {
      const created = await request<Issued>('/api/agents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: name.value, hostname: hostname.value }),
      });
      form.reset();
      form.hidden = true;
      create.hidden = false;
      feedback(notice, 'Agent created.');
      create.focus();
      document.dispatchEvent(new Event('agents-changed'));
      showToken(created, false);
      void refresh();
    } catch (error) {
      feedback(notice, (error as Error).message, true);
    } finally {
      fields.disabled = false;
    }
  });

  let changing = false;
  async function change(agent: Pick<Agent, 'name' | 'hostname' | 'id'>, action: 'rotate' | 'disable'): Promise<void> {
    if (changing || fields.disabled) return;
    const warning = action === 'rotate'
      ? 'Rotate token? The old token stops working immediately. Pulls and reports require the new token on the host.'
      : 'Disable agent? All pulls, reports and new assignments will be blocked. Recovery requires local provisioning.';
    if (!window.confirm(`${agent.name} (${agent.hostname})\n${warning}\nRunning work may continue on the host. Jobs stay assigned until reconciled.`)) return;
    changing = fields.disabled = true;
    try {
      const issued = await request<Issued | undefined>(`/api/agents/${agent.id}/${action}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
      });
      if (!issued) document.dispatchEvent(new Event('agents-changed'));
      if (issued) showToken(issued, true);
      feedback(notice, issued ? 'Agent token rotated.' : 'Agent disabled.');
    } catch (error) {
      feedback(notice, (error as Error).message, true);
    } finally {
      changing = fields.disabled = false;
      void refresh();
    }
  }

  let generation = 0;
  async function refresh(): Promise<void> {
    if (changing || tab.getAttribute('aria-selected') !== 'true') return;
    const revision = ++generation;
    try {
      // Keep access controls available even if the optional measurements cannot be read.
      const hosts: (Health['hosts'][number] | Agent)[] = await request<Health>('/api/health')
        .then(health => health.hosts).catch(() => request<Agent[]>('/api/agents'));
      if (revision !== generation) return;
      const time = (date: Date) => new Date(date).toLocaleString();
      const rows = hosts.map(agent => {
        const row = document.createElement('tr');
        for (const value of [
          agent.name, agent.hostname, agent.agent_version || '—',
          agent.online ? 'Online' : agent.enabled ? 'Offline' : 'Offline (disabled)',
        ]) row.insertCell().textContent = value;
        row.cells[0].title = agent.id;
        const heartbeat = row.insertCell();
        const health = row.insertCell();
        const codex = row.insertCell();
        if ('heartbeat_fresh' in agent) {
          heartbeat.textContent = agent.last_seen_at
            ? `${agent.heartbeat_fresh ? 'Fresh' : 'Stale'} · ${time(agent.last_seen_at)}` : 'No heartbeat';
          heartbeat.title = 'Online requires an enabled agent and a heartbeat less than 30 seconds old.';
          const reason = !agent.enabled ? 'disabled' : !agent.last_seen_at ? 'no heartbeat'
            : !agent.heartbeat_fresh ? 'stale heartbeat' : !agent.observed_at ? 'no measurement'
            : !agent.current ? 'stale or mismatched measurement' : agent.status === 'Unknown' ? 'incomplete metrics' : '';
          health.textContent = [agent.status, reason, agent.observed_at && time(agent.observed_at)].filter(Boolean).join(' · ');
          const [cpu, memory, disks] = hostMeasurements(agent);
          health.title = agent.current ? `CPU ${cpu} · RAM ${memory} · ${disks}` : reason;
          const probe = agent.codex_readiness;
          codex.textContent = codexSummary(probe) + (probe ? ' · checked ' + time(probe.checked_at) : '');
          codex.title = probe?.run ? 'Last execution: ' + time(probe.run.finished_at) : 'No recent execution evidence';
        } else {
          heartbeat.textContent = agent.last_seen_at ? new Date(agent.last_seen_at).toLocaleString() : 'No heartbeat';
          health.textContent = codex.textContent = 'Observations unavailable';
        }
        if (agent.executors?.length) {
          const offered = agent.executors.map(c => [c.executor, c.provider ?? 'Unknown provider', ollamaSummary(c) ?? claudeMessage(c.status) ?? c.roles.join('/'),
            'tokens ' + c.tokens, 'quota ' + c.quota].join(' · '));
          codex.append(document.createElement('br'), offered.join(' | '));
          codex.title += '\n' + agent.executors.map(c => [c.executor, c.features.join(', '), c.quota_reading?.queried_at,
            c.quota_reading?.windows.map(w => w.minutes + ' min · ' + w.used_percent + '% used').join(', ')].filter(Boolean).join(' · ')).join('\n');
        }
        renderExecutionReadiness(row.insertCell(), 'execution_readiness' in agent ? agent.execution_readiness : undefined);
        const actions = row.insertCell();
        if (agent.enabled) for (const action of ['rotate', 'disable'] as const) {
          const button = document.createElement('button');
          button.type = 'button';
          button.textContent = action === 'rotate' ? 'Rotate token' : 'Disable';
          button.addEventListener('click', () => void change(agent, action));
          actions.append(button);
        }
        return row;
      });
      table.tBodies[0].replaceChildren(...rows);
      table.hidden = !rows.length;
      feedback(message, rows.length ? '' : 'No provisioned agents.');
    } catch (error) {
      if (revision !== generation) return;
      table.hidden = true;
      feedback(message, (error as Error).message, true);
    }
  }
  new MutationObserver(() => void refresh()).observe(tab, { attributeFilter: ['aria-selected'] });
  window.setInterval(() => void refresh(), 5000);
}

export function mountWorkspaces(): (project?: Project) => void {
  const heading = control('workspace-heading');
  const mode = control('workspace-mode');
  const controls = control('workspace-controls');
  const select = control<HTMLSelectElement>('workspace-select');
  const create = control<HTMLButtonElement>('workspace-new');
  const form = control<HTMLFormElement>('workspace-form');
  const fieldset = form.querySelector('fieldset')!;
  const name = control<HTMLInputElement>('workspace-name');
  const agent = control<HTMLSelectElement>('workspace-agent');
  const directory = control<HTMLInputElement>('workspace-directory');
  const repository = control<HTMLInputElement>('workspace-repository');
  const branch = control<HTMLInputElement>('workspace-branch');
  const codeProfile = control<HTMLSelectElement>('workspace-code-profile');
  const reviewProfile = control<HTMLSelectElement>('workspace-review-profile');
  const administrativeStatus = control('workspace-administrative-status');
  const showAdministrativeStatus = () => {
    administrativeStatus.hidden = codeProfile.value !== 'development-db' && reviewProfile.value !== 'administrative-review';
    const host = agents.find(item => item.id === agent.value);
    administrativeStatus.textContent = host?.online && host.administrative_test_capability
      ? 'The agent advertises the test database broker. Workspace and PostgreSQL readiness are verified at job start.'
      : 'The selected agent has no current administrative test capability.';
  };
  codeProfile.addEventListener('change', showAdministrativeStatus);
  reviewProfile.addEventListener('change', showAdministrativeStatus);
  for (const assignment of [agent, directory, repository, branch]) {
    assignment.addEventListener('change', () => {
      codeProfile.value = reviewProfile.value = 'restricted';
      showAdministrativeStatus();
    });
  }
  const primary = control<HTMLInputElement>('workspace-primary');
  const save = control<HTMLButtonElement>('workspace-save');
  const remove = control<HTMLButtonElement>('workspace-remove');
  const retry = control<HTMLButtonElement>('workspace-retry');
  const message = control('workspace-message');

  let project: Project | undefined;
  let generation = 0;
  let agents: Agent[] = [];
  let workspaces: Workspace[] = [];
  const openDefaults = control<HTMLButtonElement>('project-ai-open');
  const defaultsForm = control<HTMLFormElement>('project-ai-form');
  const role = control<HTMLSelectElement>('project-ai-type');
  const adapter = control<HTMLSelectElement>('project-ai-route');
  const model = control<HTMLSelectElement>('project-ai-model');
  const effort = control<HTMLSelectElement>('project-ai-effort');
  const strategy = control<HTMLSelectElement>('project-ai-strategy');
  const sessionSettings = control('project-session-settings');
  const sessionMode = control<HTMLSelectElement>('project-session-mode');
  const resetContext = control<HTMLInputElement>('project-session-reset');
  const escalationSettings = control('project-escalation-settings');
  const escalationEnabled = control<HTMLInputElement>('project-escalation-enabled');
  const escalationRetry = control<HTMLInputElement>('project-escalation-retry');
  const escalationModel = control<HTMLSelectElement>('project-escalation-model');
  const escalationEffort = control<HTMLSelectElement>('project-escalation-effort');
  const saveEscalation = control<HTMLButtonElement>('project-escalation-save');
  // M10.60: save feedback stays next to the triggering button and the form keeps its selection.
  const saveState = control('project-ai-save-state');
  const escalationState = control('project-escalation-state');
  let applySaved: ((input: { job_type: string; enabled?: boolean; session_mode?: string }, saved: unknown) => void) | undefined;
  const cliEfforts = Array.from(effort.options, option => option.value).filter(Boolean);
  let profileAgent: string | undefined;
  let defaultsRequest = 0;

  let cancelExpiry: (() => void) | undefined;

  function closeDefaults() {
    ++defaultsRequest;
    cancelExpiry?.();
    cancelExpiry = undefined;
    defaultsForm.hidden = true;
    profileAgent = undefined;
    applySaved = undefined;
    feedback(saveState, '');
    feedback(escalationState, '');
    model.onchange = role.onchange = escalationModel.onchange = escalationEnabled.onchange = null;
  }

  agent.addEventListener('change', () => {
    closeDefaults();
    openDefaults.disabled = agent.value !== workspaces.find(item => item.id === select.value)?.agent_id;
  });

  async function loadDefaults() {
    if (!project || !select.value || busy) return;
    closeDefaults();
    const number = defaultsRequest;
    feedback(message, '');
    try {
      const result = await request<Awaited<ReturnType<typeof import('./ai-profiles.js').getPreferences>>>(
        '/api/projects/' + project.id + '/ai-profiles/' + select.value, { signal: AbortSignal.timeout(5000) });
      if (number !== defaultsRequest) return;
      if (!result.enabled) throw new Error('Project defaults require migration 031.');
      const catalog = result.catalog;
      profileAgent = catalog.agent_id;
      const models = new Map<string, Set<string>>();
      function setModels() {
        models.clear();
        const current = catalog.executors.find(c => c.executor + '/' + (c.provider ?? '') === adapter.value);
        const entries = current?.models ?? (!current || current.executor === 'codex' ? catalog.models : []);
        for (const item of entries ?? []) {
          const reported = models.get(item.model) ?? new Set<string>();
          item.efforts.forEach(value => reported.add(value));
          models.set(item.model, reported);
        }
      }
      setModels();
      const renderModels = (select: HTMLSelectElement, value: string, regular: boolean) => {
        const options = [new Option(regular ? 'CLI default' : 'Select a model', '')];
        for (const id of models.keys()) {
          options.push(new Option(id + (id === value && staleCatalog(catalog) ? ' (unconfirmed)' : ''), id));
        }
        if (value && !models.has(value)) options.push(new Option(value + ' (unconfirmed)', value));
        select.replaceChildren(...options);
        select.value = value;
      };
      const renderEfforts = (select: HTMLSelectElement, selectedModel: string, value: string, regular: boolean) => {
        const reported = models.get(selectedModel);
        const local = regular && adapter.value.startsWith('ollama/');
        const supported = selectedModel || local ? cliEfforts.filter(item => reported?.has(item)) : regular ? cliEfforts : [];
        const options = [new Option(local ? 'Local default' : regular ? 'CLI default' : 'Select a reasoning effort', '')];
        for (const item of supported) {
          options.push(new Option((local && item === 'none' ? 'Off' : item) + (selectedModel && item === value && staleCatalog(catalog) ? ' (unconfirmed)' : ''), item));
        }
        if (value && !supported.includes(value)) options.push(new Option(value + ' (unconfirmed)', value));
        select.replaceChildren(...options);
        select.value = value;
      };
      const source = () => {
        const reported = models.get(model.value);
        const current = catalog.executors.find(c => c.executor + '/' + (c.provider ?? '') === adapter.value);
        if (current && current.executor !== 'codex') {
          control('project-ai-source').textContent = [catalog.name, ollamaSummary(current) ?? claudeMessage(current.status) ?? current.executor, current.features.join(', '),
            'Reported efforts ' + ([...(reported ?? [])].join(', ') || 'unknown')].join(' · ');
          return;
        }
        control('project-ai-source').textContent = [catalog.name, catalog.source,
          catalog.catalog_at && new Date(catalog.catalog_at).toLocaleString(), staleCatalog(catalog) && 'Stale catalog',
          catalog.models === null ? 'No catalog' : !models.size && 'No reported models', 'Access unverified',
          reported?.size && 'Reported efforts: ' + [...reported].join(', ')].filter(Boolean).join(' · ');
      };
      model.onchange = () => {
        renderModels(model, model.value, true);
        const value = !model.value || models.get(model.value)?.has(effort.value) ? effort.value : '';
        renderEfforts(effort, model.value, value, true);
        source();
      };
      role.onchange = () => {
        const type = role.value === 'CODE' ? 'CODE' : 'REVIEW';
        // A role-labelled error stays visible. Unsaved changes of the other role are not kept.
        if (!saveState.classList.contains('dialog-error')) feedback(saveState, '');
        const values = result.defaults[type];
        const selected = (values.executor ?? 'codex') + '/' + (values.provider ?? '');
        const routes = new Set([selected, ...catalog.executors.filter(c => c.roles.includes(type)).map(c => c.executor + '/' + (c.provider ?? ''))]);
        adapter.replaceChildren(...[...routes].map(id => new Option(id.endsWith('/') ? id + ' CLI default' : id, id)));
        adapter.disabled = !result.executor_contract;
        adapter.value = selected;
        setModels();
        adapter.onchange = () => {
          setModels();
          const local = catalog.executors.find(c => c.executor + '/' + c.provider === adapter.value)?.ollama;
          renderModels(model, local?.profile?.model ?? '', true);
          renderEfforts(effort, model.value, '', true);
          source();
        };
        sessionSettings.hidden = !result.session_modes;
        sessionMode.value = result.session_modes?.[type] ?? 'job';
        resetContext.checked = false;
        renderModels(model, values.model ?? '', true);
        renderEfforts(effort, model.value, values.reasoning_effort ?? '', true);
        strategy.value = values.strategy;
        source();
      };
      const rule = result.escalation;
      escalationSettings.hidden = result.retry_limit === null;
      escalationEnabled.checked = rule?.enabled ?? false;
      escalationRetry.max = String(result.retry_limit ?? 0);
      escalationRetry.value = String(rule?.retry ?? 3);
      control('project-escalation-limit').textContent = 'Current automatic CODE retry limit ' + (result.retry_limit ?? 0);
      const suggestedModel = models.has('gpt-6.3-astra') ? 'gpt-6.3-astra' : '';
      renderModels(escalationModel, rule?.model ?? suggestedModel, false);
      renderEfforts(escalationEffort, escalationModel.value,
        rule?.reasoning_effort ?? (models.get(suggestedModel)?.has('medium') ? 'medium' : ''), false);
      escalationEnabled.onchange = () => {
        escalationRetry.disabled = escalationModel.disabled = escalationEffort.disabled = !escalationEnabled.checked;
      };
      escalationModel.onchange = () => {
        renderModels(escalationModel, escalationModel.value, false);
        const value = models.get(escalationModel.value)?.has(escalationEffort.value) ? escalationEffort.value : '';
        renderEfforts(escalationEffort, escalationModel.value, value, false);
      };
      // Keep the loaded state in step with the persisted values so a role switch shows what was saved.
      applySaved = (input, saved) => {
        if (input.job_type === 'ESCALATION') {
          result.escalation = input.enabled ? { ...saved as NonNullable<typeof rule>, enabled: true }
            : result.escalation && { ...result.escalation, enabled: false };
          return;
        }
        const type = input.job_type === 'CODE' ? 'CODE' : 'REVIEW';
        result.defaults[type] = saved as typeof result.defaults[typeof type];
        if (input.session_mode && result.session_modes)
          result.session_modes[type] = input.session_mode as typeof result.session_modes[typeof type];
        resetContext.checked = false;
      };
      escalationEnabled.dispatchEvent(new Event('change'));
      role.dispatchEvent(new Event('change'));
      editProviders(control('provider-policy'), result, () => {
        const [executor, provider] = adapter.value.split('/');
        return { executor, provider: provider || null, model: model.value || null,
          reasoning_effort: effort.value as import('./provider-policy.js').Selection['reasoning_effort'] || null };
      }, policy => {
        if (number === defaultsRequest) void saveDefaults({ previous: result.providers?.approval?.id ?? null, policy },
          policy ? 'Provider policy approved.' : 'Provider policy disabled.', { policy: true });
      });
      defaultsForm.hidden = false;
      cancelExpiry = onCatalogExpiry(catalog, () => {
        renderModels(model, model.value, true);
        renderEfforts(effort, model.value, effort.value, true);
        renderModels(escalationModel, escalationModel.value, false);
        renderEfforts(escalationEffort, escalationModel.value, escalationEffort.value, false);
        source();
      });
    } catch (error) {
      if (number === defaultsRequest) feedback(message, (error as Error).message, true);
    }
  }
  openDefaults.onclick = () => void loadDefaults();
  async function saveDefaults(values: { job_type?: string; enabled?: boolean; session_mode?: string } & Record<string, unknown>,
    success: string, { policy = false, state = saveState, failure = '' } = {}) {
    // Report a refused save where it was triggered instead of ignoring the click.
    const status = policy ? message : state;
    if (!project || project.readonly || project.archived) return;
    if (busy || !profileAgent) {
      feedback(status, (failure ? failure + ' · ' : '') + 'Workspace data is still loading. Try again.', true);
      return;
    }
    const number = defaultsRequest;
    const fields = defaultsForm.querySelector('fieldset')!;
    fields.disabled = true;
    feedback(status, policy ? '' : 'Saving…');
    try {
      const saved = await request('/api/projects/' + project.id + (policy ? '/provider-policy' : '/ai-profiles'), {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(policy ? values : { ...values, workspace_id: select.value, agent_id: profileAgent }),
      });
      if (number === defaultsRequest) {
        if (policy) closeDefaults();
        else applySaved?.(values as { job_type: string }, saved);
        feedback(status, success);
      }
    } catch (error) {
      if (number === defaultsRequest) feedback(status, (failure ? failure + ' · ' : '') + (error as Error).message, true);
    } finally { fields.disabled = false; }
  }
  defaultsForm.onsubmit = event => {
    event.preventDefault();
    const [executor, provider] = adapter.value.split('/');
    void saveDefaults({ job_type: role.value, ...(!adapter.disabled && { executor, provider: provider || null }), model: model.value || null, reasoning_effort: effort.value || null,
      strategy: strategy.value,
      ...(!sessionSettings.hidden && { session_mode: sessionMode.value, reset_context: resetContext.checked }) },
    'Project ' + role.value + ' defaults saved.', { failure: 'Project ' + role.value + ' defaults not saved' });
  };
  saveEscalation.onclick = () => {
    const enabled = escalationEnabled.checked;
    if (enabled && (!escalationRetry.value || !escalationRetry.reportValidity() || !escalationModel.value || !escalationEffort.value)) {
      feedback(escalationState, 'Choose a retry within the limit, an escalation model and a reasoning effort.', true);
      return;
    }
    void saveDefaults({ job_type: 'ESCALATION', enabled, ...(enabled && {
      retry: escalationRetry.valueAsNumber, model: escalationModel.value, reasoning_effort: escalationEffort.value,
    }) }, enabled ? 'Model escalation saved.' : 'Model escalation disabled.', { state: escalationState, failure: 'Model escalation not saved' });
  };
  let busy = false;

  let refreshPending = false;
  function setBusy(value: boolean): void {
    busy = value;
    if (!busy && refreshPending && !controls.hidden) void refreshAgents();
    select.disabled = value;
    create.disabled = value || !agents.some(item => item.enabled);
    fieldset.disabled = value || Boolean(project?.readonly || project?.archived);
  }

  function show(workspace?: Workspace, creating = false): void {
    closeDefaults();
    openDefaults.disabled = false;
    openDefaults.hidden = !workspace || save.hidden;
    form.hidden = !workspace && !creating;
    select.value = workspace?.id ?? '';
    name.value = workspace?.name ?? '';
    agent.value = workspace?.agent_id ?? '';
    directory.value = workspace?.working_directory ?? '';
    repository.value = workspace?.repository_path ?? '';
    branch.value = workspace?.main_branch ?? '';
    codeProfile.value = workspace?.code_profile ?? 'restricted';
    reviewProfile.value = workspace?.review_profile ?? 'restricted';
    showAdministrativeStatus();
    primary.checked = workspace?.primary_workspace ?? false;
    remove.hidden = !workspace || save.hidden;
  }

  function options(): void {
    select.replaceChildren(new Option(workspaces.length ? 'Select workspace' : 'No workspaces', ''),
      ...workspaces.map(item => new Option(item.name + (item.primary_workspace ? ' (primary)' : ''), item.id)));
    agentOptions();
  }

  function agentOptions(): void {
    const selected = agent.value;
    agent.replaceChildren(new Option('Select agent', ''),
      ...agents.map(item => {
        const option = new Option(`${item.name} · ${item.hostname}${item.enabled ? '' : ' (disabled)'}`, item.id);
        option.disabled = !item.enabled;
        return option;
      }));
    if (agents.some(item => item.id === selected)) agent.value = selected;
  }

  let agentRequest = 0;
  async function refreshAgents() {
    if (!project) return;
    refreshPending = true;
    if (busy || controls.hidden) return;
    const revision = generation;
    const requestId = ++agentRequest;
    try {
      const directory = await request<Agent[]>('/api/agents');
      if (revision !== generation || requestId !== agentRequest || busy) return;
      refreshPending = false;
      if (directory.length === agents.length && directory.every(({ id, name, hostname, enabled, online, administrative_test_capability }, index) => {
        const old = agents[index];
        return old.id === id && old.name === name && old.hostname === hostname && old.enabled === enabled && old.online === online &&
          old.administrative_test_capability === administrative_test_capability;
      })) return;
      agents = directory;
      agentOptions();
      showAdministrativeStatus();
      create.disabled = !agents.some(item => item.enabled);
      if (!create.disabled && message.textContent === 'Provision an agent before adding a workspace.') feedback(message, '');
    } catch (error) {
      if (revision === generation && requestId === agentRequest && !busy) feedback(message, (error as Error).message, true);
    }
  }
  document.addEventListener('agents-changed', refreshAgents);
  agent.addEventListener('focus', refreshAgents);
  const panel = control('workspaces-panel');
  new MutationObserver(() => {
    if (!panel.hidden) void refreshAgents();
  }).observe(panel, { attributes: true, attributeFilter: ['hidden'] });

  async function load(current?: Project, retrying = false): Promise<void> {
    const revision = ++generation;
    project = current;
    controls.hidden = true;
    retry.hidden = true;
    if (!retrying) feedback(message, '');
    heading.textContent = current ? `Workspaces · ${current.name}` : 'Select a project to view its workspaces.';
    mode.textContent = [current?.archived && 'Archived', current?.readonly && 'Read-only'].filter(Boolean).join(' · ');
    mode.hidden = !mode.textContent;
    create.hidden = save.hidden = Boolean(mode.textContent);
    show();
    if (!current) return;
    setBusy(true);
    try {
      const [records, directory] = await Promise.all([
        request<Workspace[]>(`/api/projects/${current.id}/workspaces`), request<Agent[]>('/api/agents'),
      ]);
      if (revision !== generation) return;
      workspaces = records;
      agents = directory;
      options();
      show(workspaces[0]);
      controls.hidden = false;
      feedback(message, !agents.some(item => item.enabled) && !create.hidden ? 'Provision an agent before adding a workspace.' : '');
    } catch (error) {
      if (revision !== generation) return;
      feedback(message, (error as Error).message, true);
      retry.hidden = false;
    } finally {
      if (revision === generation) setBusy(false);
    }
  }

  async function mutate(deleting = false): Promise<void> {
    if (!project || busy || project.readonly || project.archived) return;
    const id = select.value;
    if (deleting && (!id || !window.confirm('Remove this workspace assignment?'))) return;
    const revision = generation;
    const fields: WorkspaceFields = {
      name: name.value, agent_id: agent.value, working_directory: directory.value,
      repository_path: repository.value.trim() ? repository.value : null,
      code_profile: codeProfile.value as WorkspaceFields['code_profile'],
      review_profile: reviewProfile.value as WorkspaceFields['review_profile'],
      main_branch: branch.value.trim() ? branch.value : null, primary_workspace: primary.checked,
    };
    const path = `/api/projects/${project.id}/workspaces${id ? '/' + id : ''}`;
    setBusy(true);
    if (!deleting) feedback(message, 'Checking paths on the assigned agent…');
    try {
      const saved = await request<Workspace>(path, deleting ? { method: 'DELETE' } : {
        method: id ? 'PUT' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(fields),
      });
      if (revision !== generation) return;
      workspaces = workspaces.filter(item => item.id !== id);
      if (!deleting) workspaces.push(saved);
      options();
      show(deleting ? workspaces[0] : saved);
      feedback(message, deleting ? 'Workspace removed.' : 'Workspace saved.');
    } catch (error) {
      if (revision === generation) feedback(message, (error as Error).message, true);
    } finally {
      if (revision === generation) setBusy(false);
    }
  }

  create.addEventListener('click', () => { feedback(message, ''); show(undefined, true); name.focus(); });
  select.addEventListener('change', () => {
    show(workspaces.find(item => item.id === select.value));
    feedback(message, '');
  });
  form.addEventListener('submit', event => { event.preventDefault(); void mutate(); });
  remove.addEventListener('click', () => void mutate(true));
  retry.addEventListener('click', () => void load(project, true));
  return current => void load(current);
}
