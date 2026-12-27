import type { getSystemHealth, HealthStatus } from './health.js';
import type { Project } from './projects.js';

type CatalogAge = { catalog_at: string | null; stale: boolean | null };

const catalogLifetime = 120_000;

function catalogTimeLeft(catalog: CatalogAge): number {
  return catalog.stale || !catalog.catalog_at ? 0 : Date.parse(catalog.catalog_at) + catalogLifetime - Date.now();
}

export function staleCatalog(catalog: CatalogAge): boolean {
  return Boolean(catalog.stale || (catalog.catalog_at && catalogTimeLeft(catalog) <= 0));
}

// One deadline per displayed report. A server-side stale verdict always wins.
export function onCatalogExpiry(catalog: CatalogAge, render: () => void): () => void {
  let timer: number | undefined;
  function schedule() {
    const delay = catalogTimeLeft(catalog);
    if (delay > 0) timer = window.setTimeout(schedule, Math.min(delay, catalogLifetime));
    else render();
  }
  if (catalog.catalog_at && !catalog.stale) schedule();
  return () => window.clearTimeout(timer);
}

type Health = Awaited<ReturnType<typeof getSystemHealth>>;
const severity: Record<HealthStatus, string> = {
  Healthy: 'success', Unknown: 'unknown', Warning: 'warning', Critical: 'error',
};
const gib = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const space = (bytes: number) => gib.format(bytes / 2 ** 30) + ' GiB';
function storageSize(bytes: number | string | null | undefined): string {
  if (bytes == null) return 'Unknown';
  const size = Number(bytes);
  if (size >= 2 ** 30) return space(size);
  if (size >= 2 ** 20) return gib.format(size / 2 ** 20) + ' MiB';
  if (size >= 2 ** 10) return gib.format(size / 2 ** 10) + ' KiB';
  return gib.format(size) + ' B';
}
const percent = (value: number | null) => value === null ? 'Unknown' : value.toFixed(1) + '%';
const capacity = (total: number | null, available: number | null) => total === null ? 'Unknown'
  : `${available === null ? 'Unknown' : space(available)} available / ${space(total)} total`;

function statusText(element: HTMLElement, status: HealthStatus, label = ''): void {
  const icon = element.querySelector<HTMLElement>('.status-icon')!;
  icon.dataset.severity = severity[status];
  const text = label + status;
  if (element.lastChild?.textContent !== text) element.lastChild!.textContent = text;
}

const codexStatus = {
  cli_missing: 'CLI missing',
  home_invalid: 'Effective home is unusable',
  not_logged_in: 'Login missing in effective home',
  login_present: 'Local login detected',
  probe_failed: 'Login status check failed',
} as const;

export function renderExecutionReadiness(cell: HTMLElement, readiness?: Health['hosts'][number]['execution_readiness']) {
  cell.title = 'Service probe. Candidate-specific requirements are checked before model start.';
  if (!readiness?.profiles.length) {
    cell.textContent = 'Execution readiness unknown';
    return;
  }
  for (const probe of readiness.profiles) {
    const line = document.createElement('div');
    line.dataset.executionProfile = `${probe.job_type}/${probe.profile}`;
    line.dataset.status = probe.status;
    if (probe.diagnostic) line.dataset.code = probe.diagnostic.code;
    const time = document.createElement('time');
    time.dateTime = new Date(probe.checked_at).toISOString();
    time.textContent = new Date(probe.checked_at).toLocaleString();
    line.append(`Codex ${probe.job_type} / ${probe.profile} · ${probe.status} · `, time);
    if (probe.cli_version) line.append(` · CLI ${probe.cli_version}`);
    if (probe.diagnostic) line.append(` · ${probe.diagnostic.phase} · ${probe.diagnostic.code} · ${probe.diagnostic.action}`);
    cell.append(line);
  }
}

export function codexSummary(readiness: Health['hosts'][number]['codex_readiness']): string {
  return readiness ? codexStatus[readiness.status] : 'Unknown · no current observation';
}

export function hostMeasurements(host: Health['hosts'][number]): string[] {
  const disks = host.disks.map(disk => `${disk.targets.join(' / ')}: ${capacity(disk.total, disk.available)}`);
  if (host.missing_disks.length) disks.push(`${host.missing_disks.join(' / ')}: Unknown`);
  return [percent(host.cpu_percent), capacity(host.memory.total, host.memory.available), disks.join(' · ')];
}

function hostRow(host: Health['hosts'][number]): HTMLTableRowElement {
  const row = document.createElement('tr');
  const label = document.createElement('th');
  label.scope = 'row';
  label.textContent = host.name === host.hostname ? host.name : `${host.name} (${host.hostname})`;
  row.append(label);
  const localTime = (time: Date) => new Date(time).toLocaleString();
  const cells = [
    host.agent_version,
    `${host.online ? 'Online' : host.enabled ? 'Offline' : 'Disabled'} · ${host.last_seen_at ? localTime(host.last_seen_at) : 'no contact'}`,
    host.status,
    host.observed_at ? `${localTime(host.observed_at)}${host.current ? '' : ' · stale or inactive'}` : 'No measurement',
    ...hostMeasurements(host),
  ];
  for (const value of cells) {
    row.insertCell().textContent = value;
  }
  const codex = row.insertCell();
  const readiness = host.codex_readiness;
  if (!readiness) {
    codex.textContent = codexSummary(readiness);
  } else {
    const run = readiness.run;
    const lines = [
      codexSummary(readiness),
      readiness.account ? `Service account ${readiness.account} (UID ${readiness.uid})` : `Service UID ${readiness.uid}`,
      `CODEX_HOME ${readiness.home}`,
      `Login check ${localTime(readiness.checked_at)}`,
      run ? `${run.status === 'succeeded' ? 'Last Codex run succeeded' : 'Last Codex run failed'} · ${localTime(run.finished_at)}`
        : 'No recent execution evidence',
    ];
    if (readiness.alternate_home) lines.push(`Different login path (unchecked) ${readiness.alternate_home}`);
    for (const text of lines) {
      const line = document.createElement('div');
      line.textContent = text;
      codex.append(line);
    }
  }
  renderExecutionReadiness(row.insertCell(), host.execution_readiness);
  return row;
}

export function mountHealth(openSystem: () => void): (next?: Project) => void {
  const header = document.querySelector<HTMLButtonElement>('#health-header')!;
  const scope = document.querySelector<HTMLSelectElement>('#health-scope')!;
  const central = document.querySelector<HTMLElement>('#central-status')!;
  const backup = document.querySelector<HTMLElement>('#health-backup')!;
  const web = document.querySelector<HTMLElement>('#health-web')!;
  const summary = document.querySelector<HTMLElement>('#health-summary')!;
  const info = document.querySelector<HTMLElement>('#health-information')!;
  const table = document.querySelector<HTMLTableElement>('#health-table')!;
  const body = table.tBodies[0];
  const storage = document.querySelector<HTMLElement>('#project-storage')!;
  const storedOutput = document.querySelector<HTMLElement>('#project-stored-output')!;
  const paths = document.querySelector<HTMLUListElement>('#project-storage-paths')!;
  let project: Project | undefined;
  let health: Health | undefined;
  let request: AbortController | undefined;

  function render(): void {
    const projectView = scope.value === 'project' && project !== undefined;
    central.hidden = projectView;
    backup.textContent = health?.last_backup_completed_at
      ? new Date(health.last_backup_completed_at).toLocaleString()
      : 'Unknown';
    statusText(header, (project ? health?.project_status : health?.status) ?? 'Unknown',
      project ? 'Project Health ' : 'System Health ');
    statusText(summary, (projectView ? health?.project_status : health?.status) ?? 'Unknown');
    const hosts = health?.hosts.filter(host => !projectView || host.project_host) ?? [];
    let detail = '';
    if (!health) detail = 'Health observations unavailable.';
    else if (projectView && health.project_status === null) detail = 'Waiting for project observations.';
    else if (!hosts.length) detail = projectView ? 'No hosts assigned to this project.' : 'No registered hosts.';
    info.hidden = !detail;
    if (info.textContent !== detail) info.textContent = detail;
    table.hidden = hosts.length === 0;
    body.replaceChildren(...hosts.map(hostRow));
    storage.hidden = !projectView;
    if (projectView) {
      const usage = health?.project_storage;
      storedOutput.textContent = usage
        ? `Database payloads · Saved stdout ${storageSize(usage.stored.stdout)} · Saved stderr ${storageSize(usage.stored.stderr)} · Results ${storageSize(usage.stored.results)} · Stream records ${storageSize(usage.stored.live)} (can duplicate saved output)`
        : 'Database payloads · Unknown';
      const lines: string[] = [];
      const spoolShown = new Set<string>();
      for (const row of usage?.paths ?? []) {
        const host = hosts.find(host => host.id === row.agent_id)?.name ?? row.agent_id;
        lines.push(`${host} · ${row.path} · ${storageSize(row.workspace_bytes)}`);
        if (!spoolShown.has(row.agent_id)) {
          spoolShown.add(row.agent_id);
          lines.push(`${host} · Shared spool · ${storageSize(row.spool_bytes)}`);
        }
      }
      paths.replaceChildren(...(lines.length ? lines : ['Workspace and spool · Unknown']).map(line => {
        const item = document.createElement('li');
        item.textContent = line;
        return item;
      }));
    }
  }

  async function refresh(): Promise<void> {
    request?.abort();
    const active = request = new AbortController();
    try {
      const query = project ? '?project=' + encodeURIComponent(project.id) : '';
      const response = await fetch('/api/health' + query, {
        signal: AbortSignal.any([active.signal, AbortSignal.timeout(4500)]),
      });
      if (active.signal.aborted) return;
      const result = response.ok ? await response.json() as Health : undefined;
      if (active.signal.aborted) return;
      health = result;
    } catch {
      if (active.signal.aborted) return;
      health = undefined;
    }
    web.textContent = health ? 'Responded' : 'Unknown';
    render();
  }

  header.addEventListener('click', () => {
    scope.value = project ? 'project' : 'global';
    render();
    openSystem();
  });
  scope.addEventListener('change', render);
  void refresh();
  window.setInterval(refresh, 5000);
  return next => {
    const changed = project?.id !== next?.id;
    project = next;
    scope.options[1].disabled = !next;
    scope.options[1].textContent = next?.name ?? 'Selected project';
    if (!next) scope.value = 'global';
    if (!changed) return;
    if (health) health = { ...health, project_status: null, project_storage: null, hosts: health.hosts.map(host => ({ ...host, project_host: false })) };
    render();
    void refresh();
  };
}

const claudeMessages: Record<string, string> = {
  ready: 'Claude Code login present. Model access and remaining allowance unverified.',
  approval_required: 'Claude Code requires local operator approval.',
  private_home_required: 'Check the owner and private permissions of the Claude Code directories.',
  cli_missing: 'Install the pinned Claude Code CLI on the agent.',
  cli_mismatch: 'The Claude Code installation failed its version or integrity check.',
  sandbox_unavailable: 'The isolated Claude Code preflight could not run.',
  sandbox_start_failed: 'The agent could not start the isolated Claude Code controller or workspace.',
  account_unsupported: 'Use an approved personal Claude subscription on a dedicated agent.',
  login_required: 'Claude Code login missing or expired. Sign in on the agent with the approved subscription.',
  usage_limit: 'Claude Code usage or billing limit reached. Check the plan and reset time.',
  model_unavailable: 'Claude Code could not use the requested model. Check subscription access.',
  provider_unavailable: 'Claude Code provider unavailable.',
  incomplete_result: 'Claude Code did not confirm a complete result. Check the agent preflight and session.',
  review_schema_missing: 'Claude Code REVIEW requires the bound output schema from Roadmapper.',
  review_output_missing: 'Claude Code finished without a structured REVIEW result.',
  review_output_invalid: 'Claude Code did not produce valid structured REVIEW output.',
  review_output_ambiguous: 'Claude Code returned ambiguous REVIEW output. Start a fresh REVIEW.',
};

export function claudeMessage(status?: string) {
  return status && Object.hasOwn(claudeMessages, status) ? claudeMessages[status] : undefined;
}

const ollamaMessages: Record<string, string> = {
  approval_required: 'Check the private profile, model license and local-only approval.',
  private_home_required: 'A private Ollama service directory is required.',
  cli_missing: 'Codex CLI is missing.', cli_mismatch: 'Check the supported CLI version and system configuration.',
  sandbox_unavailable: 'Codex cannot start its tool sandbox. Check Bubblewrap and user namespaces.',
  endpoint_unavailable: 'Private endpoint unavailable. Check the service or tunnel.',
  inference_timeout: 'Ollama timed out before streaming began. Check prompt processing and the inference header timeout in the agent profile.',
  sse_idle_timeout: 'Ollama streaming stalled. No complete Responses event arrived within the SSE idle limit.',
  reasoning_unsupported: 'The pinned model or Ollama version does not support the configured reasoning effort.',
  transport_timeout: 'The Ollama connection timed out. Check the private service or tunnel.',
  host_unverified: 'Remote resource measurement missing or stale.', cloud_blocked: 'Cloud routing is blocked.',
  model_unavailable: 'Check the installed tag, digest and preloaded model.',
  version_unsupported: 'Ollama version changed or unsupported.',
  ram_low: 'Free RAM below reserve.', disk_low: 'Free disk space below reserve.',
  resource_limit: 'Loaded model memory or VRAM outside approved limits.',
  out_of_memory: 'Ollama ran out of memory. Check RAM, VRAM and context size.',
  context_insufficient: 'Check the loaded context window and reduce input size.',
  tools_missing: 'Completion and tool calling are required.', busy: 'Inference slot busy.',
  invalid_response: 'Unexpected Ollama protocol or model response.',
};
export function ollamaMessage(status?: string) {
  return status && Object.hasOwn(ollamaMessages, status) ? 'Ollama · ' + ollamaMessages[status] : undefined;
}

export function ollamaSummary(cap: import('./executors.js').Matrix[number]) {
  const r = cap.ollama;
  if (!r) return;
  const p = r.profile;
  return [ollamaMessage(r.status) ?? 'Ollama via Codex · ready', p && [
    p.location === 'remote' ? 'Remote private host via tunnel' : 'On agent', p.host_id,
    '127.0.0.1:' + p.loopback_port, p.model, p.digest.slice(0, 12), p.context + ' context',
    p.default_reasoning_effort && 'Default reasoning ' + p.default_reasoning_effort,
    r.tools && 'Tools', r.vision && 'Vision reported', r.loaded_bytes && 'Loaded ' + space(r.loaded_bytes) + ' · VRAM ' + space(r.vram_bytes),
    'Fresh jobs only. REVIEW unavailable without verified structured output.',
  ].filter(Boolean).join(' · ')].filter(Boolean).join(' · ');
}
