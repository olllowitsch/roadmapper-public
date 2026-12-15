import type { getSystemHealth, HealthStatus } from './health.js';
import type { Project } from './projects.js';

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

function hostRow(host: Health['hosts'][number]): HTMLTableRowElement {
  const row = document.createElement('tr');
  const label = document.createElement('th');
  label.scope = 'row';
  label.textContent = host.name === host.hostname ? host.name : `${host.name} (${host.hostname})`;
  row.append(label);
  const localTime = (time: Date) => new Date(time).toLocaleString();
  const disks = host.disks.map(disk => `${disk.targets.join(' / ')}: ${capacity(disk.total, disk.available)}`);
  if (host.missing_disks.length) disks.push(`${host.missing_disks.join(' / ')}: Unknown`);
  const cells = [
    host.agent_version,
    `${host.online ? 'Online' : host.enabled ? 'Offline' : 'Disabled'} · ${host.last_seen_at ? localTime(host.last_seen_at) : 'no contact'}`,
    host.status,
    host.observed_at ? `${localTime(host.observed_at)}${host.current ? '' : ' · stale or inactive'}` : 'No measurement',
    percent(host.cpu_percent),
    capacity(host.memory.total, host.memory.available),
    disks.join(' · '),
  ];
  for (const value of cells) {
    row.insertCell().textContent = value;
  }
  const codex = row.insertCell();
  const readiness = host.codex_readiness;
  if (!readiness) {
    codex.textContent = 'Unknown · no current observation';
  } else {
    const run = readiness.run;
    const verified = readiness.status === 'login_present' && run?.status === 'succeeded';
    const lines = [
      verified ? 'Ready · execution verified' : codexStatus[readiness.status],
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
