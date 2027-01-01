import { detailView } from './feedback.mjs';
import { mountBacklog } from './backlog-ui.mjs';
import { mountDashboard } from './dashboard-ui.mjs';
import type { Project } from './projects.js';
import { mountQuota } from './quota-ui.mjs';
import { AppShell, PanelLayout } from '@brosoft/ui/layout';
import type { StatusSeverity } from '@brosoft/ui/layout';
import type { Status } from './ui-page.js';
import type { InstallationBuild } from './installation-build.js';
import { mountProjects } from './projects-ui.mjs';
import { mountContexts } from './context-ui.mjs';
import { mountAgents, mountWorkspaces } from './agents-ui.mjs';
import { mountHealth } from './health-ui.mjs';
import { mountRoadmap } from './roadmap-ui.mjs';
import { cleanSharedGridFilters, readPreference, writePreference } from './ui-storage.mjs';

cleanSharedGridFilters();

const caption = document.querySelector<HTMLElement>('#instance-caption')!;
const settings = document.querySelector<HTMLDialogElement>('#settings-dialog')!;
const settingsForm = settings.querySelector<HTMLFormElement>('#settings-form')!;
const settingsName = settings.querySelector<HTMLInputElement>('#instance-name')!;
const settingsReserve = settings.querySelector<HTMLInputElement>('#weekly-reserve-percent')!;
const settingsReserveLabel = settings.querySelector<HTMLElement>('#weekly-reserve-setting')!;
const settingsError = settings.querySelector<HTMLElement>('#settings-error')!;
const settingsSave = settings.querySelector<HTMLButtonElement>('[form="settings-form"]')!;
const settingsClose = settings.querySelector<HTMLButtonElement>('#settings-close')!;
const mcpForm = settings.querySelector<HTMLFormElement>('#mcp-settings-form')!;
const mcpMode = mcpForm.querySelector<HTMLSelectElement>('#mcp-mode')!;
const mcpSave = mcpForm.querySelector<HTMLButtonElement>('#mcp-mode-save')!;
const mcpFeedback = mcpForm.querySelector<HTMLElement>('#mcp-mode-feedback')!;
const mcpError = mcpForm.querySelector<HTMLElement>('#mcp-mode-error')!;
const mcpRequests = mcpForm.querySelector<HTMLAnchorElement>('#mcp-operator-approvals')!;
let savedMcpMode: string | undefined;

function mcpModeChanged() {
  return savedMcpMode !== undefined && savedMcpMode !== mcpMode.value;
}
function updateSettingsActions() {
  const saving = settingsClose.disabled;
  mcpMode.disabled = saving || savedMcpMode === undefined;
  mcpSave.disabled = saving || !mcpModeChanged();
  settingsSave.disabled = saving || settingsName.readOnly || mcpModeChanged();
}
async function loadMcpMode(signal: AbortSignal) {
  savedMcpMode = undefined;
  mcpMode.value = 'confirm';
  mcpRequests.hidden = true;
  mcpFeedback.textContent = 'Loading MCP mode…';
  mcpError.textContent = '';
  updateSettingsActions();
  try {
    const response = await fetch('/api/settings/mcp', { signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]) });
    if (!response.ok) throw new Error();
    const body = await response.json();
    if (signal.aborted) return;
    if (body.available === false) {
      mcpFeedback.textContent = 'Changing MCP mode requires database migration 075.';
      return;
    }
    if (!['confirm', 'permit', 'deny'].includes(body.mode)) throw new Error();
    mcpMode.value = savedMcpMode = body.mode;
    mcpRequests.hidden = false;
    mcpFeedback.textContent = '';
    updateSettingsActions();
  } catch {
    if (signal.aborted) return;
    mcpMode.selectedIndex = -1;
    mcpFeedback.textContent = '';
    mcpError.textContent = 'Could not load MCP mode. Reopen Settings to retry.';
  }
}
mcpMode.addEventListener('change', () => {
  mcpError.textContent = '';
  mcpFeedback.textContent = mcpModeChanged() ? 'Save MCP mode separately or restore the previous selection.' : '';
  updateSettingsActions();
});
mcpForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (mcpSave.disabled) return;
  const mode = mcpMode.value;
  settingsClose.disabled = true;
  updateSettingsActions();
  mcpError.textContent = '';
  mcpFeedback.textContent = 'Saving MCP mode…';
  try {
    const response = await fetch('/api/settings/mcp', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode }),
      signal: AbortSignal.timeout(10_000),
    });
    const body = await response.json();
    if (!response.ok) {
      mcpFeedback.textContent = '';
      mcpError.textContent = body.error || 'Could not save MCP mode. Try again.';
      return;
    }
    if (body.mode !== mode) throw new Error();
    savedMcpMode = mode;
    mcpFeedback.textContent = 'MCP mode saved.';
  } catch {
    savedMcpMode = undefined;
    mcpMode.selectedIndex = -1;
    mcpFeedback.textContent = '';
    mcpError.textContent = 'Could not verify the saved MCP mode. Reopen Settings to check it.';
  } finally {
    settingsClose.disabled = false;
    updateSettingsActions();
  }
});

let noticeTimer: number | undefined;
let settingsLoad: AbortController | undefined;
document.querySelector('#settings-open')!.addEventListener('click', async () => {
  settingsLoad?.abort();
  const load = settingsLoad = new AbortController();
  settingsName.value = caption.textContent!;
  settingsName.readOnly = true;
  settingsReserveLabel.hidden = settingsReserve.disabled = true;
  settingsError.textContent = '';
  void loadMcpMode(load.signal);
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
    settingsName.readOnly = false;
    updateSettingsActions();
  } catch {
    if (!load.signal.aborted) settingsError.textContent = 'Could not load instance settings. Reopen Settings to retry.';
  }
});
settingsClose.addEventListener('click', () => settings.close());
settings.addEventListener('close', () => { if (!settings.open) { settingsLoad?.abort(); quotaDraft.cancel(); } });
settings.addEventListener('cancel', (event) => {
  const dirty = mcpModeChanged() || (!settingsName.readOnly && (settingsName.value !== settingsName.defaultValue ||
    (!settingsReserve.disabled && settingsReserve.value !== settingsReserve.defaultValue) || quotaDraft.dirty()));
  if (settingsClose.disabled || (dirty && !window.confirm('Discard unsaved General Settings?'))) event.preventDefault();
});
function showSettingsSuccess() {
  const notice = document.querySelector<HTMLElement>('#settings-feedback')!;
  notice.textContent = 'General Settings saved.';
  window.clearTimeout(noticeTimer);
  noticeTimer = window.setTimeout(() => { notice.textContent = ''; }, 4500);
}
settingsForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (settingsSave.disabled) return;
  const fields: { instance_name?: string; weekly_reserve_percent?: number } = {};
  if (settingsName.value !== settingsName.defaultValue) fields.instance_name = settingsName.value;
  if (!settingsReserve.disabled && settingsReserve.value !== settingsReserve.defaultValue)
    fields.weekly_reserve_percent = settingsReserve.valueAsNumber;
  if (Object.keys(fields).length === 0) {
    if (quotaDraft.dirty()) showSettingsSuccess();
    quotaDraft.save();
    settings.close();
    return;
  }
  const quotaSource = settings.querySelector<HTMLSelectElement>('#quota-source')!;
  quotaSource.disabled = settingsName.readOnly = settingsReserve.readOnly = settingsClose.disabled = true;
  updateSettingsActions();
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
    quotaDraft.save();
    caption.textContent = document.title = body.instance_name;
    showSettingsSuccess();
    settings.close();
  } catch {
    settingsError.textContent = 'Could not save instance settings. Try again.';
  } finally {
    quotaSource.disabled = settingsName.readOnly = settingsReserve.readOnly = settingsClose.disabled = false;
    updateSettingsActions();
  }
});

const installation = document.querySelector<HTMLElement>('#installation')!;
const details = document.querySelector<HTMLElement>('#details')!;
const status = document.querySelector<HTMLElement>('.dapp-statusbar')!;
const severity = status.dataset.severity as StatusSeverity;
let message = status.querySelector<HTMLElement>('[data-dapp-status-message]')!.textContent!;

const shell = new AppShell({ locale: 'en-GB' }).mount('.dapp-shell');
shell.status.set({ severity, message });
const quotaDraft = mountQuota();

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

function wireTabs(buttons: HTMLButtonElement[], activate: (tab: HTMLButtonElement) => void) {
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
}
const projectSettings = document.querySelector<HTMLDialogElement>('#project-settings')!;
const projectHeading = document.querySelector<HTMLElement>('#project-settings-heading')!;
const settingsTabs = [...projectSettings.querySelectorAll<HTMLButtonElement>('#project-tabs > button')];
const projectTab = projectSettings.querySelector<HTMLButtonElement>('#projects-tab')!;
const agentsTab = projectSettings.querySelector<HTMLButtonElement>('#agents-tab')!;
function activePanel() {
  return projectSettings.querySelector<HTMLElement>(':scope > [role=tabpanel]:not([hidden])');
}

function leaveSettings(ask: boolean) {
  const panel = activePanel();
  if (!panel) return true;
  if (panel.querySelector('[data-saving]')) return false;
  const drafts = panel.querySelectorAll<HTMLElement>('[data-dirty]');
  if (drafts.length && ask && !window.confirm('Discard unsaved changes in ' +
      document.getElementById(panel.getAttribute('aria-labelledby')!)!.textContent + '?')) return false;
  for (const draft of drafts) {
    draft.dispatchEvent(new Event('discard'));
    delete draft.dataset.dirty;
  }
  return true;
}
function chooseSettings(button: HTMLButtonElement) {
  if (button.getAttribute('aria-selected') === 'true') return;
  if (!leaveSettings(true)) {
    settingsTabs.find(tab => tab.getAttribute('aria-selected') === 'true')?.focus();
    return;
  }
  for (const tab of settingsTabs) {
    const active = tab === button;
    tab.setAttribute('aria-selected', String(active));
    tab.tabIndex = active ? 0 : -1;
    const panel = document.getElementById(tab.getAttribute('aria-controls')!)!;
    panel.hidden = panel.inert = !active;
  }
}
wireTabs(settingsTabs, chooseSettings);
function openSettings(tab = projectTab) {
  if (!projectSettings.open) projectSettings.showModal();
  chooseSettings(tab);
  tab.focus();
}
document.querySelector('#project-settings-open')!.addEventListener('click', () => openSettings());
document.querySelector('#project-settings-close')!.addEventListener('click', () => {
  if (leaveSettings(true)) projectSettings.close();
});
projectSettings.addEventListener('cancel', event => {
  if (event.target === projectSettings && !leaveSettings(true)) event.preventDefault();
});
projectSettings.addEventListener('close', () => {
  if (projectSettings.open) return;
  for (const tab of settingsTabs) {
    tab.setAttribute('aria-selected', 'false');
    document.getElementById(tab.getAttribute('aria-controls')!)!.hidden = true;
  }
});
const selectWorkspaceProject = mountWorkspaces();
mountAgents(agentsTab);
const selectBacklogProject = mountBacklog();
const selectContextProject = mountContexts();
const selectRoadmapProject = mountRoadmap();
for (const host of document.querySelectorAll<HTMLElement>('[data-detail]')) detailView(host.dataset.detail!, host);
const pages = document.querySelector<HTMLSelectElement>('#pages')!;
let selectedProject: Project | undefined;
function openHealth() {
  document.querySelector<HTMLButtonElement>('#settings-open')!.click();
  document.querySelector<HTMLSelectElement>('#health-scope')!.focus();
}
const selectHealthProject = mountHealth(openHealth);
const openProject = mountProjects((project, target) => {
  selectedProject = project;
  projectHeading.dataset.project = project?.name ?? '';
  projectHeading.title = projectHeading.textContent = project ? 'Project Settings · ' + project.name : 'Project Settings';
  document.getElementById('workflow-settings')!.hidden = !project;
  document.getElementById('workflow-empty')!.hidden = !!project;
  document.getElementById('project-versions')!.hidden = !project;
  selectHealthProject(pages.value === 'projects' ? project : undefined);
  selectWorkspaceProject(project);
  selectBacklogProject(project);
  selectContextProject(project);
  selectRoadmapProject(project, target);
});

// Keep form ownership and native validation when the submit control is in the fixed footer.
for (const [tab, editorId, statusId] of [
  ['projects', 'project-form', 'project-message'], ['workspaces', 'workspace-form', 'workspace-message'],
  ['context', 'context-form', 'context-message'], ['backlog', 'backlog-form', 'backlog-message'],
  ['workflow', 'workflow-settings', 'workflow-feedback'], ['ai', 'project-ai-form', 'project-ai-save-state'],
  ['agents', 'agent-form', 'agent-create-message'],
]) {
  const panel = document.getElementById(tab + '-panel')!;
  const editor = document.getElementById(editorId)!;
  const body = document.createElement('div');
  body.className = 'dialog-body';
  body.append(...panel.childNodes);
  const footer = document.createElement('div');
  footer.className = 'dialog-footer';
  const save = editor.querySelector<HTMLButtonElement>(tab === 'workflow' ? '#workflow-save-settings' : 'button[type=submit]')!;
  if (editor instanceof HTMLFormElement) save.setAttribute('form', editorId);
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.onclick = () => { if (leaveSettings(false)) projectSettings.close(); };
  const notices = document.createElement('div');
  notices.append(body.querySelector('#' + statusId)!);
  if (tab === 'workflow') notices.append(body.querySelector('#workflow-error')!);
  footer.append(notices, save, cancel);
  panel.append(body, footer);
  const update = () => {
    const saving = !!body.querySelector('[data-saving]');
    save.classList.toggle('no-editor', editor.hidden);
    cancel.disabled = saving;
    cancel.textContent = editor.hidden || save.hidden ? 'Close' : 'Cancel';
    if (editor instanceof HTMLFormElement) save.disabled = saving || !!editor.querySelector('fieldset:disabled');
    if (!panel.hidden) {
      projectSettings.querySelector<HTMLButtonElement>('#project-settings-close')!.disabled = saving;
      document.getElementById('project-tabs')!.inert = saving;
    }
  };
  new MutationObserver(update).observe(panel, { subtree: true, attributes: true, attributeFilter: ['hidden','data-saving'] });
  new MutationObserver(update).observe(body, { subtree: true, attributes: true, attributeFilter: ['disabled'] });
  update();
  editor.addEventListener('input', event => {
    if ((event.target as Element).closest('dialog') === projectSettings && (event.target as Element).id !== 'backlog-history') editor.dataset.dirty = 'true';
  });
}

// Keep titles and final actions outside the scrolling region, including nested forms.
for (const dialog of document.querySelectorAll<HTMLDialogElement>('dialog:not(.detail-view, #settings-dialog, #project-settings)')) {
  const root = dialog.querySelector<HTMLElement>(':scope > form:only-child') ?? dialog;
  const heading = root.querySelector<HTMLElement>(':scope > h2, :scope > h3')!;
  const body = document.createElement('div');
  body.className = 'dialog-body';
  const footer = document.createElement('div');
  footer.className = 'dialog-footer';
  const actions = root.querySelector<HTMLElement>(':scope > .project-actions, :scope > form[method=dialog], :scope > #project-import-form > .project-actions');
  if (actions?.parentElement instanceof HTMLFormElement && actions.parentElement !== root) {
    for (const button of actions.querySelectorAll('button')) button.setAttribute('form', actions.parentElement.id);
  }
  if (actions) footer.append(actions);
  else {
    for (const action of root.querySelectorAll<HTMLButtonElement>('#helper-start, #job-close, #planning-review-run, #planning-review-close')) {
      if (action.form) action.setAttribute('form', action.form.id);
      footer.append(action);
    }
  }
  body.append(...root.childNodes);
  root.append(heading, body, footer);
}

const showDashboard = mountDashboard(async (id, signal, target) => {
  await openProject(id, signal, target);
  navigate('projects');
  if (!target) openSettings();
});

function navigate(page: string) {
  if (page === 'agents' || page === 'health') {
    pages.value = shell.workspace.hidden ? 'dashboard' : 'projects';
    if (page === 'agents') openSettings(agentsTab);
    else {
      const scope = document.querySelector<HTMLSelectElement>('#health-scope')!;
      scope.value = 'global';
      scope.dispatchEvent(new Event('change'));
      openHealth();
    }
    return;
  }
  pages.value = page;
  shell.workspace.hidden = page === 'dashboard';
  showDashboard(page === 'dashboard');
  selectHealthProject(page === 'projects' ? selectedProject : undefined);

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
    if (response.status === 401) {
      message = 'Session expired. Sign in again to check the installation.';
      shell.status.set({ severity: 'warning', message });
      return;
    }
    if (![200, 503].includes(response.status)) throw new Error();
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
    const tooltip = [installationBuild?.commit, installationBuild?.tree && 'Tree ' + installationBuild.tree,
      installationBuild?.builtAt, installationBuild?.installedCheckpoint]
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
    message = 'Installation unreachable. Retrying status check…';
    shell.status.set({ severity: 'error', message });
    headerBuild.textContent = 'Version unavailable';
    headerBuild.removeAttribute('title');
    buildId.hidden = true;
    buildId.textContent = '';
    buildId.removeAttribute('title');
  }
  window.setTimeout(pollStatus, 5000);
}
window.setTimeout(pollStatus, 5000);
