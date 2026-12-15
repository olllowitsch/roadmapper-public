import { DataGrid, LocalGridDataProvider, parseGridFilter, type DataGridColumn, type GridColumnState, type GridFilter } from '@brosoft/ui/grid';

export type Job = {
  id: string;
  title: string;
  status: string;
  job_type: string;
  executor: string;
  workspace_id: string;
  parent_job_id?: string | null;
  git_operation_id?: string | null;
  assigned_agent_id?: string;
  codex_profile?: string | null;
  session_id?: string | null;
  resume_session_id?: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  exit_code: number | null;
  failure: string | null;
  cancel_requested_at: string | null;
};

export const missing = '–';
export const label = (status: string) => status.charAt(0).toUpperCase() + status.slice(1);
export const isActive = (job: Job) => job.status === 'queued' || job.status === 'running';
export function jobStatusLabel(job: Job, hasIsolatedTest = false): string {
  if (isActive(job) && job.cancel_requested_at) return 'Cancellation requested';
  if (hasIsolatedTest && job.status === 'completed') return 'Completed · Codex succeeded';
  return label(job.status);
}
const pad = (value: number) => String(value).padStart(2, '0');

export function localTime(value: string | null): string {
  if (!value) return missing;
  const date = new Date(value);
  return `${String(date.getFullYear()).padStart(4, '0')}.${pad(date.getMonth() + 1)}.${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function duration(start: string | null, end: string | null, running: boolean): string {
  if (!start || (!running && !end)) return missing;
  const seconds = Math.max(0, Math.floor(((end ? Date.parse(end) : Date.now()) - Date.parse(start)) / 1000));
  return `${pad(Math.floor(seconds / 60))}m ${pad(seconds % 60)}s`;
}

export function jobDuration(job: Pick<Job, 'started_at' | 'finished_at' | 'status'>): string {
  return duration(job.started_at, job.finished_at, job.status === 'running');
}

export function mountJobGrid(host: HTMLElement, titleFilterError: HTMLElement, select: (id: string) => void) {
  const idWidth = 300;
  const titleColumn = { key: 'title', caption: 'Title' };
  let lastValidTitle: GridFilter | null = null;
  let invalidTitle = false;
  const columns: DataGridColumn<Job>[] = [
    {
      key: 'status', caption: 'Status', width: 52, align: 'center',
      render({ row }) {
        const icon = document.createElement('span');
        icon.className = row.status === 'running' ? 'job-status dg-spinner' : 'job-status';
        icon.dataset.status = row.status;
        icon.setAttribute('role', 'img');
        icon.setAttribute('aria-label', jobStatusLabel(row));
        icon.title = jobStatusLabel(row);
        return icon;
      },
    },
    { ...titleColumn, width: 235, tooltip: true,
      render: ({ row }) => row.parent_job_id ? '↳ ' + row.title : row.title,
      filter: {
        parser(input, { locale, timeZone }) {
          const parsed = parseGridFilter(titleColumn, input, locale, timeZone);
          invalidTitle = !parsed.ok;
          if (parsed.ok) lastValidTitle = parsed.filter;
          // Keep the draft in the input and keep loading rows with the last valid title filter.
          return { ok: true, filter: lastValidTitle };
        },
      },
    },
    { key: 'job_type', caption: 'Type', width: 78 },
    { key: 'executor', caption: 'Executor', width: 78 },
    { key: 'created_at', caption: 'Created', width: 155, render: ({ row }) => localTime(row.created_at) },
    {
      key: 'duration', caption: 'Duration', width: 87, align: 'right',
      render({ row }) {
        const value = document.createElement('span');
        if (row.status === 'running' && row.started_at) value.dataset.runningSince = row.started_at;
        value.textContent = jobDuration(row);
        return value;
      },
    },
    { key: 'id', caption: 'Job ID', width: idWidth, filterable: false, sortable: false, resizable: false },
  ];
  const provider = new LocalGridDataProvider<Job>([], columns);
  let visible: readonly Job[] = [];
  let requested: { id: string; fromTree: boolean } | undefined;
  let selected = '';

  function setSelection(id: string) {
    if (selected === id) return;
    selected = id;
    select(id);
  }

  function showTitleFilterError() {
    const input = host.querySelector<HTMLInputElement>('[data-dg-filter="title"]');
    if (!input) return;
    if (invalidTitle) {
      input.setAttribute('aria-invalid', 'true');
      input.setAttribute('aria-describedby', titleFilterError.id);
    } else {
      input.removeAttribute('aria-invalid');
      input.removeAttribute('aria-describedby');
    }
    const message = invalidTitle
      ? 'Invalid title filter. The last valid filter still applies. Try a value such as =Build, or clear the field.'
      : '';
    if (message !== titleFilterError.textContent) titleFilterError.textContent = message;
  }

  function preserveColumnWidths(state: readonly GridColumnState[]) {
    const previousWidth = state.reduce((width, column) => column.key === 'id' ? width : width + column.width, 0);
    // Keep the original columns' share of the viewport when the fixed table stretches.
    host.style.setProperty('--job-grid-min-width', 100 * (previousWidth + idWidth) / previousWidth + '%');
  }

  const grid = new DataGrid<Job>({
    target: host, rowKey: 'id', layout: 'fill', paging: false, status: false, columns,
    selection: { mode: 'single', showCheckboxes: false, preserveOnQueryChange: true },
    messages: { empty: 'No jobs' },
    data: {
      mode: 'client',
      async load(query, signal) {
        const result = await provider.load(query, signal);
        // The Jobs view shows the whole revision without paging.
        return { ...result, rows: result.matchingRows ?? result.rows };
      },
    },
    onSelectionChange: ({ keys }) => {
      requested = undefined;
      setSelection(String(keys.values().next().value ?? ''));
    },
    onRowActivate: (_job, id) => grid.selectRow(id),
    onColumnStateChange: preserveColumnWidths,
    onLoad(result) { visible = result.rows; },
    onRender() {
      showTitleFilterError();
      if (!requested) return;
      const { id, fromTree } = requested;
      if (visible.some(job => job.id === id)) {
        requested = undefined;
        grid.selectRow(id);
      } else if (fromTree && selected !== id) {
        // A tree selection can open details while the grid's filters hide its row.
        grid.clearSelection();
        requested = { id, fromTree };
        setSelection(id);
      } else if (!fromTree) {
        requested = undefined;
      }
    },
  });
  grid.mount();
  preserveColumnWidths(grid.getState().columns);

  return {
    show(rows: readonly Job[], id = '', fromTree = false) {
      if (id) requested = { id, fromTree };
      provider.setRows(rows);
      void grid.reload();
    },
    reset() {
      requested = undefined;
      visible = [];
      grid.clearSelection();
      // The tree can own the selection even when the grid has no selected key.
      setSelection('');
      provider.setRows([]);
      grid.applyResult({ rows: [], totalRows: 0 });
    },
    tick() {
      for (const cell of host.querySelectorAll<HTMLElement>('[data-running-since]')) {
        const value = duration(cell.dataset.runningSince!, null, true);
        if (cell.textContent !== value) cell.textContent = value;
      }
    },
  };
}
