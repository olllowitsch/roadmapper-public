import { DataGrid, LocalGridDataProvider, type DataGridColumn } from '@brosoft/ui/grid';
import type { BacklogEntry, BacklogList } from './backlog.js';
import type { Project } from './projects.js';
import { feedback } from './feedback.mjs';

export function mountBacklog() {
  const panel = document.querySelector<HTMLElement>('#backlog-panel')!;
  const mode = panel.querySelector<HTMLElement>('#backlog-mode')!;
  const content = panel.querySelector<HTMLElement>('#backlog-content')!;
  const message = panel.querySelector<HTMLElement>('#backlog-message')!;
  const create = panel.querySelector<HTMLButtonElement>('#backlog-new')!;
  const reload = panel.querySelector<HTMLButtonElement>('#backlog-reload')!;
  const form = panel.querySelector<HTMLFormElement>('#backlog-form')!;
  const fields = form.querySelector('fieldset')!;
  const id = form.querySelector<HTMLInputElement>('[name=id]')!;
  const assignment = form.querySelector<HTMLSelectElement>('[name=assignment]')!;
  const history = form.querySelector<HTMLSelectElement>('#backlog-history')!;
  const save = form.querySelector<HTMLButtonElement>('button[type=submit]')!;
  const host = panel.querySelector<HTMLElement>('#backlog-grid')!;
  type Row = BacklogList['entries'][number];
  const columns: DataGridColumn<Row>[] = [
    { key: 'id', caption: 'Backlog ID', width: 110 }, { key: 'title', caption: 'Title', width: 235 },
    { key: 'category', caption: 'Category', width: 125 }, { key: 'priority', caption: 'Priority', width: 94 },
    { key: 'status', caption: 'Status', width: 100 }, { key: 'assignment', caption: 'Assignment', width: 185 },
  ];
  const provider = new LocalGridDataProvider<Row>([], columns);
  let visible: readonly Row[] = [];
  const grid = new DataGrid<Row>({
    target: host, rowKey: 'id', layout: 'fill', columnWidthStorageKey: 'roadmapper:backlog', columns, data: provider, paging: { pageSize: 25 },
    onLoad: result => { visible = result.rows; },
    messages: { empty: 'No matching backlog entries' },
    selection: { mode: 'single', showCheckboxes: false, preserveOnQueryChange: true },
    onSelectionChange: ({ keys }) => {
      const key = keys.values().next().value;
      if (key && current && key !== revisions[0]?.id) {
        if (mayReplaceEntry()) void openEntry(current, String(key));
        else if (revisions.length) grid.selectRow(revisions[0].id);
        else grid.clearSelection();
      }
    },
  });
  let current: Project | undefined;
  let generation = 0;
  let list: BacklogList | undefined;
  let revisions: BacklogEntry[] = [];
  let loading = false;
  const writable = () => current && !current.archived && !current.readonly;
  grid.mount();

  async function request<T>(project: Project, suffix = '', init?: RequestInit): Promise<T> {
    const response = await fetch('/api/projects/' + project.id + '/backlog' + suffix, init);
    if (response.status === 401) throw new Error('Session expired. Reload to sign in.');
    if (!response.ok) throw new Error((await response.json()).error || 'Backlog request failed.');
    return response.json();
  }

  const transfer = panel.querySelector<HTMLElement>('#backlog-transfer')!;
  const transferForm = transfer.querySelector('form')!;
  const entries = transferForm.querySelector<HTMLSelectElement>('[name=entries]')!;
  const milestone = transferForm.querySelector<HTMLSelectElement>('[name=milestone]')!;
  function mayReplaceEntry() {
    return !form.dataset.dirty || window.confirm('Discard unsaved backlog entry changes?');
  }
  transferForm.oninput = () => { transferForm.dataset.dirty = 'true'; };
  transferForm.addEventListener('discard', () => transferForm.reset());
  function renderTransfer() {
    transfer.hidden = !writable() || !list?.entries.length || !list.targets.some(t => t.kind === 'milestone');
    entries.replaceChildren(...(list?.entries ?? []).map(row => new Option(
      row.id + ' · ' + row.title + (row.transfer_source_revision ? ' (transferred from revision ' + row.transfer_source_revision + ')' : ''), row.id)));
    milestone.replaceChildren(new Option('Choose milestone', ''), ...(list?.targets ?? [])
      .filter(t => t.kind === 'milestone').map(t => new Option(t.label, t.id)));
  }
  transferForm.onsubmit = async event => {
    event.preventDefault();
    if (!current || !list || !writable() || content.inert || transfer.inert) return;
    if (form.dataset.dirty) {
      feedback(message, 'Save or cancel entry changes before transferring entries.', true);
      return;
    }
    transferForm.dataset.saving = 'true';
    const project = current;
    const token = ++generation;
    const data = new FormData(transferForm);
    const selected = new Set(data.getAll('entries'));
    content.inert = true;
    try {
      await request(project, '/transfer', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ milestone_id: milestone.value, number: Number(data.get('number')), title: data.get('title'),
          entries: list.entries.filter(row => selected.has(row.id)).map(row => ({
            id: row.id, revision: row.transfer_source_revision ?? row.revision,
          })) }) });
      if (token !== generation) return;
      transferForm.reset();
      delete transferForm.dataset.dirty;
      await load();
      if (current === project && !message.textContent) feedback(message, 'Entries transferred to Concept checkpoint.');
    } catch (error) {
      if (token === generation) feedback(message, (error as Error).message, true);
    } finally {
      delete transferForm.dataset.saving;
      if (current === project) content.inert = false;
    }
  };

  const editable = ['category','title','description','origin','priority','status'] as const;
  function show(entry?: BacklogEntry) {
    delete form.dataset.dirty;
    form.reset();
    id.value = entry?.id ?? '';
    id.readOnly = !!entry;
    for (const key of editable) {
      if (entry) (form.elements.namedItem(key) as HTMLInputElement).value = entry[key];
    }
    const selected = entry?.checkpoint_id ?? entry?.milestone_id ?? '';
    assignment.replaceChildren(new Option('Unassigned', ''), ...(list?.targets ?? []).map(t => new Option(t.label, t.id)));
    if (entry && selected && entry !== revisions[0]) {
      assignment.replaceChildren(new Option(entry.assignment, selected));
    }
    assignment.value = selected;
    history.value = String(entry?.revision ?? '');
    history.parentElement!.hidden = !entry;
    fields.disabled = save.hidden = !writable() || (!!entry && entry !== revisions[0]);
    form.hidden = false;
  }

  function showHistory() {
    history.replaceChildren(...revisions.map(item => new Option(
      'Revision ' + item.revision + (item.transferred ? ' · Concept transfer' : '') + ' · ' + new Date(item.recorded_at).toLocaleString(), String(item.revision))));
    show(revisions[0]);
  }

  async function openEntry(project: Project, key: string) {
    const token = ++generation;
    feedback(message, '');
    delete form.dataset.dirty;
    form.hidden = true;
    revisions = [];
    try {
      const result = await request<BacklogEntry[]>(project, '/' + key);
      if (generation !== token) return;
      revisions = result;
      showHistory();
    } catch (error) {
      if (generation === token) feedback(message, (error as Error).message, true);
    }
  }

  async function load() {
    if (!current || loading) return;
    const token = ++generation;
    loading = true;
    revisions = [];
    delete form.dataset.dirty;
    form.hidden = true;
    transfer.inert = create.disabled = reload.disabled = host.inert = true;
    grid.clearSelection();
    feedback(message, 'Loading backlog…');
    try {
      const result = await request<BacklogList>(current);
      if (generation !== token) return;
      list = result;
      renderTransfer();
      provider.setRows(result.entries);
      await grid.reload();
      if (generation === token) feedback(message, '');
    } catch (error) {
      if (generation === token) feedback(message, (error as Error).message, true);
    } finally {
      if (generation === token) {
        transfer.inert = loading = reload.disabled = host.inert = false;
        create.disabled = !list;
      }
    }
  }

  form.addEventListener('discard', () => {
    if (revisions.length) showHistory();
    else { form.reset(); form.hidden = true; }
    feedback(message, '');
  });
  reload.onclick = () => {
    if ((form.dataset.dirty || transferForm.dataset.dirty) && !window.confirm('Discard unsaved backlog changes and reload?')) return;
    delete transferForm.dataset.dirty;
    transferForm.reset();
    void load();
  };
  create.onclick = () => {
    if (!mayReplaceEntry()) return;
    ++generation;
    grid.clearSelection();
    revisions = [];
    feedback(message, '');
    show();
    form.querySelector<HTMLElement>('[name=title]')!.focus();
  };
  history.onchange = () => {
    if (!mayReplaceEntry()) { history.value = String(revisions[0].revision); return; }
    show(revisions.find(item => item.revision === Number(history.value)));
  };
  form.onsubmit = async event => {
    event.preventDefault();
    if (!current || !list || fields.disabled || content.inert || !writable()) return;
    const token = ++generation;
    const entry = revisions[0];
    const data = Object.fromEntries(new FormData(form));
    const target = list.targets.find(t => t.id === data.assignment);
    delete data.assignment;
    if (entry || !data.id) delete data.id;
    form.dataset.saving = 'true';
    feedback(message, 'Saving entry…');
    transfer.inert = fields.disabled = create.disabled = reload.disabled = history.disabled = host.inert = true;
    try {
      const result = await request<BacklogEntry>(current, entry ? '/' + entry.id : '', {
        method: entry ? 'PUT' : 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...data, revision: entry?.revision, checkpoint_id: target?.kind === 'checkpoint' ? target.id : null,
          milestone_id: target?.kind === 'milestone' ? target.id : null }),
      });
      if (generation !== token) return;
      revisions.unshift(result);
      const transferRevision = revisions.find(item => item.transferred);
      list.entries = list.entries.filter(row => row.id !== result.id).concat({
        ...result, transfer_source_revision: transferRevision ? transferRevision.revision - 1 : null,
      });
      const pending = new Set(Array.from(entries.selectedOptions, option => option.value));
      const targetId = milestone.value;
      renderTransfer();
      if (transferForm.dataset.dirty) {
        for (const option of entries.options) option.selected = pending.has(option.value);
        milestone.value = targetId;
      }
      provider.setRows(list.entries);
      await grid.reload();
      if (generation !== token) return;
      if (visible.some(row => row.id === result.id)) grid.selectRow(result.id);
      else grid.clearSelection();
      showHistory();
      feedback(message, 'Backlog entry saved.');
    } catch (error) {
      if (generation === token) feedback(message, (error as Error).message, true);
    } finally {
      delete form.dataset.saving;
      if (generation === token) transfer.inert = fields.disabled = create.disabled = history.disabled = reload.disabled = host.inert = false;
    }
  };
  window.addEventListener('backlog-changed', event => {
    if ((event as CustomEvent<string>).detail !== current?.id || !list) return;
    if (form.dataset.dirty || transferForm.dataset.dirty || form.dataset.saving || transferForm.dataset.saving) {
      feedback(message, 'A suggestion was added. Save or discard your draft, then reload the backlog.');
    } else void load();
  });
  new MutationObserver(() => { if (!panel.hidden && !list) void load(); }).observe(panel, { attributes: true, attributeFilter: ['hidden'] });
  return (project?: Project) => {
    if (current?.id === project?.id && current?.readonly === project?.readonly && current?.archived === project?.archived) return;
    current = project;
    ++generation;
    list = undefined;
    delete transferForm.dataset.dirty;
    delete form.dataset.dirty;
    transferForm.reset();
    transfer.inert = content.inert = false;
    renderTransfer();
    revisions = [];
    loading = history.disabled = reload.disabled = host.inert = false;
    provider.setRows([]);
    grid.clearSelection();
    grid.clearFilters();
    grid.applyResult({ rows: [], totalRows: 0 });
    form.hidden = true;
    create.hidden = !writable();
    content.hidden = !project;
    mode.textContent = !project ? 'Select a project to view its backlog.' : project.archived ? 'Archived' : project.readonly ? 'Read-only' : '';
    feedback(message, '');
    if (project && !panel.hidden) void load();
  };
}
