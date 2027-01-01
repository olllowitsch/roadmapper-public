import type { JobReviewEvidence } from './review.js';
import { gridPreferences } from './ui-storage.mjs';
import { DataGrid, type AggregateColumn } from './grid-aggregates.mjs';
import { LocalGridDataProvider, parseGridFilter, type DataGridColumn, type GridFilter } from '@brosoft/ui/grid';

type StartResolution = ReturnType<typeof import('./ai-profiles.js').parseStartResolution>;

export type Job = JobReviewEvidence & {
  id: string;
  title: string;
  waiting_for_input?: boolean;
  validation_summary?: { counts: Record<string, number>; historical?: boolean };
  status: string;
  job_type: string;
  tokens?: ReturnType<typeof import('./usage.js').jobTokens>;
  executor: string;
  provider?: string | null;
  resolved_provider?: string | null;
  execution_id?: string | null;
  model?: string | null;
  reasoning_effort?: string | null;
  resolved?: StartResolution | { status: string };
  observed?: import('./turn-evidence.js').TurnEvidence | { status: 'unknown' | 'not_applicable' };
  workspace_id: string;
  imported_history?: boolean;
  // Legacy history can contain package metadata. It grants no actions.
  package_execution?: object | null;
  package_decision?: { verdict: string; cause: string } | null;
  package_state?: string | null;
  parent_job_id?: string | null;
  git_operation_id?: string | null;
  milestone_run_id?: string;
  assigned_agent_id?: string;
  codex_profile?: string | null;
  session_id?: string | null;
  session_binding?: { mode: string; source_job?: string | null; reason?: string | null } | null;
  resume_session_id?: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  exit_code: number | null;
  failure: string | null;
  cancel_requested_at: string | null;
};

function reviewPassLabel(row: Job) {
  const count = row.review_pass;
  if (!count) return row.status === 'completed'
    ? 'No evaluable candidate-bound review result.' : 'No completed review.';
  const fraction = count.passed + '/' + count.total + ' criteria passed';
  return count.historical ? 'Historical: ' + fraction + '. Does not count toward current acceptance.' : fraction;
}

export const missing = '–';

export function startResolution(job: Job): StartResolution | undefined {
  return job.resolved && 'model' in job.resolved ? job.resolved : undefined;
}

export const resolutionFields = ['model', 'reasoning_effort'] as const;

const identityLabels = { model: 'Model', reasoning_effort: 'Reasoning' };

function compactModel(value?: string) {
  return value?.replace(/^(gpt-\d+(?:\.\d+)?)-(astra|sol|terra|luna|mini|nano|pro|codex(?:-mini|-max)?)$/, '$1 $2');
}

export function modelDisplay(job: Job) {
  if (job.executor === 'shell') return { text: 'N/A', title: 'Model and reasoning are not applicable to shell jobs.' };
  const resolved = startResolution(job);
  const fields = resolutionFields.map(key => {
    const field = resolved?.[key];
    const name = identityLabels[key];
    const full = field && 'value' in field ? field.value : job[key];
    const source = field && 'value' in field ? field.source : undefined;
    return {
      value: key === 'model' ? compactModel(full ?? undefined) : full,
      requested: Boolean(full && !source),
      title: source ? name + ' resolved at start · ' + full + ' · ' + source
        : full ? name + ' requested · ' + full + ' · start resolution unknown' : name + ' unknown',
    };
  });
  const [model, reasoning] = fields;
  let text = 'Unknown';
  if (model.requested && reasoning.requested) {
    text = 'Requested · ' + model.value + ' ' + reasoning.value;
  } else if (model.value || reasoning.value) {
    text = fields.map(field => (field.value || 'Unknown') + (field.requested ? ' (requested)' : '')).join(' ');
  }
  const title = fields.map(field => field.title);
  const observed = job.observed && 'samples' in job.observed ? job.observed : undefined;
  if (!observed?.samples.length) {
    title.push('CLI turn evidence unknown');
  } else {
    const sample = observed.samples.find(turn => turn.model && turn.reasoning_effort) ?? observed.samples[0];
    if (observed.changes.includes('model')) text = 'Multiple models';
    else if (observed.changes.includes('reasoning_effort')) text = 'Reasoning changed';
    else text = (observed.incomplete ? 'Partial' : 'Observed') + ' · ' +
      (compactModel(sample.model) ?? 'Unknown') + ' ' + (sample.reasoning_effort ?? 'Unknown');
    title.push(observed.incomplete ? 'Incomplete CLI turn evidence' : 'CLI turn evidence');
    for (const key of resolutionFields) {
      const values = observed.samples.flatMap(turn => turn[key] ? ['#' + turn.turn + ' ' + turn[key]] : []);
      title.push('Observed ' + identityLabels[key].toLowerCase() + ' · ' + (values.join(' · ') || 'Unknown'));
    }
    if (observed.differs_from_resolved.length) {
      title.push('Differs from start resolution · ' + observed.differs_from_resolved.map(key => identityLabels[key]).join(', '));
    }
  }
  return { text, title: title.join('\n') };
}

export const label = (status: string) => status.charAt(0).toUpperCase() + status.slice(1);
export const isActive = (job: Pick<Job, 'status'>) => job.status === 'queued' || job.status === 'running';
export function jobStatusLabel(job: Pick<Job, 'status' | 'cancel_requested_at'> & { executor?: string; waiting_for_input?: boolean }, hasIsolatedTest = false): string {
  if (isActive(job) && job.cancel_requested_at) return 'Cancellation requested';
  if (job.status === 'queued' && job.waiting_for_input) return 'Waiting for operator input';
  if (hasIsolatedTest && job.status === 'completed') return job.executor === 'codex' ? 'Completed · Codex succeeded' : 'Completed · Executor succeeded';
  return label(job.status);
}
type StatusJob = Pick<Job, 'job_type' | 'status' | 'cancel_requested_at' | 'package_state' | 'package_decision' | 'package_execution'> & JobReviewEvidence;

export function visualJobStatus(job: StatusJob) {
  if (job.job_type === 'VALIDATE') return { status: job.status, title: 'VALIDATE · ' + jobStatusLabel(job) };
  if (job.job_type === 'REVIEW') return visualReviewStatus(job);
  if (job.package_state === 'stale') return { status: 'unverified', title: 'Historical package evidence · Recheck required.' };
  if (job.package_execution && job.status === 'completed') {
    if (job.package_state === 'blocked' && job.package_decision?.verdict === 'FAIL')
      return { status: 'failed', title: 'CODE package test failed · Process completed.' };
    if (job.package_state === 'blocked' && job.package_decision?.verdict === 'BLOCKED')
      return { status: 'blocked', title: 'CODE package blocked · ' + job.package_decision.cause };
    if (job.package_state === 'blocked') return { status: 'blocked', title: 'CODE package verification blocked.' };
    if (job.package_state === 'paused') return { status: 'passed', title: 'Package verified · Workflow paused.' };
    if (job.package_state === 'advanced' || job.package_state === 'finished')
      return { status: 'passed', title: 'CODE package verified.' };
  }
  return { status: job.status, title: jobStatusLabel(job) };
}

function visualReviewStatus(job: StatusJob) {
  if (job.status !== 'completed') return { status: job.status, title: jobStatusLabel(job) };
  if (job.reviewed_code) return { status:job.status, title:'Advisory REVIEW of CODE '+job.reviewed_code };
  if (job.milestone_status) {
    const count = job.review_pass;
    const display = {
      verified: { status: 'passed', label: 'verified' },
      failed: { status: 'findings', label: 'failed' },
      critical: { status: 'findings', label: 'critical' },
      blocked: { status: 'blocked', label: 'blocked' },
      manual_required: { status: 'manual_required', label: 'requires manual verification' },
    };
    const milestone = job.milestone_status;
    const { status, label } = milestone === 'verified' && (!count || count.total < 1 || count.passed !== count.total)
      ? { status: 'unverified', label: 'outcome unverified' }
      : display[milestone as keyof typeof display] ?? { status: 'unverified', label: 'outcome unverified' };
    const historical = job.milestone_historical;
    return { status, title: [(historical ? 'Historical: ' : '') + 'Milestone REVIEW ' + label,
      count && count.passed + '/' + count.total + ' criteria passed', 'Process completed.',
      historical && 'Does not count toward current acceptance.'].filter(Boolean).join(' · ') };
  }
  const outcome = job.review_outcome;
  const count = job.review_pass;
  if (!outcome || !count || count.total < 1 ||
      ![count.total, count.passed, outcome.blocked, outcome.failed].every(n => Number.isSafeInteger(n) && n >= 0) ||
      count.passed + outcome.blocked + outcome.failed > count.total) {
    return { status: 'unverified', title: 'Review outcome unverified · Process completed.' };
  }
  const { blocked, failed, blockedReason } = outcome;
  const manual = count.total - count.passed - blocked - failed;
  const status = blocked ? 'blocked' : failed ? 'findings' : manual ? 'manual_required' : 'passed';
  const label = blocked ? 'Review blocked' : failed ? 'Review completed with findings' :
    manual ? 'Review requires manual verification' : 'Review passed';
  const title = [count.historical ? 'Historical: ' + label : label, count.passed + '/' + count.total + ' criteria passed',
    failed ? failed + ' FAIL' : '', blocked ? blocked + ' BLOCKED' : '', manual ? manual + ' MANUAL_REQUIRED' : '',
    'Process completed.', count.historical ? 'Does not count toward current acceptance.' : '',
    blocked ? blockedReason : ''].filter(Boolean).join(' · ');
  return { status, title };
}
export function paintJobStatus(icon: HTMLElement, status: string, latest: boolean) {
  if (icon.dataset.status !== status) {
    icon.className = status === 'running' ? 'job-status dg-spinner' : 'job-status';
    icon.dataset.status = status;
  }
  icon.toggleAttribute('data-latest', latest);
}

function latestCompletion(rows: readonly Job[]) {
  let latest: Job | undefined;
  for (const job of rows) {
    if (job.status === 'running') return '';
    if (job.finished_at && job.finished_at >= (latest?.finished_at ?? '')) latest = job;
  }
  return latest?.id ?? '';
}

// The list endpoint orders by creation time and ID. Reserve slots before
// taking the newest remaining rows, then preserve that chronological order.
export function jobSnapshot(rows: readonly Job[]) {
  const latest = latestCompletion(rows);
  const eligible = rows.filter(job => (job.git_operation_id || job.milestone_run_id) &&
    ['CODE','REVIEW','VALIDATE'].includes(job.job_type));
  const primary = eligible.findLast(job => job.job_type === 'CODE' && !job.parent_job_id);
  const keep = new Set(eligible.filter(job => job === primary || job.status === 'running' || job.id === latest));
  for (let i = eligible.length - 1; i >= 0 && keep.size < 5; i--) keep.add(eligible[i]);
  return { rows, latest, tree: eligible.filter(job => keep.has(job)) };
}

const pad = (value: number | bigint) => String(value).padStart(2, '0');

export function validationSummaryText({ counts, historical }: NonNullable<Job['validation_summary']>) {
  const { PASS = 0, FAIL = 0, BLOCKED = 0, OPEN = 0 } = counts;
  const total = PASS + FAIL + BLOCKED + OPEN;
  return (historical ? 'Historical · ' : '') +
    [PASS + '/' + total + ' PASS', FAIL + ' FAIL', BLOCKED + ' BLOCKED', OPEN + ' OPEN'].join(' · ');
}

export function localTime(value: string | null): string {
  if (!value) return missing;
  const date = new Date(value);
  return `${String(date.getFullYear()).padStart(4, '0')}.${pad(date.getMonth() + 1)}.${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export function durationMs(start: string | null, end: string | null, running: boolean, now: number) {
  if (!start || (!running && !end)) return null;
  const ms = (end ? Date.parse(end) : now) - Date.parse(start);
  return Number.isSafeInteger(ms) ? Math.max(ms, 0) : null;
}

export function formatDuration(ms: bigint) {
  const seconds = ms / 1000n;
  const hours = seconds / 3600n;
  return (hours ? hours + 'h ' : '') + pad(seconds / 60n % 60n) + 'm ' + pad(seconds % 60n) + 's';
}

function duration(start: string | null, end: string | null, running: boolean): string {
  const ms = durationMs(start, end, running, Date.now());
  return ms === null ? missing : formatDuration(BigInt(ms));
}

export function jobDuration(job: Pick<Job, 'started_at' | 'finished_at' | 'status'>): string {
  return duration(job.started_at, job.finished_at, job.status === 'running');
}

function tokenFormatter(locale?: string) {
  const millions = new Intl.NumberFormat(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  // Intl accepts exact decimal strings, including totals above 2^53.
  return (tokens: bigint) => tokens > 0n && tokens < 10000n ? '<' + millions.format(0.01)
    : millions.format(`${tokens}e-6` as `${number}`);
}

export function tokenDisplay(locale?: string) {
  const exact = new Intl.NumberFormat(locale);
  const format = tokenFormatter(locale);
  return (job: Pick<Job, 'tokens' | 'executor' | 'status'>) => {
    if (job.executor === 'shell') return { text: 'N/A', title: 'Token usage is not applicable to shell jobs.' };
    const usage = job.tokens;
    if (!usage) return { text: '—', title: isActive(job)
      ? 'No final token measurement yet.' : 'No token measurement recorded for this job.' };

    const { total, complete, input, cached, output, reasoning } = usage;
    const count = (value?: number) => value === undefined ? 'unknown' : exact.format(value);
    const title = [
      total === null ? 'Job tokens unknown' : exact.format(BigInt(total)) + ' job tokens',
      ...(!complete ? ['Partial measurement. Only attributable job tokens are shown.'] : []),
      'Input ' + count(input) + ' (cached input ' + count(cached) + ')',
      'Output ' + count(output) + ' (reasoning ' + count(reasoning) + ')',
      ...(usage.sessionOnly ? ['Unallocated session counters are excluded.'] : []),
    ].join(' · ');
    if (total === null) return { text: '—', partial: true, title };
    return { text: format(BigInt(total)), partial: !complete, title };
  };
}

export const jobAggregates: Record<string, AggregateColumn<Job>> = {
  duration: {
    initial: 'SUM', unit: 'ms',
    read(job, now) {
      const live = job.status === 'running' && !job.finished_at;
      const ms = durationMs(job.started_at, job.finished_at, live, now);
      return { value: ms === null ? null : BigInt(ms), live };
    },
    format: ({ numerator }) => formatDuration(numerator),
  },
  tokens: {
    initial: 'SUM', unit: 'tokens', missingText: '—',
    read(job) {
      if (job.executor === 'shell') return { value: null, notApplicable: true };
      const total = job.tokens?.total;
      return { value: total == null ? null : BigInt(total), partial: Boolean(job.tokens && !job.tokens.complete) };
    },
    format: ({ numerator }, locale) => tokenFormatter(locale)(numerator),
  },
};

export function mountJobGrid(projectId: string, host: HTMLElement, titleFilterError: HTMLElement, select: (id: string) => void) {
  const displayTokens = tokenDisplay();
  let latest = '';
  const titleColumn = { key: 'title', caption: 'Title' };
  let lastValidTitle: GridFilter | null = null;
  let invalidTitle = false;
  const columns: DataGridColumn<Job>[] = [
    {
      key: 'status', caption: 'Status', width: 52, align: 'center',
      value: row => visualJobStatus(row).status,
      render({ row }) {
        const icon = document.createElement('span');
        const { status, title } = visualJobStatus(row);
        paintJobStatus(icon, status, row.id === latest);
        icon.setAttribute('role', 'img');
        icon.setAttribute('aria-label', title);
        icon.title = title;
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
    {
      key: 'review_pass', caption: 'Pass', width: 64, align: 'center', sortable: false, filterable: false,
      render({ row }) {
        const count = row.review_pass;
        if (row.job_type !== 'REVIEW') return missing;
        const value = document.createElement('span');
        value.textContent = count ? count.passed + '/' + count.total : missing;
        value.title = reviewPassLabel(row);
        value.setAttribute('role', 'img');
        value.setAttribute('aria-label', value.title);
        if (count?.historical) value.className = 'historical-review-pass';
        return value;
      },
    },
    {
      key: 'validation_summary', caption: 'VALIDATE · checkpoints', width: 355, sortable: false, filterable: false,
      value: row => row.job_type === 'VALIDATE' && row.validation_summary
        ? validationSummaryText(row.validation_summary) : '',
    },
    { key: 'executor', caption: 'Executor', width: 78 },
    { key: 'provider', caption: 'Provider', width: 96, value: row => row.resolved_provider ?? row.provider ?? (row.executor === 'shell' ? 'N/A' : 'Unknown') },
    { key: 'created_at', caption: 'Created', width: 155, render: ({ row }) => localTime(row.created_at) },
    {
      key: 'duration', caption: 'Duration', width: 116, align: 'right', sortable: false, filterable: false,
      render({ row }) {
        const value = document.createElement('span');
        if (row.status === 'running' && row.started_at) value.dataset.runningSince = row.started_at;
        value.textContent = jobDuration(row);
        return value;
      },
    },
    {
      key: 'tokens', caption: 'Tokens (Mio.)', width: 130, align: 'right', filterable: false,
      value: row => row.tokens?.total,
      compare: (a, b) => Number(BigInt(a as number | string) - BigInt(b as number | string)),
      // Grid tooltips only appear on overflow. Keep the exact count available at any width.
      tooltip: false,
      render({ row }) {
        const { text, title, partial } = displayTokens(row);
        const value = document.createElement('span');
        value.title = title;
        if (!partial) {
          value.textContent = text;
          return value;
        }
        value.className = 'job-tokens-partial';
        const number = document.createElement('span');
        number.textContent = text;
        const marker = document.createElement('strong');
        marker.setAttribute('role', 'img');
        marker.setAttribute('aria-label', 'Partial measurement');
        marker.textContent = 'partial';
        value.append(number, ' ', marker);
        return value;
      },
    },
    {
      key: 'model', caption: 'Model', width: 174,
      value: row => modelDisplay(row).text,
      tooltip: ({ row }) => modelDisplay(row).title,
      render({ row, formattedValue }) {
        const value = document.createElement('span');
        value.textContent = formattedValue;
        value.title = modelDisplay(row).title;
        return value;
      },
    },
    { key: 'id', caption: 'Job ID', width: 300, filterable: false, sortable: false },
  ];
  for (const column of columns) {
    column.minWidth = 20;
    column.maxWidth = Infinity;
    column.tooltip ??= ({ row, formattedValue }) => {
      switch (column.key) {
        case 'created_at': return localTime(row.created_at);
        case 'status': return visualJobStatus(row).title;
        case 'duration': return jobDuration(row);
        case 'review_pass': return row.job_type === 'REVIEW' ? reviewPassLabel(row) : missing;
        default: return formattedValue;
      }
    };
  }
  const provider = new LocalGridDataProvider<Job>([], columns);
  let visible: readonly Job[] = [];
  let requested: { id: string; fromTree: boolean } | undefined;
  let selected = '';
  // Compare complete job lists, never filtered/sorted results.
  const known = new Set<string>();
  let initialized = false;
  const pending = new Set<string>();
  let reveal: number[] = [];

  function setSelection(id: string) {
    if (selected === id) return;
    selected = id;
    select(id);
  }

  function showTitleFilterError() {
    const input = host.querySelector<HTMLInputElement>('[data-dg-filter="title"]');
    if (!input) return;
    if (!input.value.trim()) {
      invalidTitle = false;
      lastValidTitle = null;
    }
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

  const grid: DataGrid<Job> = new DataGrid<Job>({
    ...gridPreferences({ name: 'jobs', projectId }, columns, () => grid.getState().filterInputs),
    aggregates: jobAggregates, compactSums: true,
    target: host, rowKey: 'id', layout: 'fill', paging: false, status: false, columns,
    selection: { mode: 'single', showCheckboxes: false, preserveOnQueryChange: true },
    messages: { empty: 'No jobs' },
    data: {
      mode: 'client',
      async load(query, signal) {
        const result = await provider.load(query, signal);
        // The Jobs view shows the whole run or revision without paging.
        return { ...result, rows: result.matchingRows ?? result.rows };
      },
    },
    onSelectionChange: ({ keys }) => {
      requested = undefined;
      setSelection(String(keys.values().next().value ?? ''));
    },
    onRowActivate: (_job, id) => grid.selectRow(id),
    onLoad(result) {
      visible = result.rows;
      // Only a completed load can consume arrivals. A selection repaint or
      // superseded reload must not discard them before filtering finishes.
      if (pending.size) {
        const indices = new Map(visible.map((row, i) => [row.id, i]));
        reveal = [...pending].flatMap(id => indices.has(id) ? [indices.get(id)!] : []);
        pending.clear();
      }
    },
    onRender() {
      showTitleFilterError();
      if (reveal.length) {
        const rows = host.querySelectorAll<HTMLElement>('.dg-row');
        const scroll = host.querySelector<HTMLElement>('.dg-scroll')!;
        const top = scroll.getBoundingClientRect().top + scroll.clientTop;
        const header = host.querySelector('thead')!.getBoundingClientRect().height;
        const bottom = top + scroll.clientHeight - (host.querySelector('tfoot')?.getBoundingClientRect().height ?? 0);
        for (const index of reveal) {
          const bounds = rows[index].getBoundingClientRect();
          if (bounds.top < top + header) scroll.scrollTop += Math.floor(bounds.top - top - header);
          else if (bounds.bottom > bottom) scroll.scrollTop += Math.ceil(bounds.bottom - bottom);
        }
        reveal = [];
      }
      if (requested) open(requested.id, requested.fromTree);
    },
  });
  grid.mount();

  function open(id: string, fromTree = true) {
    requested = undefined;
    if (visible.some(row => row.id === id)) {
      grid.selectRow(id);
    } else if (fromTree) {
      // Keep the detail selection while a filter hides the grid row.
      grid.clearSelection();
      requested = { id, fromTree };
      setSelection(id);
    }
  }

  return {
    open,
    show(snapshot: ReturnType<typeof jobSnapshot>, id = '', fromTree = false, ready = true) {
      const { rows } = snapshot;
      latest = snapshot.latest;
      for (const row of rows) {
        // Until the first SSE snapshot, rows can only be local POST results.
        if (!known.has(row.id) && (initialized || !ready)) pending.add(row.id);
        known.add(row.id);
      }
      initialized ||= ready;
      if (id) requested = { id, fromTree };
      provider.setRows(rows);
      void grid.reload();
    },
    destroy() {
      grid.destroy();
      titleFilterError.textContent = '';
    },
    reset() {
      known.clear();
      initialized = false;
      reveal = [];
      pending.clear();
      requested = undefined;
      visible = [];
      grid.clearSelection();
      // The tree can own the selection even when the grid has no selected key.
      setSelection('');
      provider.setRows([]);
      grid.applyResult({ rows: [], totalRows: 0 });
    },
    tick() {
      grid.tickAggregates();
      for (const cell of host.querySelectorAll<HTMLElement>('[data-running-since]')) {
        const value = duration(cell.dataset.runningSince!, null, true);
        if (cell.textContent !== value) {
          cell.textContent = value;
          const td = cell.closest('td')!;
          td.dataset.dgTooltip = value;
          if (td.title) td.title = value;
        }
      }
    },
  };
}
