import { feedback } from './feedback.mjs';
import type { Agent } from './agents.js';
import type { Project } from './projects.js';
import type { Workspace, WorkspaceFields } from './workspaces.js';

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
      const reference = registration && typeof body.correlation_id === 'string' &&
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
      const created = await request<{ id: string; token: string }>('/api/agents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: name.value, hostname: hostname.value }),
      });
      form.reset();
      form.hidden = true;
      create.hidden = false;
      feedback(notice, 'Agent created.');
      create.focus();
      id.textContent = created.id;
      token.textContent = created.token;
      provisioning.showModal();
      void refresh();
    } catch (error) {
      feedback(notice, (error as Error).message, true);
    } finally {
      fields.disabled = false;
    }
  });

  let loading = false;
  async function refresh(): Promise<void> {
    if (loading || tab.getAttribute('aria-selected') !== 'true') return;
    loading = true;
    try {
      const agents = await request<Agent[]>('/api/agents');
      const rows = agents.map(agent => {
        const row = document.createElement('tr');
        for (const value of [
          agent.name, agent.hostname, agent.agent_version || '—',
          agent.online ? 'Online' : agent.enabled ? 'Offline' : 'Offline (disabled)',
          agent.last_seen_at ? new Date(agent.last_seen_at).toLocaleString() : 'Never',
        ]) row.insertCell().textContent = value;
        return row;
      });
      table.tBodies[0].replaceChildren(...rows);
      table.hidden = !rows.length;
      feedback(message, rows.length ? '' : 'No provisioned agents.');
    } catch (error) {
      table.hidden = true;
      feedback(message, (error as Error).message, true);
    } finally {
      loading = false;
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
  for (const assignment of [agent, directory, repository, branch]) {
    assignment.addEventListener('change', () => {
      codeProfile.value = reviewProfile.value = 'restricted';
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
  let busy = false;

  function setBusy(value: boolean): void {
    busy = value;
    select.disabled = value;
    create.disabled = value || !agents.length;
    fieldset.disabled = value || Boolean(project?.readonly || project?.archived);
  }

  function show(workspace?: Workspace, creating = false): void {
    form.hidden = !workspace && !creating;
    select.value = workspace?.id ?? '';
    name.value = workspace?.name ?? '';
    agent.value = workspace?.agent_id ?? '';
    directory.value = workspace?.working_directory ?? '';
    repository.value = workspace?.repository_path ?? '';
    branch.value = workspace?.main_branch ?? '';
    codeProfile.value = workspace?.code_profile ?? 'restricted';
    reviewProfile.value = workspace?.review_profile ?? 'restricted';
    primary.checked = workspace?.primary_workspace ?? false;
    remove.hidden = !workspace || save.hidden;
  }

  function options(): void {
    select.replaceChildren(new Option(workspaces.length ? 'Select workspace' : 'No workspaces', ''),
      ...workspaces.map(item => new Option(item.name + (item.primary_workspace ? ' (primary)' : ''), item.id)));
    agent.replaceChildren(new Option('Select agent', ''),
      ...agents.map(item => new Option(`${item.name} · ${item.hostname}`, item.id)));
  }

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
      feedback(message, !agents.length && !create.hidden ? 'Provision an agent before adding a workspace.' : '');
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
