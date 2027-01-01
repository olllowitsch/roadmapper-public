import { editProviders } from './provider-ui.mjs';
import { ollamaSummary, claudeMessage, codexSummary, hostMeasurements, hostGrid, type HostRow, onCatalogExpiry, staleCatalog } from './health-ui.mjs';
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
  const showAgents = hostGrid(control('agents-table'), [
    ['name','Name',165], ['host','Host',185], ['version','Version',120], ['connection','Connection',150],
    ['readiness','Execution readiness',210], ['actions','Actions',208], ['heartbeat','Heartbeat',245],
    ['health','Host health',200], ['login','Executors and Codex login',315],
  ]);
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
    form.dataset.dirty = 'true';
    name.focus();
  });
  form.addEventListener('discard', () => {
    delete form.dataset.dirty;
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
    form.dataset.saving = 'true';
    try {
      const created = await request<Issued>('/api/agents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: name.value, hostname: hostname.value }),
      });
      delete form.dataset.dirty;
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
      delete form.dataset.saving;
    }
  });

  let changing = false;
  async function change(agent: Pick<Agent, 'name' | 'hostname' | 'id'>, action: 'rotate' | 'disable'): Promise<void> {
    if (changing || fields.disabled) return;
    const warning = action === 'rotate'
      ? 'Rotate token? The old token stops working immediately. Pulls and reports require the new token on the host.'
      : 'Disable agent? All pulls, reports and new assignments will be blocked. Recovery requires local provisioning.';
    if (!window.confirm(`${agent.name} (${agent.hostname})\n${warning}\nRunning work may continue on the host. Jobs stay assigned until reconciled.`)) return;
    form.dataset.saving = 'true';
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
      delete form.dataset.saving;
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
      const time = (date: Date | string) => new Date(date).toLocaleString();
      const rows = hosts.map((agent): HostRow => {
        const details: string[] = [];
        const observed = 'heartbeat_fresh' in agent ? agent : undefined;
        const probe = observed?.codex_readiness ?? null;
        const heartbeat = agent.last_seen_at ? (observed ? observed.heartbeat_fresh ? 'Fresh · ' : 'Stale · ' : '') +
          time(agent.last_seen_at) : 'No heartbeat';
        if (observed) {
          const reason = !agent.enabled ? 'disabled' : !agent.last_seen_at ? 'no heartbeat'
            : !observed.heartbeat_fresh ? 'stale heartbeat' : !observed.observed_at ? 'no measurement'
            : !observed.current ? 'stale or mismatched measurement' : observed.status === 'Unknown' ? 'incomplete metrics' : '';
          details.push([observed.status, reason, observed.observed_at && time(observed.observed_at)].filter(Boolean).join(' · '));
          if (observed.current) details.push(hostMeasurements(observed).join(' · '));
          details.push(codexSummary(probe) + (probe ? ' · checked ' + time(probe.checked_at) : ''),
            probe?.run ? 'Last execution: ' + time(probe.run.finished_at) : 'No recent execution evidence');
        }
        for (const c of agent.executors ?? []) details.push([c.executor, c.provider ?? 'Unknown provider',
          ollamaSummary(c) ?? claudeMessage(c.status) ?? c.roles.join('/'), 'tokens ' + c.tokens, 'quota ' + c.quota,
          c.features.join(', '), c.quota_reading?.queried_at,
          c.quota_reading?.windows.map(w => w.minutes + ' min · ' + w.used_percent + '% used').join(', ')].filter(Boolean).join(' · '));
        return {
          id: agent.id, details, readiness: observed?.execution_readiness,
          values: { name: agent.name, host: agent.hostname, version: agent.agent_version || '—',
            connection: agent.online ? 'Online' : agent.enabled ? 'Offline' : 'Offline (disabled)',
            heartbeat, health: observed?.status ?? 'Observations unavailable',
            login: [...(agent.executors ?? []).map(c => c.executor), observed ? codexSummary(probe) : 'Observations unavailable'].join(' · ') },
          actions() {
            const actions = document.createElement('span');
            if (agent.enabled) for (const action of ['rotate', 'disable'] as const) {
              const button = document.createElement('button');
              button.type = 'button';
              button.textContent = action === 'rotate' ? 'Rotate token' : 'Disable';
              button.onclick = () => void change(agent, action);
              actions.append(button);
            }
            return actions;
          },
        };
      });
      showAgents(rows);
      feedback(message, rows.length ? '' : 'No provisioned agents.');
    } catch (error) {
      if (revision !== generation) return;
      showAgents([]);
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
  const administrativeStatus = control('workspace-administrative-status');
  const showAdministrativeStatus = () => {
    administrativeStatus.hidden = codeProfile.value !== 'development-db';
    const host = agents.find(item => item.id === agent.value);
    administrativeStatus.textContent = host?.online && host.administrative_test_capability
      ? 'The agent advertises the test database broker. Workspace and PostgreSQL readiness are verified at job start.'
      : 'The selected agent has no current administrative test capability.';
  };
  codeProfile.addEventListener('change', showAdministrativeStatus);
  for (const assignment of [agent, directory, repository, branch]) {
    assignment.addEventListener('change', () => {
      codeProfile.value = 'restricted';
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
  const defaultsMessage = control('defaults-message');
  const openDefaults = control<HTMLButtonElement>('project-ai-open');
  const defaultsForm = control<HTMLFormElement>('project-ai-form');
  const aiPanel = control('ai-panel');
  const saveDefaults = defaultsForm.querySelector<HTMLButtonElement>('button[type=submit]')!;
  const profileFields = defaultsForm.querySelector('fieldset')!;
  const saveState = control('project-ai-save-state');
  const policyPanel = control('provider-policy');
  const cliEfforts = Array.from(control<HTMLSelectElement>('project-ai-effort').options, option => option.value).filter(Boolean);
  let defaultsRequest = 0;
  let catalogEvents = new AbortController();
  let cancelExpiry: (() => void) | undefined;
  let savingDefaults = false;

  function closeDefaults() {
    ++defaultsRequest;
    catalogEvents.abort();
    catalogEvents = new AbortController();
    cancelExpiry?.();
    cancelExpiry = undefined;
    defaultsForm.hidden = true;
    saveDefaults.hidden = true;
    policyPanel.hidden = true;
    defaultsForm.onsubmit = null;
    savingDefaults = profileFields.disabled = false;
    delete defaultsForm.dataset.dirty;
    delete defaultsForm.dataset.saving;
    feedback(saveState, '');
  }

  agent.addEventListener('change', () => {
    closeDefaults();
    openDefaults.disabled = agent.value !== workspaces.find(item => item.id === select.value)?.agent_id;
  });

  async function loadDefaults() {
    if (!project || busy || savingDefaults) return;
    const readOnly = project.archived || project.readonly || !select.value ||
      !agents.some(item => item.id === agent.value && item.enabled);
    if (!readOnly && (openDefaults.disabled || openDefaults.hidden)) return;
    closeDefaults();
    const number = defaultsRequest;
    const path = '/api/projects/' + project.id;
    const workspace = select.value;
    feedback(defaultsMessage, 'Loading AI defaults…');
    try {
      if (readOnly) {
        const saved = await request<Awaited<ReturnType<typeof import('./ai-profiles.js').profileState>>>(
          path + '/ai-profiles', { signal: AbortSignal.timeout(5000) });
        if (number !== defaultsRequest) return;
        for (const role of ['CODE','REVIEW'] as const) {
          const prefix = role === 'CODE' ? 'project' : 'review';
          const values = saved.defaults[role];
          const showValue = (field: string, value: string) =>
            control<HTMLSelectElement>(prefix + '-' + field).replaceChildren(new Option(value || 'CLI default', value));
          showValue('ai-route', [values.executor ?? 'codex',values.provider].filter(Boolean).join('/'));
          showValue('ai-model', values.model ?? '');
          showValue('ai-effort', values.reasoning_effort ?? '');
          control(prefix + '-ai-source').textContent = '';
        }
        profileFields.disabled = true;
        defaultsForm.hidden = false;
        feedback(defaultsMessage, 'Saved project defaults · read-only');
        return;
      }
      const result = await request<Awaited<ReturnType<typeof import('./ai-profiles.js').getPreferences>>>(
        path + '/ai-profiles/' + workspace, { signal: AbortSignal.timeout(5000) });
      if (number !== defaultsRequest) return;
      if (!result.enabled) throw new Error('Project defaults require migration 031.');
      const catalog = result.catalog;
      if (catalog.agent_id !== agent.value) throw new Error('Workspace agent changed. Reload workspaces.');
      feedback(defaultsMessage, 'Project defaults for all workspaces · Catalog from ' + name.value + ' · ' + catalog.name);
      function editor(type: 'CODE' | 'REVIEW') {
        const prefix = type === 'CODE' ? 'project' : 'review';
        const adapter = control<HTMLSelectElement>(prefix + '-ai-route');
        const model = control<HTMLSelectElement>(prefix + '-ai-model');
        const effort = control<HTMLSelectElement>(prefix + '-ai-effort');
        const note = control(prefix + '-ai-source');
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
            note.textContent = type + ' · ' + [catalog.name, ollamaSummary(current) ?? claudeMessage(current.status) ?? current.executor, current.features.join(', '),
              'Reported efforts ' + ([...(reported ?? [])].join(', ') || 'unknown')].join(' · ');
            return;
          }
          note.textContent = type + ' · ' + [catalog.name, catalog.source,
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
        renderModels(model, values.model ?? '', true);
        renderEfforts(effort, model.value, values.reasoning_effort ?? '', true);
        source();

        const selection = () => {
          const [executor, provider] = adapter.value.split('/');
          return { executor, provider: provider || null, model: model.value || null,
            reasoning_effort: effort.value as import('./provider-policy.js').Selection['reasoning_effort'] || null };
        };
        const read = () => {
          const { executor, provider, ...choice } = selection();
          return { job_type: type, ...(!adapter.disabled && { executor, provider }), ...choice, strategy: values.strategy };
        };
        let original = JSON.stringify(read());
        return { selection, read, changed: () => JSON.stringify(read()) !== original,
          commit() { original = JSON.stringify(read()); },
          expire() {
            renderModels(model, model.value, true);
            renderEfforts(effort, model.value, effort.value, true);
            source();
          } };
      }
      const CODE = editor('CODE'), REVIEW = editor('REVIEW');
      const changes = () => [CODE, REVIEW].filter(row => row.changed()).map(row => row.read());
      let policyDirty = false;
      const policyChanged = () => { policyDirty = true; defaultsForm.dataset.dirty = 'true'; };
      async function save(policy?: unknown) {
        if (number !== defaultsRequest || savingDefaults || busy || !project || project.readonly || project.archived) return;
        const updates = changes();
        const special = policy !== undefined;
        if (special && !window.confirm(project.name + ' · ' + (policy ? 'Approve' : 'Disable') +
            ' provider policy immediately? Pending orders and active run approvals may be invalidated.')) return;
        if (!special && !updates.length) {
          if (!policyDirty) delete defaultsForm.dataset.dirty;
          feedback(saveState, policyDirty ? 'Use Approve provider policy to apply policy changes separately.' : 'No profile changes.');
          return;
        }
        const label = special ? 'Provider policy' : 'Project ' + updates.map(row => row.job_type).join(' + ') + ' defaults';
        savingDefaults = profileFields.disabled = openDefaults.disabled = true;
        defaultsForm.dataset.saving = 'true';
        feedback(saveState, 'Saving…');
        try {
          const saved = await request<{ binding: string }>(path + (special ? '/provider-policy' : '/ai-profiles'), {
            method: 'PUT', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(special ? { previous: result.providers?.approval?.id ?? null, policy }
              : { workspace_id: workspace, agent_id: catalog.agent_id, expected: result.binding, changes: updates }),
            signal: AbortSignal.timeout(15000),
          });
          if (number !== defaultsRequest) return;
          if (special) {
            policyDirty = false;
            policyPanel.hidden = true;
            if (!updates.length) delete defaultsForm.dataset.dirty;
            feedback(saveState, 'Provider policy ' + (policy ? 'approved.' : 'disabled.') +
              (updates.length ? ' Profile changes are still unsaved.' : '') + ' Reload AI defaults for current policy.');
          } else {
            result.binding = saved.binding;
            CODE.commit();
            REVIEW.commit();
            if (!policyDirty) delete defaultsForm.dataset.dirty;
            feedback(saveState, label + ' saved.' + (policyDirty ? ' Provider policy changes still need separate approval.' : ''));
          }
        } catch (error) {
          if (number === defaultsRequest) feedback(saveState, label +
            ((error instanceof TypeError || error instanceof DOMException) ? ' · Save outcome unknown. Reload before retrying.' :
              ' not saved · ' + (error as Error).message), true);
        } finally {
          if (number === defaultsRequest) {
            savingDefaults = profileFields.disabled = openDefaults.disabled = false;
            delete defaultsForm.dataset.saving;
          }
        }
      }
      defaultsForm.onsubmit = event => { event.preventDefault(); void save(); };
      saveDefaults.hidden = false;
      editProviders(policyPanel, result, role => (role === 'CODE' ? CODE : REVIEW).selection(), policy => void save(policy), policyChanged);
      defaultsForm.hidden = false;
      cancelExpiry = onCatalogExpiry(catalog, () => {
        CODE.expire();
        REVIEW.expire();
      });
    } catch (error) {
      if (number === defaultsRequest) feedback(defaultsMessage, (error as Error).message, true);
    }
  }
  openDefaults.onclick = () => {
    if (!defaultsForm.dataset.dirty || window.confirm('Discard unsaved AI defaults and reload?')) void loadDefaults();
  };
  defaultsForm.addEventListener('discard', closeDefaults);
  new MutationObserver(() => {
    if (!aiPanel.hidden && !defaultsForm.dataset.dirty) void loadDefaults();
    else if (aiPanel.hidden && !savingDefaults) closeDefaults();
  }).observe(aiPanel, { attributeFilter: ['hidden'] });
  let busy = false;

  let refreshPending = false;
  function setBusy(value: boolean): void {
    busy = value;
    if (!busy && !aiPanel.hidden && defaultsForm.hidden) void loadDefaults();
    remove.disabled = value;
    if (!busy && refreshPending && !controls.hidden) void refreshAgents();
    select.disabled = value;
    create.disabled = value || !agents.some(item => item.enabled);
    fieldset.disabled = value || Boolean(project?.readonly || project?.archived);
  }

  function show(workspace?: Workspace, creating = false): void {
    closeDefaults();
    openDefaults.disabled = false;
    delete form.dataset.dirty;
    openDefaults.hidden = !workspace || save.hidden;
    defaultsMessage.textContent = workspace ? 'Model catalog · ' + workspace.name : 'Select a saved workspace in Workspaces to configure AI defaults.';
    form.hidden = !workspace && !creating;
    select.value = workspace?.id ?? '';
    if (!creating) selectedWorkspace = select.value;
    name.value = workspace?.name ?? '';
    agent.value = workspace?.agent_id ?? '';
    directory.value = workspace?.working_directory ?? '';
    repository.value = workspace?.repository_path ?? '';
    branch.value = workspace?.main_branch ?? '';
    codeProfile.value = workspace?.code_profile ?? 'restricted';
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
    heading.hidden = !!current;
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
    if (deleting && (!id || !window.confirm(project.name + ' · Remove workspace “' + workspaces.find(item => item.id === id)?.name + '” (' + id + ')? This removes the assignment immediately.'))) return;
    const revision = generation;
    const fields: WorkspaceFields = {
      name: name.value, agent_id: agent.value, working_directory: directory.value,
      repository_path: repository.value.trim() ? repository.value : null,
      code_profile: codeProfile.value as WorkspaceFields['code_profile'],
      main_branch: branch.value.trim() ? branch.value : null, primary_workspace: primary.checked,
    };
    const path = `/api/projects/${project.id}/workspaces${id ? '/' + id : ''}`;
    form.dataset.saving = 'true';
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
      if (revision === generation) { delete form.dataset.saving; setBusy(false); }
    }
  }

  let selectedWorkspace = '';
  form.addEventListener('discard', () => { show(workspaces.find(item => item.id === selectedWorkspace)); feedback(message, ''); });
  create.addEventListener('click', () => {
    if (form.dataset.dirty && !window.confirm('Discard unsaved workspace changes?')) return;
    feedback(message, '');
    show(undefined, true);
    form.dataset.dirty = 'true';
    name.focus();
  });
  select.addEventListener('change', () => {
    if (form.dataset.dirty && !window.confirm('Discard unsaved workspace changes?')) { select.value = selectedWorkspace; return; }
    show(workspaces.find(item => item.id === select.value));
    feedback(message, '');
  });
  form.addEventListener('submit', event => { event.preventDefault(); void mutate(); });
  remove.addEventListener('click', () => void mutate(true));
  retry.addEventListener('click', () => void load(project, true));
  return current => void load(current);
}
