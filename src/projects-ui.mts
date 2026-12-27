import { mountProjectImport } from './project-import-ui.mjs';
import type { DashboardTarget } from './dashboard.js';
import type { Project } from './projects.js';
import { readPreference, writePreference } from './ui-storage.mjs';

export function mountProjects(
  openProjects: (project?: Project) => void, selectProject: (project?: Project, target?: DashboardTarget) => void,
) {
  const active = document.querySelector<HTMLSelectElement>('#active-project')!;
  const archived = document.querySelector<HTMLSelectElement>('#archived-project')!;
  const archive = document.querySelector<HTMLDetailsElement>('#project-archive')!;
  const create = document.querySelector<HTMLButtonElement>('#new-project')!;
  const form = document.querySelector<HTMLFormElement>('#project-form')!;
  const fieldset = form.querySelector('fieldset')!;
  const name = document.querySelector<HTMLTextAreaElement>('#project-name')!;
  const description = document.querySelector<HTMLTextAreaElement>('#project-description')!;
  const heading = document.querySelector<HTMLElement>('#project-heading')!;
  const empty = document.querySelector<HTMLElement>('#project-empty')!;
  const mode = document.querySelector<HTMLElement>('#project-mode')!;
  const message = document.querySelector<HTMLElement>('#project-message')!;
  const retry = document.querySelector<HTMLButtonElement>('#project-retry')!;
  const save = document.querySelector<HTMLButtonElement>('#project-save')!;
  const archiveProject = document.querySelector<HTMLButtonElement>('#project-archive-action')!;
  const restore = document.querySelector<HTMLButtonElement>('#project-restore')!;
  const exportProject = document.querySelector<HTMLButtonElement>('#project-export')!;
  const exportDialog = document.querySelector<HTMLDialogElement>('#project-export-dialog')!;
  const download = document.querySelector<HTMLAnchorElement>('#project-export-download')!;

  const provenance = document.querySelector<HTMLElement>('#project-import-origin')!;

  let projects: Project[] = [];
  let selected: Project | undefined;
  let loaded = false;
  let busy = false;

  function setBusy(value: boolean): void {
    busy = value;
    fieldset.disabled = value;
    create.disabled = value || !loaded;
    active.disabled = value || !loaded;
    archived.disabled = value || !loaded;
  }

  function options(select: HTMLSelectElement, isArchived: boolean): void {
    const list = projects.filter((project) => project.archived === isArchived);
    const counts = new Map<string, number>();
    for (const project of list) counts.set(project.name, (counts.get(project.name) ?? 0) + 1);
    select.replaceChildren(
      new Option(list.length ? 'Select project' : isArchived ? 'No archived projects' : 'No active projects', ''),
      ...list.map((project) => new Option(
        counts.get(project.name)! > 1 ? `${project.name} · ${project.id}` : project.name,
        project.id,
      )),
    );
  }

  function show(project?: Project, creating = false, target?: DashboardTarget): void {
    selected = project;
    if (project) writePreference('project', project.id);
    active.value = project && !project.archived ? project.id : '';
    archived.value = project?.archived ? project.id : '';
    heading.textContent = creating ? 'New project' : 'Project details';
    form.hidden = !project && !creating;
    empty.hidden = !form.hidden;
    empty.textContent = loaded ? 'Select a project or create one.' : 'Projects are unavailable.';
    name.value = project?.name ?? '';
    description.value = project?.description ?? '';
    const locked = Boolean(project?.archived || project?.readonly);
    name.readOnly = description.readOnly = locked;
    save.hidden = locked;
    save.textContent = creating ? 'Create project' : 'Save changes';
    archiveProject.hidden = !project || locked;
    restore.hidden = !project?.archived || project.readonly;
    exportProject.hidden = !project;
    download.hidden = true;
    mode.textContent = [project?.archived && 'Archived', project?.readonly && 'Read-only'].filter(Boolean).join(' · ');
    mode.hidden = !mode.textContent;
    provenance.hidden = true;
    if (project) void request<{manifest:{source:{instance_name?:string;project_id:string};export_id:string}; imported_at:string}|null>(
      '/' + project.id + '/import-origin').then(origin => {
        if (!origin || selected?.id !== project.id) return;
        provenance.hidden = false;
        provenance.textContent = 'Imported from ' + (origin.manifest.source.instance_name ?? 'source instance') +
          ' · ' + origin.manifest.source.project_id + ' · Export ' + origin.manifest.export_id;
      }).catch(() => {});
    selectProject(project, target);
  }

  function refresh(selectedId?: string): void {
    projects.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    options(active, false);
    options(archived, true);
    show(projects.find((project) => project.id === selectedId) ?? projects.find((project) => !project.archived));
  }

  async function request<T>(path: string, init?: RequestInit): Promise<T> {
    const response = await fetch('/api/projects' + path, init);
    if (response.status === 401) throw new Error('Your session expired. Reload the page to sign in.');
    if (response.status === 413) throw new Error('Project request is too large.');
    if (response.headers.get('Content-Type')?.startsWith('application/json')) {
      const body = await response.json();
      if (response.ok) return body;
      if (typeof body.error === 'string') throw new Error(body.error);
    }
    throw new Error('Projects are unavailable. Try again.');
  }

  async function load(): Promise<void> {
    retry.hidden = true;
    message.textContent = '';
    setBusy(true);
    try {
      projects = await request<Project[]>('?includeArchived=true');
      loaded = true;
      refresh(readPreference('project') ?? undefined);
      if (archived.value) archive.open = true;
    } catch (error) {
      show();
      message.textContent = (error as Error).message;
      retry.hidden = false;
    } finally {
      setBusy(false);
    }
  }

  async function mutate(action: 'save' | 'archive' | 'restore'): Promise<void> {
    if (busy) return;
    const project = selected;
    if (project?.readonly || (action === 'restore' ? !project?.archived : project?.archived)) return;
    if (action !== 'save' && !project) return;

    const id = project ? '/' + project.id : '';
    const path = action === 'save' ? id : `${id}/${action}`;
    const init: RequestInit = { method: action === 'save' && project ? 'PUT' : 'POST' };
    if (action === 'save') {
      init.headers = { 'Content-Type': 'application/json' };
      init.body = JSON.stringify({ name: name.value, description: description.value });
    }
    const focused = document.activeElement;
    setBusy(true);
    message.textContent = '';
    try {
      const updated = await request<Project>(path, init);
      projects = projects.filter((item) => item.id !== updated.id).concat(updated);
      refresh(action === 'archive' ? undefined : updated.id);
      if (action === 'restore') archive.open = false;
      message.textContent = action === 'archive' ? 'Project archived.'
        : action === 'restore' ? 'Project restored.'
        : project ? 'Changes saved.' : 'Project created.';
    } catch (error) {
      message.textContent = (error as Error).message;
    } finally {
      setBusy(false);
      // A disabled field can lose focus. Leave focus alone if the operator moved elsewhere.
      if (document.activeElement === document.body && focused instanceof HTMLElement) {
        (focused.closest('[hidden]') ? active : focused).focus();
      }
    }
  }

  for (const select of [active, archived]) {
    select.addEventListener('change', () => {
      show(projects.find((project) => project.id === select.value));
      message.textContent = '';
      openProjects(selected);
    });
  }
  create.addEventListener('click', () => {
    show(undefined, true);
    message.textContent = '';
    openProjects();
    name.focus();
  });
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void mutate('save');
  });
  archiveProject.addEventListener('click', () => void mutate('archive'));
  restore.addEventListener('click', () => void mutate('restore'));
  exportProject.addEventListener('click', () => {
    if (!selected || busy) return;
    exportDialog.returnValue = '';
    exportDialog.showModal();
  });
  exportDialog.addEventListener('close', async () => {
    if (busy || !selected || exportDialog.returnValue !== 'export') return;
    const path = '/' + selected.id + '/export';
    download.hidden = true;
    setBusy(true);
    message.textContent = 'Preparing project export…';
    try {
      type Status = { id: string; state: 'collecting' | 'ready' | 'failed'; detail: string };
      let state = await request<Status>(path, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ acknowledge_sensitive_content: true }) });
      while (state.state === 'collecting') {
        message.textContent = state.detail;
        await new Promise(resolve => setTimeout(resolve, 1000));
        state = await request<Status>(path + '/' + state.id);
      }
      message.textContent = state.detail;
      if (state.state === 'ready') {
        download.href = '/api/projects' + path + '/' + state.id + '/download';
        download.hidden = false;
        download.focus();
      }
    } catch (error) {
      message.textContent = (error as Error).message;
    } finally {
      setBusy(false);
    }
  });
  mountProjectImport(async id => {
    projects = await request<Project[]>('?includeArchived=true');
    refresh(id);
    openProjects(selected);
  });
  retry.addEventListener('click', () => void load());
  document.querySelector<HTMLElement>('.project-controls')!.hidden = false;
  void load();
  return async (id: string, signal: AbortSignal, target?: DashboardTarget) => {
    if (busy) throw new Error('Project selection is busy. Try again.');
    setBusy(true);
    try {
      const directory = await request<Project[]>('?includeArchived=true', { signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]) });
      signal.throwIfAborted();
      projects = directory;
      loaded = true;
      options(active, false);
      options(archived, true);
      const project = projects.find(item => item.id === id);
      if (!project) throw new Error('Project is no longer available.');
      if (project.archived) archive.open = true;
      show(project, false, target);
    } finally { setBusy(false); }
  };
}
