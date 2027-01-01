import { feedback, pendingFeedback } from './feedback.mjs';
import type { ContextDocument, ContextSummary } from './project-contexts.js';
import type { Project } from './projects.js';

export function mountContexts(): (project?: Project) => void {
  const panel = document.querySelector<HTMLElement>('#context-panel')!;
  const empty = panel.querySelector<HTMLElement>('#context-empty')!;
  const documents = panel.querySelector<HTMLElement>('#context-documents')!;
  const mode = panel.querySelector<HTMLElement>('#context-mode')!;
  const list = panel.querySelector<HTMLSelectElement>('#context-document')!;
  const create = panel.querySelector<HTMLButtonElement>('#context-new')!;
  const form = panel.querySelector<HTMLFormElement>('#context-form')!;
  const name = panel.querySelector<HTMLInputElement>('#context-name')!;
  const content = panel.querySelector<HTMLTextAreaElement>('#context-content')!;
  const save = panel.querySelector<HTMLButtonElement>('#context-save')!;
  const conflict = panel.querySelector<HTMLElement>('#context-conflict')!;
  const message = panel.querySelector<HTMLElement>('#context-message')!;
  const retry = panel.querySelector<HTMLButtonElement>('#context-retry')!;
  const fieldset = form.querySelector('fieldset')!;

  let current: Project | undefined;
  let opened: Pick<ContextDocument, 'id' | 'name' | 'content'> | undefined;
  let openingDocumentId = '';
  let summaries: ContextSummary[] = [];
  let refreshing = false;
  let composing = false;
  // Selection and writes invalidate in-flight reads for the previous editor state.
  let generation = 0;

  function showConflict(changed: boolean): void {
    if (conflict.hidden === !changed) return;
    conflict.hidden = !changed;
    feedback(conflict, changed
      ? 'This document changed on the server. Your draft is still open. Saving will replace the server version.'
      : '', changed);
  }

  function showEditor(document?: typeof opened, creating = false): void {
    delete form.dataset.dirty;
    list.value = document?.id ?? '';
    name.value = document?.name ?? '';
    content.value = document?.content ?? '';
    opened = document && { id: document.id, name: name.value, content: content.value };
    form.hidden = !document && !creating;
    composing = false;
    showConflict(false);
  }

  function showList(): void {
    summaries.sort((a, b) => a.name.localeCompare(b.name));
    list.replaceChildren(
      new Option(summaries.length ? 'Select document' : 'No context documents', ''),
      ...summaries.map(document => new Option(document.name, document.id)),
    );
  }

  async function request<T>(project: Project, id?: string, init?: RequestInit): Promise<T> {
    const path = '/api/projects/' + project.id + '/contexts' + (id ? '/' + id : '');
    const response = await fetch(path, init);
    if (response.status === 401) throw new Error('Your session expired. Reload the page to sign in.');
    if (response.status === 413) throw new Error('Context request is too large.');
    if (response.headers.get('Content-Type')?.startsWith('application/json')) {
      const body = await response.json();
      if (response.ok) return body;
      if (typeof body.error === 'string') throw new Error(body.error);
    }
    throw new Error('Project context is unavailable. Try again.');
  }

  function refreshField(field: HTMLInputElement | HTMLTextAreaElement, value: string): void {
    if (field.value === value) return;
    const { selectionStart, selectionEnd, selectionDirection, scrollTop, scrollLeft } = field;
    field.value = value;
    field.setSelectionRange(selectionStart, selectionEnd, selectionDirection ?? undefined);
    field.scrollTop = scrollTop;
    field.scrollLeft = scrollLeft;
  }

  async function refreshOpenDocument(): Promise<void> {
    const project = current;
    const previous = opened;
    if (!project || !previous || panel.hidden || fieldset.disabled || refreshing) return;
    const requestGeneration = generation;
    refreshing = true;
    try {
      const { id, name: latestName, content: markdown, project_id, updated_at } = await request<ContextDocument>(
        project, previous.id, { signal: AbortSignal.timeout(4500) });
      if (requestGeneration !== generation || panel.hidden || composing) return;
      // Textareas normalize line endings, so compare the displayed text with the same normalization.
      const latestContent = markdown.replace(/\r\n?/g, '\n');
      const changed = latestName !== previous.name || latestContent !== previous.content;
      const dirty = name.value !== previous.name || content.value !== previous.content;
      showConflict(changed && dirty);
      if (!changed || dirty) return;

      refreshField(name, latestName);
      refreshField(content, latestContent);
      opened = { id, name: latestName, content: latestContent };
      if (latestName !== previous.name) {
        summaries = summaries.map(item => item.id === id ? { id, name: latestName, project_id, updated_at } : item);
        showList();
        list.value = id;
      }
    } catch {
      // Keep the open document and any draft while the connection recovers.
    } finally {
      refreshing = false;
    }
  }

  window.setInterval(() => void refreshOpenDocument(), 1500);
  form.addEventListener('compositionstart', () => { composing = true; });
  form.addEventListener('compositionend', () => { composing = false; });

  async function load(project: Project): Promise<void> {
    const requestGeneration = ++generation;
    retry.hidden = true;
    create.disabled = list.disabled = true;
    pendingFeedback(message, 'Loading documents…');
    try {
      const result = await request<ContextSummary[]>(project);
      if (requestGeneration !== generation) return;
      summaries = result;
      showList();
      list.disabled = create.disabled = false;
      feedback(message, '');
    } catch (error) {
      if (requestGeneration !== generation) return;
      feedback(message, (error as Error).message, true);
      retry.hidden = false;
    }
  }

  form.addEventListener('discard', () => {
    showEditor(opened);
    feedback(message, '');
  });
  const discard = () => !form.dataset.dirty || window.confirm('Discard unsaved document changes?');
  list.addEventListener('change', async () => {
    if (!discard()) { list.value = opened?.id ?? ''; return; }
    const id = list.value;
    const project = current;
    const requestGeneration = ++generation;
    showEditor();
    if (openingDocumentId !== id || !id) feedback(message, '');
    openingDocumentId = id;
    if (!project || !id) return;
    list.value = id;
    pendingFeedback(message, 'Opening document…');
    try {
      const result = await request<ContextDocument>(project, id);
      if (requestGeneration !== generation) return;
      openingDocumentId = '';
      showEditor(result);
      feedback(message, '');
    } catch (error) {
      if (requestGeneration !== generation) return;
      list.value = '';
      feedback(message, (error as Error).message, true);
    }
  });

  create.addEventListener('click', () => {
    if (!discard()) return;
    ++generation;
    feedback(message, '');
    openingDocumentId = '';
    showEditor(undefined, true);
    name.focus();
  });

  retry.addEventListener('click', () => {
    if (current) void load(current);
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const project = current;
    if (!project || project.archived || project.readonly || fieldset.disabled || form.hidden) return;
    const requestGeneration = ++generation;
    create.disabled = list.disabled = fieldset.disabled = true;
    form.dataset.saving = 'true';
    pendingFeedback(message, 'Saving document…');
    try {
      const updated = await request<ContextDocument>(project, opened?.id, {
        method: opened ? 'PUT' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: name.value, content: content.value }),
      });
      if (requestGeneration !== generation) return;
      const { id, project_id, name: savedName, updated_at } = updated;
      summaries = summaries.filter(item => item.id !== id).concat({ id, project_id, name: savedName, updated_at });
      showList();
      showEditor(updated);
      feedback(message, 'Document saved.');
    } catch (error) {
      if (requestGeneration !== generation) return;
      feedback(message, (error as Error).message, true);
    } finally {
      delete form.dataset.saving;
      if (requestGeneration === generation) create.disabled = list.disabled = fieldset.disabled = false;
    }
  });

  return (project) => {
    if (current?.id === project?.id && current?.archived === project?.archived && current?.readonly === project?.readonly) return;
    ++generation;
    current = project;
    openingDocumentId = '';
    summaries = [];
    showList();
    showEditor();
    fieldset.disabled = false;
    empty.hidden = Boolean(project);
    documents.hidden = !project;
    const locked = Boolean(project?.archived || project?.readonly);
    name.readOnly = content.readOnly = create.hidden = save.hidden = locked;
    mode.textContent = [project?.archived && 'Archived', project?.readonly && 'Read-only'].filter(Boolean).join(' · ');
    mode.hidden = !locked;
    feedback(message, '');
    if (project) void load(project);
  };
}
