import { mountProjectImport } from './project-import-ui.mjs';
import type { DashboardTarget } from './dashboard.js';
import type { Project } from './projects.js';
import { readPreference, writePreference } from './ui-storage.mjs';

export function mountProjects(
  selectProject: (project?: Project, target?: DashboardTarget) => void,
) {
  const active = document.querySelector<HTMLSelectElement>('#active-project')!;
  const archived = document.querySelector<HTMLSelectElement>('#archived-project')!;
  const create = document.querySelector<HTMLButtonElement>('#new-project')!;
  const form = document.querySelector<HTMLFormElement>('#project-form')!;
  const fieldset = form.querySelector('fieldset')!;
  const name = document.querySelector<HTMLTextAreaElement>('#project-name')!;
  const description = document.querySelector<HTMLTextAreaElement>('#project-description')!;
  const empty = document.querySelector<HTMLElement>('#project-empty')!;
  const mode = document.querySelector<HTMLElement>('#project-mode')!;
  const message = document.querySelector<HTMLElement>('#project-message')!;
  const retry = document.querySelector<HTMLButtonElement>('#project-retry')!;
  const save = document.querySelector<HTMLButtonElement>('#project-save')!;
  const roles = document.querySelector<HTMLElement>('#project-roles')!;
  const links = document.querySelector<HTMLFormElement>('#environment-form')!;
  const summary = document.querySelector<HTMLElement>('#environment-roles')!;
  const environment = document.querySelector<HTMLSelectElement>('#environment-project')!;
  const saveLink = document.querySelector<HTMLButtonElement>('#environment-save')!;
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
    retry.disabled = value;
    fieldset.disabled = value;
    create.disabled = value || !loaded;
    active.disabled = value || !loaded;
    archived.disabled = value || !loaded;
    links.inert = roles.inert = value;
  }

  function showLinks(project?: Project): void {
    delete links.dataset.dirty;
    saveLink.disabled = true;
    roles.replaceChildren();
    environment.replaceChildren();
    summary.textContent = '';
    roles.hidden = links.hidden = !retry.hidden || !project || project.test_environment_project_id === undefined;
    if (!project || links.hidden) return;

    const directory = new Map(projects.map(p => [p.id, p]));
    const labels = new Map(Array.from(active.options, option => [option.value, option.text]));
    const partner = (role: string, id?: string | null) => {
      if (!id || !labels.has(id)) return;
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = role + ' · ' + labels.get(id);
      button.addEventListener('click', () => {
        active.value = id;
        active.dispatchEvent(new Event('change'));
      });
      roles.append(button);
    };
    partner('Product using TestEnvironment', project.test_environment_project_id);
    partner('TestEnvironment for', project.product_project_id);
    if (!roles.childElementCount) roles.textContent = 'No visible TestEnvironment link';
    summary.textContent = Array.from(roles.children, item => item.textContent).join(' / ') || roles.textContent;

    // An outgoing link to any visible predecessor would close a cycle.
    const excluded = new Set<string>();
    for (let p: Project | undefined = project; p && !excluded.has(p.id); p = directory.get(p.product_project_id ?? '')) {
      excluded.add(p.id);
    }
    const current = project.test_environment_project_id;
    environment.add(new Option('None', ''));
    for (const p of projects) {
      if (p.archived || excluded.has(p.id) || (p.readonly && p.id !== current) ||
          (p.product_project_id && p.product_project_id !== project.id)) continue;
      environment.add(new Option(labels.get(p.id), p.id));
    }
    environment.value = current ?? '';
    environment.disabled = project.readonly || project.archived || !!directory.get(current ?? '')?.readonly;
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
    const version = document.getElementById('product-version-form')!;
    if (version.dataset.dirty) {
      version.dispatchEvent(new Event('discard'));
      delete version.dataset.dirty;
    }
    delete form.dataset.dirty;
    selected = project;
    if (project) writePreference('project', project.id);
    active.value = project && !project.archived ? project.id : '';
    if (active.options[0]) active.options[0].text = project?.archived ? 'Archived · ' + project.name
      : active.options.length > 1 ? 'Select project' : 'No active projects';
    archived.value = project?.archived ? project.id : '';
    showLinks(project);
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

  function refresh(selectedId?: string, fallback = true): void {
    projects.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    options(active, false);
    options(archived, true);
    show(projects.find((project) => project.id === selectedId) ??
      (fallback ? projects.find((project) => !project.archived) : undefined));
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

  async function reloadDirectory(id?: string): Promise<void> {
    const draft = selected && form.dataset.dirty && { id: selected.id, name: name.value, description: description.value };
    projects = await request<Project[]>('?includeArchived=true');
    loaded = true;
    retry.hidden = true;
    refresh(id ?? (draft ? draft.id : readPreference('project') ?? undefined), !id);
    if (draft && selected?.id === draft.id && !name.readOnly) {
      name.value = draft.name;
      description.value = draft.description;
      form.dataset.dirty = 'true';
    }
  }

  async function load(): Promise<void> {
    message.textContent = '';
    setBusy(true);
    try {
      await reloadDirectory();
    } catch (error) {
      if (!form.dataset.dirty) show();
      message.textContent = (error as Error).message;
      retry.hidden = false;
    } finally {
      setBusy(false);
    }
  }

  links.addEventListener('discard', () => showLinks(selected));
  environment.addEventListener('change', () => {
    saveLink.disabled = environment.value === (selected?.test_environment_project_id ?? '');
    if (saveLink.disabled) delete links.dataset.dirty;
    else links.dataset.dirty = 'true';
    message.textContent = '';
  });
  links.addEventListener('submit', async event => {
    event.preventDefault();
    if (busy || !selected || environment.disabled || saveLink.disabled) return;
    if (document.getElementById('product-version-form')!.dataset.dirty) {
      message.textContent = 'Create or cancel the pending product version first.';
      return;
    }
    const id = selected.id;
    const target = environment.value || null;
    links.dataset.saving = 'true';
    setBusy(true);
    message.textContent = '';
    let failure = '';
    try {
      await request('/' + id + '/test-environment', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ test_environment_project_id: target }),
      });
    } catch (error) {
      failure = (error as Error).message;
    }
    try {
      // Reload both ends even on rejection. Another operator may have changed the graph.
      await reloadDirectory(id);
      message.textContent = failure || (selected?.id !== id || selected.test_environment_project_id !== target
        ? 'The assignment changed. Check the current project list.'
        : 'TestEnvironment saved.' + (form.dataset.dirty ? ' Project details are still unsaved.' : ''));
    } catch (error) {
      // Keep unrelated drafts, but hide unconfirmed links until the list is reloaded.
      showLinks();
      retry.hidden = false;
      message.textContent = (failure || 'Could not verify the saved assignment.') + ' ' + (error as Error).message;
    } finally {
      delete links.dataset.saving;
      setBusy(false);
    }
  });

  async function mutate(action: 'save' | 'archive' | 'restore'): Promise<void> {
    if (busy) return;
    if (links.dataset.dirty) {
      if (action === 'save' && !form.dataset.dirty) {
        links.requestSubmit();
        return;
      }
      message.textContent = 'Save the TestEnvironment selection or restore its previous value first.';
      return;
    }
    if (document.getElementById('product-version-form')!.dataset.dirty) {
      message.textContent = 'Create or cancel the pending product version first.';
      return;
    }
    const project = selected;
    if (project?.readonly || (action === 'restore' ? !project?.archived : project?.archived)) return;
    if (action !== 'save' && !project) return;

    if (action === 'archive' && !window.confirm('Archive “' + project!.name + '”? The project leaves the active list and becomes read-only until restored.' +
        (form.dataset.dirty ? ' Unsaved project edits will be discarded.' : ''))) return;
    const id = project ? '/' + project.id : '';
    const path = action === 'save' ? id : `${id}/${action}`;
    const init: RequestInit = { method: action === 'save' && project ? 'PUT' : 'POST' };
    if (action === 'save') {
      init.headers = { 'Content-Type': 'application/json' };
      init.body = JSON.stringify({ name: name.value, description: description.value });
    }
    form.dataset.saving = 'true';
    const focused = document.activeElement;
    setBusy(true);
    message.textContent = '';
    try {
      const updated = await request<Project>(path, init);
      projects = projects.filter((item) => item.id !== updated.id).concat(updated);
      refresh(action === 'archive' ? undefined : updated.id);
      message.textContent = action === 'archive' ? 'Project archived.'
        : action === 'restore' ? 'Project restored.'
        : project ? 'Changes saved.' : 'Project created.';
    } catch (error) {
      message.textContent = (error as Error).message;
    } finally {
      setBusy(false);
      delete form.dataset.saving;
      // A disabled field can lose focus. Leave focus alone if the operator moved elsewhere.
      if (document.activeElement === document.body && focused instanceof HTMLElement) {
        (focused.closest('[hidden]') ? active : focused).focus();
      }
    }
  }

  let beforeCreate: Project | undefined;
  form.addEventListener('discard', () => {
    if (!selected) show(beforeCreate);
    else { name.value = selected.name; description.value = selected.description; }
    message.textContent = '';
  });
  for (const select of [active, archived]) {
    select.addEventListener('change', () => {
      if (form.closest('[role=tabpanel]')!.querySelector('[data-dirty]') && !window.confirm('Discard unsaved project changes?')) {
        select.value = selected && selected.archived === (select === archived) ? selected.id : '';
        return;
      }
      show(projects.find((project) => project.id === select.value));
      message.textContent = '';
    });
  }
  create.addEventListener('click', () => {
    if (form.closest('[role=tabpanel]')!.querySelector('[data-dirty]') && !window.confirm('Discard unsaved project changes?')) return;
    if (selected) beforeCreate = selected;
    show(undefined, true);
    form.dataset.dirty = 'true';
    message.textContent = '';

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
    document.querySelector('#project-export-heading')!.textContent = 'Export project · ' + selected.name;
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
      show(project, false, target);
    } finally { setBusy(false); }
  };
}
