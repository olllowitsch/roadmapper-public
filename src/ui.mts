import { mountBacklog } from './backlog-ui.mjs';
import { mountDashboard } from './dashboard-ui.mjs';
import type { Project } from './projects.js';
import { mountQuota } from './quota-ui.mjs';
import { AppShell, AppTabHost, PanelLayout } from '@brosoft/ui/layout';
import { DataGrid } from './grid-aggregates.mjs';
import { type DataGridColumn } from '@brosoft/ui/grid';
import type { StatusSeverity } from '@brosoft/ui/layout';
import type { Status } from './ui-page.js';
import type { InstallationBuild } from './installation-build.js';
import { mountProjects } from './projects-ui.mjs';
import { mountContexts } from './context-ui.mjs';
import { mountAgents, mountWorkspaces } from './agents-ui.mjs';
import { mountHealth } from './health-ui.mjs';
import { mountRoadmap } from './roadmap-ui.mjs';
import { cleanSharedGridFilters, gridPreferences, readPreference, writePreference } from './ui-storage.mjs';

cleanSharedGridFilters();

const caption = document.querySelector<HTMLElement>('#instance-caption')!;
const settings = document.querySelector<HTMLDialogElement>('#settings-dialog')!;
const settingsForm = settings.querySelector<HTMLFormElement>('form')!;
const settingsName = settings.querySelector<HTMLInputElement>('#instance-name')!;
const settingsReserve = settings.querySelector<HTMLInputElement>('#weekly-reserve-percent')!;
const settingsReserveLabel = settings.querySelector<HTMLElement>('#weekly-reserve-setting')!;
const settingsError = settings.querySelector<HTMLElement>('#settings-error')!;
const settingsSave = settings.querySelector<HTMLButtonElement>('[type="submit"]')!;
const settingsClose = settings.querySelector<HTMLButtonElement>('#settings-close')!;

let settingsLoad: AbortController | undefined;
document.querySelector('#settings-open')!.addEventListener('click', async () => {
  settingsLoad?.abort();
  const load = settingsLoad = new AbortController();
  settingsName.value = caption.textContent!;
  settingsSave.disabled = settingsName.readOnly = true;
  settingsReserveLabel.hidden = settingsReserve.disabled = true;
  settingsError.textContent = '';
  settings.showModal();
  try {
    const response = await fetch('/api/settings', {
      signal: AbortSignal.any([load.signal, AbortSignal.timeout(8000)]),
    });
    if (!response.ok) throw new Error();
    const body = await response.json();
    if (load.signal.aborted) return;
    settingsName.defaultValue = settingsName.value = body.instance_name;
    if (body.weekly_reserve_percent !== null) {
      settingsReserve.defaultValue = settingsReserve.value = String(body.weekly_reserve_percent);
      settingsReserveLabel.hidden = settingsReserve.disabled = false;
    }
    settingsSave.disabled = settingsName.readOnly = false;
  } catch {
    if (!load.signal.aborted) settingsError.textContent = 'Could not load instance settings. Reopen Settings to retry.';
  }
});
settingsClose.addEventListener('click', () => settings.close());
settings.addEventListener('close', () => { if (!settings.open) settingsLoad?.abort(); });
settings.addEventListener('cancel', (event) => {
  if (settingsClose.disabled) event.preventDefault();
});
settingsForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (settingsSave.disabled) return;
  const fields: { instance_name?: string; weekly_reserve_percent?: number } = {};
  if (settingsName.value !== settingsName.defaultValue) fields.instance_name = settingsName.value;
  if (!settingsReserve.disabled && settingsReserve.value !== settingsReserve.defaultValue)
    fields.weekly_reserve_percent = settingsReserve.valueAsNumber;
  if (Object.keys(fields).length === 0) {
    settings.close();
    return;
  }
  settingsName.readOnly = settingsReserve.readOnly = settingsSave.disabled = settingsClose.disabled = true;
  try {
    const response = await fetch('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(fields),
      signal: AbortSignal.timeout(10_000),
    });
    if (response.status === 401) {
      settingsError.textContent = 'Your session expired. Reload the page to sign in.';
      return;
    }
    if (response.status === 403) {
      settingsError.textContent = 'Permission to save instance settings was denied.';
      return;
    }
    const body = await response.json();
    if (!response.ok) {
      settingsError.textContent = body.error;
      return;
    }
    caption.textContent = document.title = body.instance_name;
    settings.close();
  } catch {
    settingsError.textContent = 'Could not save instance settings. Try again.';
  } finally {
    settingsName.readOnly = settingsReserve.readOnly = settingsSave.disabled = settingsClose.disabled = false;
  }
});

const installation = document.querySelector<HTMLElement>('#installation')!;
const details = document.querySelector<HTMLElement>('#details')!;
const tablist = document.querySelector<HTMLElement>('#detail-tabs')!;
const status = document.querySelector<HTMLElement>('.dapp-statusbar')!;
const severity = status.dataset.severity as StatusSeverity;
let message = status.querySelector<HTMLElement>('[data-dapp-status-message]')!.textContent!;

const shell = new AppShell({ locale: 'en-GB' }).mount('.dapp-shell');
shell.status.set({ severity, message });
mountQuota();

const splitterSize = 6;
const installationMinWidth = 140;
const detailsMinWidth = 166;
const savedWidth = Number(readPreference('projects-width'));
const installationWidth = Number.isFinite(savedWidth) && savedWidth >= installationMinWidth ? savedWidth : 420;
shell.workspace.style.setProperty('--projects-width', installationWidth + 'px');
shell.workspace.style.setProperty('--projects-min-width', installationMinWidth + 'px');
shell.workspace.style.setProperty('--details-min-width', detailsMinWidth + 'px');

const layout = new PanelLayout({
  splitterSize,
  onEvent(event) {
    if (event.type !== 'resizeEnd') return;
    const width = layout.getState().sizes.installation;
    shell.workspace.style.setProperty('--projects-width', width + 'px');
    writePreference('projects-width', String(width));
  },
  rows: [{
    height: 'fill',
    columns: [
      {
        id: 'installation', width: installationWidth, minWidth: installationMinWidth, resizable: true,
        header: { caption: 'Projects' }, scroll: 'auto',
      },
      {
        id: 'details', width: 'fill', minWidth: detailsMinWidth, header: { caption: 'Details' },
      },
    ],
  }],
}).mount(shell.workspace);
layout.setContent('installation', installation).setContent('details', details);

const projectsTrack = shell.workspace.querySelector<HTMLElement>('[data-track-key="installation"]')!;
const separator = shell.workspace.querySelector<HTMLElement>('[role="separator"]')!;
const columnSizes = new ResizeObserver(() => {
  const maximum = shell.workspace.clientWidth - splitterSize - detailsMinWidth;
  separator.setAttribute('aria-valuemax', String(Math.max(installationMinWidth, maximum)));
  separator.setAttribute('aria-valuenow', String(Math.round(projectsTrack.getBoundingClientRect().width)));
});
columnSizes.observe(shell.workspace);
columnSizes.observe(projectsTrack);

const tabs = new AppTabHost({
  target: '#detail-content',
  navigation: tablist,
  initialTab: 'system',
  tabs: [
    { id: 'system', route: '/', mount() {} },
    {
      id: 'sample',
      route: '/',
      mount({ panel }) {
        type Sample = { name: string; status: string; severity: string };
        const columns: DataGridColumn<Sample>[] = [
          { key: 'name', caption: 'Item', sortable: true, width: 130 },
          {
            key: 'status', caption: 'Status', width: 146,
            render({ row }) {
              const cell = document.createElement('span');
              const icon = document.createElement('span');
              icon.className = 'status-icon';
              icon.dataset.severity = row.severity;
              icon.setAttribute('aria-hidden', 'true');
              cell.append(icon, row.status);
              return cell;
            },
          },
        ];
        const grid: DataGrid<Sample> = new DataGrid<Sample>({
          ...gridPreferences({ name: 'sample' }, columns, () => grid.getState().filterInputs),
          columns,
          target: panel,
          caption: 'Sample data',
          aggregates: { name: { initial: 'COUNT', choices: ['COUNT'], read: () => ({ value: 1n }) } },
          rowKey: 'name',
          selection: 'single',
          paging: false,
          status: false,
          data: [
            { name: 'Sample A', status: 'Ready', severity: 'success' },
            { name: 'Sample B', status: 'Pending', severity: 'warning' },
            { name: 'Sample C', status: 'Unavailable', severity: 'error' },
          ],
        });
        grid.render();
        return { onDestroy: () => grid.destroy() };
      },
    },
    { id: 'projects', route: '/', mount() {} },
    { id: 'backlog', route: '/', mount() {} },
    { id: 'context', route: '/', mount() {} },
    { id: 'roadmap', route: '/', mount() {} },
    { id: 'workspaces', route: '/', mount() {} },
    { id: 'agents', route: '/', mount() {} },
  ],
}).mount();

// Detail tabs are local buttons. AppTabHost manages their panels without changing the root URL.
const buttons = [...tablist.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
const projectsTab = tablist.querySelector<HTMLButtonElement>('#projects-tab')!;

async function activate(button: HTMLButtonElement): Promise<void> {
  for (const tab of buttons) {
    tab.setAttribute('aria-selected', String(tab === button));
    tab.tabIndex = tab === button ? 0 : -1;
  }
  await tabs.activate(button.value, undefined, false).catch(() => {
    // AppTabHost renders the tab's retry control if mounting fails.
  });
}

for (const [index, button] of buttons.entries()) {
  button.addEventListener('click', () => activate(button));
  button.addEventListener('keydown', (event) => {
    let next: number;
    switch (event.key) {
      case 'ArrowLeft': next = (index + buttons.length - 1) % buttons.length; break;
      case 'ArrowRight': next = (index + 1) % buttons.length; break;
      case 'Home': next = 0; break;
      case 'End': next = buttons.length - 1; break;
      default: return;
    }
    event.preventDefault();
    buttons[next].focus();
    activate(buttons[next]);
  });
}
tablist.hidden = false;
const contextTab = tablist.querySelector<HTMLButtonElement>('#context-tab')!;
const roadmapTab = tablist.querySelector<HTMLButtonElement>('#roadmap-tab')!;
const workspacesTab = tablist.querySelector<HTMLButtonElement>('#workspaces-tab')!;
const agentsTab = tablist.querySelector<HTMLButtonElement>('#agents-tab')!;
const selectWorkspaceProject = mountWorkspaces();
mountAgents(agentsTab);
const backlogTab = tablist.querySelector<HTMLButtonElement>('#backlog-tab')!;
const selectBacklogProject = mountBacklog();
const selectContextProject = mountContexts();
const selectRoadmapProject = mountRoadmap(() => {
  if (roadmapTab.getAttribute('aria-selected') !== 'true') void activate(roadmapTab);
});
const systemTab = tablist.querySelector<HTMLButtonElement>('#system-tab')!;
const pages = document.querySelector<HTMLSelectElement>('#pages')!;
let selectedProject: Project | undefined;
const selectHealthProject = mountHealth(() => {
  if (pages.value === 'projects') void activate(systemTab);
  else navigate('health');
});
const healthScope = document.querySelector<HTMLSelectElement>('#health-scope')!;
const openProject = mountProjects((project) => {
  const viewTabs = [contextTab, backlogTab, roadmapTab, workspacesTab, agentsTab];
  if (healthScope.value === 'project') viewTabs.push(systemTab);
  if (!project || !viewTabs.some((tab) => tab.getAttribute('aria-selected') === 'true')) {
    void activate(projectsTab);
  }
}, (project, target) => {
  selectedProject = project;
  selectHealthProject(pages.value === 'projects' ? project : undefined);
  selectWorkspaceProject(project);
  selectBacklogProject(project);
  selectContextProject(project);
  selectRoadmapProject(project, target);
});

const showDashboard = mountDashboard(async (id, signal, target) => {
  await openProject(id, signal, target);
  navigate('projects', target ? roadmapTab : projectsTab);
});

function navigate(page: string, tab?: HTMLButtonElement) {
  pages.value = page;
  shell.workspace.hidden = page === 'dashboard';
  shell.workspace.classList.toggle('global-detail', page === 'agents' || page === 'health');
  showDashboard(page === 'dashboard');
  selectHealthProject(page === 'projects' ? selectedProject : undefined);
  if (page === 'health') {
    healthScope.value = 'global';
    healthScope.dispatchEvent(new Event('change'));
    void activate(systemTab);
  } else if (page === 'agents') void activate(agentsTab);
  else if (page === 'projects') void activate(tab ?? projectsTab);
}
pages.addEventListener('change', () => navigate(pages.value));

const headerBuild = document.querySelector<HTMLElement>('#installation-version')!;
const buildId = document.querySelector<HTMLButtonElement>('#build-id')!;
const buildFeedback = document.querySelector<HTMLElement>('#build-feedback')!;
let feedbackTimer: number | undefined;
buildId.addEventListener('click', async () => {
  const id = buildId.textContent;
  if (!id) return;
  try {
    await navigator.clipboard.writeText(id);
    buildFeedback.textContent = 'Build ID copied.';
  } catch {
    buildFeedback.textContent = 'Could not copy build ID.';
  }
  window.clearTimeout(feedbackTimer);
  feedbackTimer = window.setTimeout(() => { buildFeedback.textContent = ''; }, 2500);
});

const [databaseValue, migrationsValue] = document.querySelectorAll<HTMLElement>('#central-status dd');

function updateStatus(value: HTMLElement, state: Status): void {
  value.querySelector<HTMLElement>('.status-icon')!.dataset.severity = state.severity;
  if (value.lastChild?.textContent !== state.text) value.lastChild!.textContent = state.text;
}

async function pollStatus(): Promise<void> {
  try {
    const response = await fetch('/api/status', { signal: AbortSignal.timeout(4500) });
    if (response.status === 401) return;
    const { database, migrations, summary, installationBuild } = await response.json() as {
      database: Status; migrations: Status; summary: string; installationBuild?: InstallationBuild | null;
    };
    const buildLabel = installationBuild?.label ?? 'Version unavailable';
    if (headerBuild.textContent !== buildLabel) headerBuild.textContent = buildLabel;
    if (installationBuild?.builtAt) headerBuild.title = 'Built ' + installationBuild.builtAt;
    else headerBuild.removeAttribute('title');
    const id = installationBuild?.buildId ?? '';
    if (buildId.textContent !== id) buildId.textContent = id;
    buildId.hidden = !id;
    const tooltip = [installationBuild?.commit, installationBuild?.builtAt, installationBuild?.installedCheckpoint]
      .filter(Boolean).join('\n');
    if (tooltip) buildId.title = tooltip;
    else buildId.removeAttribute('title');
    updateStatus(databaseValue, database);
    updateStatus(migrationsValue, migrations);
    if (summary !== message) {
      message = summary;
      shell.status.set({ severity: migrations.severity, message });
    }
  } catch {
    updateStatus(databaseValue, { text: 'Unknown', severity: 'warning' });
    updateStatus(migrationsValue, { text: 'Unknown', severity: 'warning' });
  }
  window.setTimeout(pollStatus, 5000);
}
window.setTimeout(pollStatus, 5000);
