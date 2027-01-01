import { mountDevelopment, runUsageLabel } from './development-ui.mjs';
import { mountRoadmapPlanner } from './roadmap-planner-ui.mjs';
import type { DashboardTarget } from './dashboard.js';
import { definitionView } from './definition-markdown.mjs';
import { detailView, feedback, pendingFeedback } from './feedback.mjs';
import type { ProductRelease } from './product-releases.js';
import type { Acceptance } from './acceptance.js';
import { jobStatusLabel, paintJobStatus, visualJobStatus } from './job-grid.mjs';
import { mountJobs } from './jobs-ui.mjs';
import type { Project } from './projects.js';
import type { Checkpoint, CheckpointStatus, CodeTreeJob, Milestone, ProductVersion, Progress, RevisionSummary, RoadmapBranch } from './roadmap.js';
import { readPreference, writePreference } from './ui-storage.mjs';

type Selection =
  | { kind: 'milestone'; id?: string }
  | { kind: 'checkpoint'; milestoneId: string; id?: string };

const definitionLabels = {
  goal: 'Goal',
  initial_situation: 'Initial situation',
  scope: 'Scope',
  out_of_scope: 'Out of scope',
  expected_result: 'Expected result',
  acceptance_criteria: 'Acceptance criteria',
  practical_test: 'Practical test',
  review_instructions: 'Review instructions (optional)',
  advisory_visual_review: 'Advisory visual review question (optional)',
} as const;
const compactFields = {
  goal: { label: 'Requirement', key: 'requirement' },
  practical_test: { label: 'Test instruction', key: 'test_instruction' },
} as const;

// Textareas normalize CRLF on assignment. Preserve unedited source text when saving.
const editorText = (source?: string | null) => (source ?? '').replace(/\r\n?/g, '\n');

const statusLabels: Record<CheckpointStatus, string> = {
  concept: 'Planned',
  in_progress: 'In Progress',
  provisional: 'Provisional',
  accepted: 'Accepted',
};

const percent = new Intl.NumberFormat('en-GB', { style: 'percent' });
function formatPercent({ accepted, total }: Progress): string {
  return percent.format(total ? accepted / total : 0);
}

function formatProgress(progress: Progress): string {
  return `${formatPercent(progress)} (${progress.accepted}/${progress.total})`;
}

export function mountRoadmap() {
  const sidebar = document.querySelector<HTMLElement>('#roadmap-sidebar')!;
  const sidebarViewport = sidebar.closest<HTMLElement>('.dpl-panel__content')!;
  const tree = document.querySelector<HTMLUListElement>('#roadmap-tree')!;
  const createMilestone = document.querySelector<HTMLButtonElement>('#milestone-new')!;
  const progress = document.getElementById('progress-count')!;

  const workflowError = document.getElementById('workflow-error')!;
  let milestoneRun: string | null = null;
  let developmentScroll = 0;
  const development = mountDevelopment(document.getElementById('development-panel')!, openMilestoneJob, setRun);
  function setRun(run: string | null) {
    if (!current || selection?.kind !== 'milestone') return;
    milestoneRun = run;
    jobsTab.hidden = !run;
    if (jobsTab.getAttribute('aria-selected') === 'true') {
      if (run) jobs.select(current, { run });
      else activateTab(developmentTab);
    }
  }
  function openMilestoneJob(run: string, id: string) {
    if (!current || selection?.kind !== 'milestone' || !record) return;
    // Keep the plan and unsent instructions mounted while inspecting output.
    setRun(run);
    activateTab(jobsTab);
    jobs.open(id);
    jobsPanel.querySelector<HTMLButtonElement>('#job-output-tab')!.click();
    jobsTab.focus({ preventScroll: true });
  }
  const protection = document.querySelector<HTMLElement>('#weekly-protection')!;
  const source = document.querySelector<HTMLSelectElement>('#weekly-source')!;
  const quotaStatus = document.querySelector<HTMLElement>('#weekly-status')!;
  type Guard = { routing?: boolean; source: string | null; sources: { id: string; name: string; hostname: string }[];
    measurement: ReturnType<typeof import('./quota.js').weeklyReserve> | null; pause: string | null };
  let sourceOptions = '';
  function renderProtection(guard?: Guard) {
    protection.hidden = !guard;
    if (!guard) return;
    const draft = source.value;
    const options = guard.sources.map(s => [s.name + ' · ' + s.hostname, s.id]);
    if (guard.source && !options.some(([, id]) => id === guard.source)) options.push(['Unavailable source', guard.source]);
    const key = JSON.stringify(options);
    if (key !== sourceOptions) {
      source.replaceChildren(new Option('Off', ''), ...options.map(([name, id]) => new Option(name, id)));
      sourceOptions = key;
    }
    savedSource = guard.source ?? '';
    if (workflowEditor.dataset.dirty && draft && !options.some(([, id]) => id === draft))
      source.add(new Option('Unavailable source', draft));
    source.value = workflowEditor.dataset.dirty ? draft : savedSource;
    source.disabled = locked || !!guard.routing;
    const m = guard.measurement;
    const fmt = (n: number) => n.toLocaleString(undefined, { maximumFractionDigits: 2 });
    const details = [];
    if (guard.routing) details.push('Provider policy active · See Project AI defaults for each role and quota.');
    if (guard.pause) details.push('Auto-Workflow paused · ' + guard.pause);
    if (m) {
      if (m.remaining === null || m.difference === null) {
        details.push('Weekly quota unknown · fixed reserve ' + fmt(m.reserve) + '%');
      } else {
        const difference = m.difference;
        const direction = difference > 0 ? 'above' : 'below';
        const delta = difference === 0 ? '0 pp'
          : (Math.abs(difference) < 0.01 ? '<' + fmt(0.01) : fmt(Math.abs(difference))) + ' pp ' + direction;
        details.push(fmt(m.remaining) + '% left · fixed reserve ' + fmt(m.reserve) + '% · difference ' + delta);
      }
      if (m.reason && m.reason !== guard.pause) details.push(m.reason);
    }
    quotaStatus.textContent = details.join(' · ');
  }
  const budget = document.querySelector<HTMLElement>('#token-budget')!;
  const usageData = document.querySelector<HTMLElement>('#usage-data')!;
  const usageMessage = document.querySelector<HTMLElement>('#usage-message')!;
  const download = document.querySelector<HTMLButtonElement>('#usage-export')!;
  const refreshStats = document.querySelector<HTMLButtonElement>('#usage-refresh')!;
  let usageRequest = 0;
  async function showUsage(change?: { milestone: string | null; limit: number | null }) {
    const project = current;
    if (!project || !budget.querySelector('dialog')?.open) return;
    const token = ++usageRequest;
    usageMessage.textContent = change ? 'Saving…' : 'Loading…';
    usageData.replaceChildren();
    refreshStats.disabled = download.disabled = true;
    try {
      if (change) {
        await request(project, '/usage', { method: 'PUT', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(change) });
        if (usageRequest !== token) return;
        await syncWorkflow(project);
      }
      const report = await request<Awaited<ReturnType<typeof import('./usage.js').usageReport>>>(project, '/usage');
      if (usageRequest !== token) return;
      const stats = report.project;
      const line = (text: string) => {
        const p = document.createElement('p');
        p.textContent = text;
        usageData.append(p);
      };
      usageMessage.textContent = (change ? 'Saved · ' : '') + new Date(report.at).toLocaleString();
      line('Known tokens ' + (stats.known ?? 'unknown') + ' · ' + stats.incomplete + ' incomplete jobs');
      line('Measured for jobs ' + (stats.measured_known ?? 'unknown') +
        ' · Session-only growth ' + (stats.session_only_known ?? 'unknown') +
        ' · Measurement gaps ' + stats.measurement_gaps + '. Raw tokens do not measure weekly quota.');
      line(['input_tokens', 'cached_input_tokens', 'output_tokens', 'reasoning_output_tokens', 'cache_write_input_tokens']
        .map(k => k.replaceAll('_', ' ') + ' ' + (stats.tokens[k] ?? 'unknown') +
          (stats.unallocated[k] ? ' (' + stats.unallocated[k] + ' without exact job allocation)' : '') +
          (stats.samples[k] && stats.samples[k] < stats.jobs ? ' (' + stats.samples[k] + '/' + stats.jobs + ' jobs)' : '')).join(' · '));
      line(stats.code + ' CODE incl. ' + stats.children + ' children · ' + stats.reviews + ' REVIEW · First pass ' +
        (stats.first_pass_rate === null ? 'unknown' : percent.format(stats.first_pass_rate)) +
        ' · Manual criteria ' + stats.manual_decisions + ' · Manual starts ' + stats.manual_starts);
      for (const run of report.milestone_runs ?? []) {
        const milestone = report.scopes.find(scope => scope.milestone === run.milestone);
        const version = versions.find(version => version.id === run.product_version);
        line([milestone && 'M' + milestone.number, version && 'Version ' + version.version,
          'Run ' + run.milestone_run_id, runUsageLabel(run)].filter(Boolean).join(' · '));
      }
      const breakdown = detailView('Checkpoints and profiles');
      const evidenceLabels = { observed: 'Observed', resolved: 'Resolved', mixed: 'Mixed', partial: 'Partial', unknown: 'Unknown' };
      for (const item of [...report.checkpoint_versions, ...report.profiles]) {
        const name = 'checkpoint' in item
          ? 'M' + item.milestone_number + '.' + item.checkpoint_number + ' · Version ' + item.version + ' · ' +
            statusLabels[item.status as keyof typeof statusLabels]
          : [evidenceLabels[item.evidence], item.model, item.reasoning_effort, item.strategy].filter(Boolean).join(' · ');
        const detailCounters = Object.entries(item.tokens)
          .filter(([key]) => !['input_tokens', 'output_tokens', 'cached_input_tokens', 'total_tokens'].includes(key))
          .map(([key, value]) => ' · ' + key.replaceAll('_', ' ') + ' ' + value).join('');
        const row = document.createElement('p');
        row.textContent = name + ' · ' + (item.known ?? 'unknown') + ' measured tokens · ' +
          item.code + ' CODE incl. ' + item.children + ' children · ' + item.reviews + ' REVIEW · ' +
          item.retries + ' retries · ' + item.jobs + ' jobs · ' +
          (item.duration_ms === null ? 'unknown duration' : Math.round(item.duration_ms / 1000) + ' s') +
          (item.timed < item.jobs ? ' (' + item.timed + '/' + item.jobs + ' jobs timed)' : '') +
          ' · input ' + (item.tokens.input_tokens ?? 'unknown') + ' · output ' + (item.tokens.output_tokens ?? 'unknown') +
          ' · cached input ' + (item.tokens.cached_input_tokens ?? 'unknown') +
          (item.cache.samples ? ' · ' + item.cache.cached + ' cached / ' + item.cache.uncached +
            ' uncached input (' + item.cache.samples + '/' + item.jobs + ' paired)' : '') +
          detailCounters +
          (item.incomplete ? ' · partial (' + item.incomplete + ' incomplete jobs)' : '') +
          (item.measurement_gaps ? ' · measurement gaps ' + item.measurement_gaps : '');
        breakdown.body.append(row);
      }
      usageData.append(breakdown.host);
      for (const scope of report.scopes) {
        const name = scope.milestone ? 'M' + scope.number : 'Project';
        const form = document.createElement('form');
        form.className = 'project-controls';
        const label = document.createElement('label');
        label.textContent = name + ' · ' + (scope.used ?? 'unknown') + ' used' + (scope.reached ? ' · Target reached' : '') +
          (scope.history_lost ? ' · Token history incomplete' : '');
        const input = document.createElement('input');
        input.type = 'number';
        input.min = '1';
        input.max = String(Number.MAX_SAFE_INTEGER);
        input.placeholder = 'No target';
        input.setAttribute('aria-label', name + ' token target');
        input.value = scope.limit?.toString() ?? '';
        const save = document.createElement('button');
        save.textContent = 'Save ' + name + ' target';
        input.disabled = save.disabled = locked;
        label.append(input);
        form.append(label, save);
        form.onsubmit = event => {
          event.preventDefault();
          if (!locked && current === project) void showUsage({ milestone: scope.milestone, limit: input.valueAsNumber || null });
        };
        usageData.append(form);
      }
      for (const event of report.budget_history.slice().reverse()) {
        if (event.event === 'stop') for (const scope of event.scopes) {
          line(new Date(event.at).toLocaleString() + ' · Historical Auto-Workflow stop · ' +
            (scope.milestone ? 'M' + scope.number : 'Project') + ' ' + (scope.used ?? 'unknown') + ' / ' + scope.limit +
            (scope.history_lost ? ' · Token history incomplete' : ''));
        }
      }
      download.disabled = false;
      download.onclick = () => {
        const link = document.createElement('a');
        link.href = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }));
        link.download = 'usage-' + project.id + '.json';
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 1000);
      };
    } catch (error) {
      if (token === usageRequest) usageMessage.textContent = (error as Error).message;
    } finally {
      if (token === usageRequest) refreshStats.disabled = false;
    }
  }
  budget.addEventListener('click', event => {
    if ((event.target as Element).parentElement === budget) void showUsage();
  });
  refreshStats.onclick = () => void showUsage();
  const workflowEditor = document.getElementById('workflow-settings')!;
  const saveWorkflow = document.querySelector<HTMLButtonElement>('#workflow-save-settings')!;
  const workflowNotice = document.getElementById('workflow-feedback')!;

  let savedSource = '';
  let workflowRequest = 0;
  workflowEditor.addEventListener('discard', () => {
    source.value = savedSource;
    workflowNotice.textContent = '';
  });
  async function syncWorkflow(project: Project) {
    const owner = ++workflowRequest;
    try {
      const result = await request<{quota?: Guard; metering?: boolean}>(project, '/auto-workflow',
        { signal: AbortSignal.timeout(4500) });
      if (owner !== workflowRequest) return;
      renderProtection(result.quota);
      budget.hidden = !result.metering;
      workflowError.textContent = '';
      saveWorkflow.disabled = saveWorkflow.hidden = !result.quota || source.disabled;
    } catch (error) {
      if (owner !== workflowRequest) return;
      saveWorkflow.disabled = source.disabled = true;
      workflowError.textContent = (error as Error).message;
    }
  }
  saveWorkflow.onclick = async () => {
    const project = current;
    if (!project || locked || source.disabled || saveWorkflow.disabled) return;
    const owner = ++workflowRequest;
    workflowEditor.dataset.saving = 'true';
    saveWorkflow.disabled = workflowEditor.inert = true;
    feedback(workflowNotice, 'Saving…');
    try {
      await request(project, '/auto-workflow', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ quota_source: source.value || null }), signal: AbortSignal.timeout(10000),
      });
      if (owner !== workflowRequest) return;
      savedSource = source.value;
      delete workflowEditor.dataset.dirty;
      feedback(workflowNotice, 'Quota source saved.');
    } catch (error) {
      if (owner === workflowRequest) feedback(workflowNotice, (error as Error).message, true);
    } finally {
      if (owner === workflowRequest) {
        saveWorkflow.disabled = workflowEditor.inert = false;
        delete workflowEditor.dataset.saving;
        void syncWorkflow(project);
      }
    }
  };
  const treeMessage = document.querySelector<HTMLElement>('#roadmap-tree-message')!;
  const retry = document.querySelector<HTMLButtonElement>('#roadmap-retry')!;
  const panel = document.querySelector<HTMLElement>('#roadmap-panel')!;
  const content = panel.querySelector<HTMLElement>('#roadmap-content')!;
  const heading = panel.querySelector<HTMLElement>('#roadmap-heading')!;
  const metadata = panel.querySelector<HTMLElement>('#roadmap-revision-label')!;
  const revisionMessage = panel.querySelector<HTMLElement>('#checkpoint-refresh-message')!;
  const filter = document.querySelector<HTMLSelectElement>('#roadmap-version')!;
  const view = document.querySelector<HTMLSelectElement>('#roadmap-view')!;
  const newVersion = document.querySelector<HTMLButtonElement>('#product-version-new')!;
  const versionForm = document.querySelector<HTMLFormElement>('#product-version-form')!;
  const versionName = versionForm.querySelector<HTMLInputElement>('#version-name')!;
  const versionMessage = document.querySelector<HTMLElement>('#product-version-message')!;
  const productRelease = document.querySelector<HTMLElement>('#product-release')!;
  const productReleaseStatus = document.querySelector<HTMLElement>('#product-release-status')!;
  const productReleaseAction = document.querySelector<HTMLButtonElement>('#product-release-action')!;
  const productReleaseNotes = document.querySelector<HTMLElement>('#product-release-notes')!;
  const mode = panel.querySelector<HTMLElement>('#roadmap-mode')!;
  const message = panel.querySelector<HTMLElement>('#roadmap-message')!;
  const form = panel.querySelector<HTMLFormElement>('#roadmap-form')!;
  const detailsTab = form.querySelector<HTMLButtonElement>('#definition-tab')!;
  const developmentTab = form.querySelector<HTMLButtonElement>('#development-tab')!;
  const details = form.querySelector<HTMLFieldSetElement>('#definition-panel')!;
  const jobsTab = form.querySelector<HTMLButtonElement>('#jobs-tab')!;
  const jobsPanel = form.querySelector<HTMLElement>('#jobs-panel')!;
  const jobs = mountJobs(jobsPanel, () => {
    updateCodeTree();
  });
  const actions = form.querySelector<HTMLElement>('#roadmap-actions')!;
  const historyTab = form.querySelector<HTMLButtonElement>('#history-tab')!;
  const history = form.querySelector<HTMLElement>('#history-panel')!;
  const historyPicker = form.querySelector<HTMLSelectElement>('#history-revision')!;
  const historyOpen = form.querySelector<HTMLButtonElement>('#history-open')!;
  const historyCurrent = form.querySelector<HTMLButtonElement>('#history-current')!;
  const historyMessage = form.querySelector<HTMLElement>('#history-message')!;
  const addCheckpointVersion = form.querySelector<HTMLButtonElement>('#checkpoint-version-new')!;
  const checkpointFields = form.querySelector<HTMLElement>('#checkpoint-fields')!;
  const draftVersion = form.querySelector<HTMLSelectElement>('#checkpoint-product-version')!;
  const draftVersionLabel = form.querySelector<HTMLLabelElement>('#checkpoint-product-version-label')!;
  const milestoneFields = form.querySelector<HTMLElement>('#milestone-fields')!;
  const number = form.querySelector<HTMLInputElement>('#roadmap-number')!;
  const numberHint = form.querySelector<HTMLElement>('#roadmap-number-hint')!;
  const title = form.querySelector<HTMLInputElement>('#roadmap-title')!;
  const description = form.querySelector<HTMLTextAreaElement>('#milestone-description')!;
  const save = form.querySelector<HTMLButtonElement>('#roadmap-save')!;
  const move = form.querySelector<HTMLButtonElement>('#roadmap-move')!;
  const moveDialog = panel.querySelector<HTMLDialogElement>('#roadmap-move-dialog')!;
  const moveForm = moveDialog.querySelector<HTMLFormElement>('form')!;
  const moveProject = moveForm.querySelector<HTMLSelectElement>('#roadmap-move-project')!;
  const moveVersion = moveForm.querySelector<HTMLSelectElement>('#roadmap-move-version')!;
  const moveMilestone = moveForm.querySelector<HTMLSelectElement>('#roadmap-move-milestone')!;
  const movePreview = moveForm.querySelector<HTMLElement>('#roadmap-move-preview')!;
  const moveError = moveForm.querySelector<HTMLElement>('#roadmap-move-error')!;
  const moveCancel = moveForm.querySelector<HTMLButtonElement>('#roadmap-move-cancel')!;
  const moveConfirm = moveForm.querySelector<HTMLButtonElement>('#roadmap-move-confirm')!;
  let canMove = false;
  let movePending = false;
  let moveEpoch = 0;
  let moveToken: string | undefined;
  type MovePreview = { source: string; target: string; version: string; before: string; after: string;
    checkpoints: { number: number; title: string }[] };
  const productReleaseError = document.querySelector<HTMLElement>('#product-release-error')!;
  const addCheckpoint = form.querySelector<HTMLButtonElement>('#checkpoint-new')!;

  const definitionControls = (Object.keys(definitionLabels) as (keyof typeof definitionLabels)[])
    .map(key => {
      const compact = key === 'goal' || key === 'practical_test' ? compactFields[key] : undefined;
      const group = document.createElement('div');
      const field = document.createElement('textarea');
      field.id = 'checkpoint-' + key;
      field.rows = 3;
      field.spellcheck = false;
      const caption = document.createElement('label');
      caption.htmlFor = field.id;
      group.append(caption, field);
      if (key === 'advisory_visual_review') {
        const help = document.createElement('small');
        help.id = field.id + '-help';
        help.textContent = 'Enter a question to request advisory feedback on subjective appearance. Put mandatory checks in Acceptance criteria.';
        field.setAttribute('aria-describedby', help.id);
        group.append(help);
      }
      checkpointFields.append(group);
      return { key, field, compact, group, caption };
    });
  const definitionViews = [description, ...definitionControls.map(({ field }) => field)].map(definitionView);
  let collapsed = new Set<string>();
  let current: Project | undefined;
  let branches: RoadmapBranch[] = [];
  let selection: Selection | undefined;
  let record: Milestone | Checkpoint | undefined;
  let versions: ProductVersion[] = [];
  let versionId = '';
  let changesOnly = false;
  let releaseTimer: ReturnType<typeof setTimeout> | undefined;
  let releaseSubmitting = false;
  let releaseFocus = '';
  let historicalRevision = '';
  let loaded = false;
  let generation = 0;
  let openingItemPath = '';
  let failedItemPath = '';
  let locked = true;
  let busy = false;
  let roadmapRefresh: AbortController | undefined;
  const codeLists = new Map<string, { list: HTMLUListElement; toggle: HTMLButtonElement; item: Selection }>();

  const planner = mountRoadmapPlanner(
    () => current && loaded && !busy ? { project: current, branches, versionId, selection } : undefined,
    request,
    (milestone, checkpoint, revision) => void select(checkpoint
      ? { kind: 'checkpoint', id: checkpoint, milestoneId: milestone }
      : { kind: 'milestone', id: milestone }, '', revision),
  );

  const tooltip = document.createElement('div');
  tooltip.className = 'roadmap-tooltip';
  tooltip.popover = 'manual';
  tooltip.setAttribute('aria-hidden', 'true');
  document.body.append(tooltip);
  let tooltipEntry: HTMLButtonElement | undefined;
  let hoverTimer: number | undefined;

  function showTooltip(entry: HTMLButtonElement): void {
    window.clearTimeout(hoverTimer);
    tooltipEntry = entry;
    tooltip.textContent = entry.dataset.statusTooltip ?? entry.getAttribute('aria-label');
    tooltip.showPopover();
    positionTooltip(entry.getBoundingClientRect());
  }

  function positionTooltip(anchor: DOMRect): void {
    const { width, height } = tooltip.getBoundingClientRect();
    tooltip.style.left = Math.max(4, Math.min(anchor.left, window.innerWidth - width - 4)) + 'px';
    tooltip.style.top = Math.max(4, anchor.bottom + height <= window.innerHeight - 4 ? anchor.bottom : anchor.top - height) + 'px';
  }

  function hideTooltip(): void {
    window.clearTimeout(hoverTimer);
    tooltipEntry = undefined;
    tooltip.hidePopover();
  }

  tree.addEventListener('pointerover', (event) => {
    const entry = (event.target as Element).closest<HTMLButtonElement>('.roadmap-entry');
    if (!entry || entry === tooltipEntry || entry.contains(event.relatedTarget as Node | null)) return;
    window.clearTimeout(hoverTimer);
    hoverTimer = window.setTimeout(() => {
      if (entry.matches(':hover')) showTooltip(entry);
    }, 300);
  });
  tree.addEventListener('pointerout', (event) => {
    const entry = (event.target as Element).closest<HTMLButtonElement>('.roadmap-entry');
    if (!entry || entry.contains(event.relatedTarget as Node | null)) return;
    window.clearTimeout(hoverTimer);
    if (entry === tooltipEntry && !entry.matches(':focus-visible')) hideTooltip();
  });
  tree.addEventListener('focusin', (event) => {
    const entry = event.target as HTMLButtonElement;
    if (entry.matches('.roadmap-entry:focus-visible')) showTooltip(entry);
  });
  tree.addEventListener('focusout', (event) => {
    if (event.target === tooltipEntry && !tooltipEntry.matches(':hover')) hideTooltip();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') hideTooltip();
  });
  function repositionTooltip(): void {
    if (!tooltipEntry) return;
    if (!tooltipEntry.matches(':focus-visible, :hover')) return hideTooltip();
    const anchor = tooltipEntry.getBoundingClientRect();
    const viewport = sidebarViewport.getBoundingClientRect();
    if (anchor.bottom > viewport.top && anchor.top < viewport.bottom) positionTooltip(anchor);
    else hideTooltip();
  }
  window.addEventListener('resize', repositionTooltip);
  sidebarViewport.addEventListener('scroll', repositionTooltip);

  const tabs = [developmentTab, detailsTab, jobsTab, historyTab];
  const layout = new ResizeObserver(() => {
    panel.toggleAttribute('data-scroll-actions', panel.clientHeight < 285 && panel.clientWidth < 560);
  });
  layout.observe(panel);
  function actionFeedback(text: string, error = false): void {
    feedback(message, text, error);
  }

  function activateTab(tab: HTMLButtonElement): void {
    if (developmentTab.getAttribute('aria-selected') === 'true') developmentScroll = content.scrollTop;
    for (const dialog of form.querySelectorAll<HTMLDialogElement>('dialog.detail-view[open]')) dialog.close();
    for (const button of tabs) {
      button.setAttribute('aria-selected', String(button === tab));
      button.tabIndex = button === tab ? 0 : -1;
      document.getElementById(button.getAttribute('aria-controls')!)!.hidden = button !== tab;
    }

    if (detailsTab.parentElement!.parentElement !== panel) panel.prepend(detailsTab.parentElement!, actions, message);
    detailsTab.parentElement!.hidden = form.hidden;
    actions.hidden = form.hidden || tab !== detailsTab;
    content.scrollTop = tab === developmentTab ? developmentScroll : 0;
    if (tab === developmentTab) void development.refresh();
    if (tab === jobsTab && milestoneRun) jobs.select(current, { run: milestoneRun });
    jobs.activate(tab === jobsTab);
  }

  for (const tab of tabs) {
    tab.addEventListener('click', () => openTabContent(tab));
    tab.addEventListener('keydown', (event) => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      const available = tabs.filter((button) => !button.hidden);
      const index = available.indexOf(tab);
      const offset = event.key === 'ArrowLeft' ? -1 : 1;
      const next = event.key === 'Home' ? available[0] : event.key === 'End' ? available.at(-1)!
        : available[(index + offset + available.length) % available.length];
      event.preventDefault();
      openTabContent(next);
      next.focus();
    });
  }

  function query(revisionId?: string): string {
    const params = new URLSearchParams();
    if (versionId) params.set('version', versionId);
    if (revisionId) params.set('revision', revisionId);
    return params.size ? '?' + params : '';
  }

  function treeQuery(): string {
    return query() + (changesOnly ? '&view=changes' : '');
  }

  function checkpointVersionTargets(checkpoint: Checkpoint): ProductVersion[] {
    const source = versions.find(version => version.id === checkpoint.project_version_id);
    if (!source || checkpoint.status === 'in_progress') return [];
    return versions.filter(version => !version.released_at && version.sequence_number > source.sequence_number &&
      (version.release_scope || version === versions.at(-1)));
  }

  function openTabContent(tab: HTMLButtonElement): void {
    activateTab(tab);
    if (tab === historyTab) void loadHistory();
  }

  async function loadHistory(): Promise<void> {
    const project = current;
    const item = selection;
    if (!project || !item?.id || item.kind !== 'checkpoint') return;
    const requestGeneration = generation;
    historyPicker.replaceChildren();
    historyOpen.disabled = true;
    pendingFeedback(historyMessage, 'Loading history…');

    const receipt = document.getElementById('history-receipt')!;
    receipt.replaceChildren();
    try {
      const entries = await request<RevisionSummary[]>(project, itemPath(item) + '/history' + query());
      if (requestGeneration !== generation) return;
      historyPicker.replaceChildren(...entries.map((entry) => new Option(
        `Version ${entry.version} · Revision ${entry.revision_number} · ${entry.discarded ? 'Discarded' : entry.latest_in_version ? statusLabels[entry.status] : 'Earlier revision'}`, entry.revision_id,
      )));
      if (historicalRevision) historyPicker.value = historicalRevision;
      historyOpen.disabled = false;
      feedback(historyMessage, '');

      if (record && 'revision_id' in record) {
        const revision = record.revision_id;
        const proof = await request<Acceptance | null>(project, itemPath(item) + '/acceptance' + query(revision));
        if (requestGeneration !== generation || !proof) return;
        const summary = document.createElement('summary');
        summary.textContent = 'Acceptance history · ' + proof.state + ' · ' + revision;
        const data = document.createElement('pre');
        data.textContent = JSON.stringify(proof, null, 2);
        receipt.replaceChildren(summary, data);
      }
    } catch (error) {
      if (requestGeneration === generation) feedback(historyMessage, (error as Error).message, true);
    }
  }

  function itemPath(item: Selection): string {
    if (item.kind === 'milestone') return '/milestones' + (item.id ? '/' + item.id : '');
    return '/milestones/' + item.milestoneId + '/checkpoints' + (item.id ? '/' + item.id : '');
  }

  async function request<T>(project: Pick<Project, 'id'>, path: string, init?: RequestInit): Promise<T> {
    const response = await fetch('/api/projects/' + project.id + path, init);
    if (response.status === 401) throw new Error('Your session expired. Reload the page to sign in.');
    if (response.headers.get('Content-Type')?.startsWith('application/json')) {
      const body = await response.json();
      if (response.ok) return body;
      if (typeof body.error === 'string') throw new Error(body.error);
    }
    // A proxy refusal has no JSON body. Name the status instead of a generic outage.
    if (response.status === 413) throw new Error('Roadmap request is too large for the HTTPS proxy (HTTP 413).');
    throw new Error('Roadmap is unavailable. Try again.');
  }

  function setBusy(value: boolean): void {
    busy = value;
    planner.updateAvailability();
    if (value) {
      roadmapRefresh?.abort();
      openingItemPath = '';
    }
    details.disabled = save.disabled = addCheckpoint.disabled = value;

    addCheckpointVersion.disabled = draftVersion.disabled = historyCurrent.disabled = move.disabled = value;
    filter.disabled = value || !loaded;
    view.disabled = filter.disabled || !versionId;
    newVersion.disabled = value || !loaded;
    createMilestone.disabled = value || !loaded;
    for (const control of versionForm.querySelectorAll('input, button')) {
      (control as HTMLInputElement | HTMLButtonElement).disabled = value || !loaded;
    }
    for (const button of tree.querySelectorAll('button')) button.disabled = value;
  }

  function updateTreeSelection(): void {
    for (const button of tree.querySelectorAll<HTMLButtonElement>('button[data-id]')) {
      if (button.dataset.id === selection?.id) button.setAttribute('aria-current', 'true');
      else button.removeAttribute('aria-current');
    }
  }

  function developmentVersion(): string {
    const available = versions.filter(version => !version.released_at);
    return versionId || (available.length === 1 ? available[0].id : '');
  }

  async function openMilestone(milestone: string, version: string) {
    const project = current;
    if (!project || busy) return;
    // Carried-forward checkpoints belong to their original product version.
    // Keep the version selector, report and available actions in the same context.
    if (version && version !== developmentVersion()) {
      if (!versions.some(v => v.id === version)) {
        actionFeedback('This product version is unavailable. Refresh the roadmap.', true);
        return;
      }
      filter.value = version;
      await changeView(false);
      if (current !== project || !loaded || versionId !== version) return;
    }
    // A release can change the default version while this milestone stays open.
    if (selection?.id !== milestone || developmentTab.hidden || development.version !== version)
      await select({ kind: 'milestone', id: milestone });
    return current === project && selection?.id === milestone && !developmentTab.hidden;
  }

  async function openValidation(milestone: string, checkpoint: string, version: string): Promise<void> {
    if (!await openMilestone(milestone, version)) return;
    if (developmentTab.getAttribute('aria-selected') !== 'true') activateTab(developmentTab);
    development.revealReport(checkpoint);
  }

  function showEditor(item?: Selection, itemRecord?: Milestone | Checkpoint, preserveTab = false): void {
    if (!preserveTab) content.scrollTop = panel.scrollTop = 0;
    showRevisionPending(false);
    if (selection?.id && selection.id !== item?.id) {
      const previous = codeLists.get(selection.id)?.list;
      previous?.querySelector('[aria-pressed=true]')?.setAttribute('aria-pressed', 'false');
      previous?.querySelector('[data-latest]')?.removeAttribute('data-latest');
      if (previous?.hasAttribute('data-historical')) previous.hidden = true;
    }
    if (selection?.id !== item?.id) {
      for (const dialog of panel.querySelectorAll<HTMLDialogElement>('dialog.detail-view[open]')) dialog.close();
    }
    selection = item;
    record = itemRecord;
    milestoneRun = null;
    developmentScroll = 0;

    if (current && item?.kind === 'milestone' && item.id && itemRecord) {
      development.select(current.id, item.id, developmentVersion(), titleFor(item, itemRecord), locked);
    } else development.close();
    document.getElementById('roadmap-tools')!.hidden = !current;
    canMove = false;
    moveDialog.close();
    numberHint.hidden = true;
    numberHint.textContent = '';
    if (current && itemRecord) writePreference('roadmap-selection:' + current.id, itemRecord.id);
    updateTreeSelection();
    updateEditor(item, itemRecord);
    if (current && item?.id && itemRecord?.editable && !locked && !historicalRevision) {
      void request<{ available: boolean }>(current, itemPath(item) + '/move', { signal: AbortSignal.timeout(4500) }).then(result => {
        if (selection !== item || !result.available) return;
        canMove = true;
        move.hidden = !record?.editable || locked || Boolean(historicalRevision) ||
          ('revision_id' in record && !record.metadata_editable);
      }).catch(() => {});
    }
    const checkpoint = itemRecord && 'revision_id' in itemRecord ? itemRecord : undefined;
    jobs.select(current, checkpoint && { revision: checkpoint.revision_id },
      Boolean(checkpoint?.discarded || checkpoint?.released_at || historicalRevision));

    if (!preserveTab) activateTab(item?.kind === 'milestone' && item.id ? developmentTab : detailsTab);
    else if (!history.hidden) void loadHistory();
  }
  function showRevisionPending(pending: boolean): void {
    const text = pending ? ' · Newer revision available. Unsaved edits stay with this revision.' : '';
    if (revisionMessage.textContent !== text) revisionMessage.textContent = text;
  }

  function hasDefinitionDraft(checkpoint: Checkpoint): boolean {
    return number.valueAsNumber !== checkpoint.number || title.value !== checkpoint.title ||
      definitionControls.some(({ key, field }) => field.value !== editorText(checkpoint[key]));
  }

  function updateEditor(item?: Selection, itemRecord?: Milestone | Checkpoint,
    previous?: Milestone | Checkpoint): void {
    const isCheckpoint = item?.kind === 'checkpoint';
    const checkpoint = itemRecord && 'revision_id' in itemRecord ? itemRecord : undefined;
    const canWrite = !locked && !historicalRevision && checkpoint?.kind !== 'fixes' && developmentView(checkpoint);
    const editable = canWrite && (itemRecord?.editable ?? true);
    const latest = versions.at(-1);
    heading.textContent = itemRecord ? titleFor(item!, itemRecord)
      : item ? isCheckpoint ? 'New checkpoint' : 'New milestone'
      : current ? 'Select a milestone or checkpoint.' : 'Select a project to view its roadmap.';
    const branch = item?.kind === 'milestone' ? branches.find(({ id }) => id === item.id) : undefined;
    metadata.textContent = checkpoint
      ? [`Revision ${checkpoint.revision_number} · Version ${checkpoint.version}`,
        checkpoint.discarded && (historicalRevision || !checkpoint.latest_in_version)
          ? 'Discarded' : checkpoint.latest_in_version ? statusLabels[checkpoint.status] : 'Earlier revision',
        checkpoint.set_aside && checkpoint.status === 'concept' && !historicalRevision && 'Discarded',
        checkpoint.latest_in_version && checkpoint.released_at && 'Published', historicalRevision && 'Selected revision',
        !editable && 'Read-only', checkpoint.revision_reason && `Revision reason: ${checkpoint.revision_reason}`,
        checkpoint.backlog_sources?.map(source => source.id + ' (revision ' + source.revision + ')').join(', '),
        checkpoint.discard_reason && `Discard reason: ${checkpoint.discard_reason}`]
        .filter(Boolean).join(' · ')
      : itemRecord && branch
        ? [statusLabels[branch.status], 'Personal acceptance · ' + formatProgress(branch.progress),
          !editable && 'Definition read-only'].filter(Boolean).join(' · ')
        : itemRecord && !editable ? 'Read-only' : '';
    const base = checkpoint?.base_commit ? 'Base ' + checkpoint.base_commit : '';
    if (base) {
      const commit = document.createElement('span');
      commit.className = 'checkpoint-base';
      commit.textContent = ' · ' + base;
      metadata.append(commit);
    }
    form.hidden = !item;

    developmentTab.hidden = item?.kind !== 'milestone' || !item.id;
    historyTab.hidden = !checkpoint;
    jobsTab.hidden = !checkpoint && !milestoneRun;
    checkpointFields.hidden = !isCheckpoint;
    const unpublished = versions.filter(version => !version.released_at);
    const targets = checkpoint && canWrite && !versionId ? checkpointVersionTargets(checkpoint) : [];
    const choices = checkpoint ? targets : unpublished;
    if (checkpoint && draftVersionLabel.parentElement !== actions) addCheckpointVersion.before(draftVersionLabel);
    if (!checkpoint && draftVersionLabel.parentElement !== checkpointFields) checkpointFields.prepend(draftVersionLabel);
    draftVersionLabel.hidden = checkpoint ? targets.length < 2
      : !isCheckpoint || !unpublished.some(version => version.release_scope);
    if (!previous || choices.length !== draftVersion.length ||
        choices.some((version, index) => draftVersion.options[index].value !== version.id)) {
      const selected = previous && choices.find(version => version.id === draftVersion.value);
      draftVersion.replaceChildren(...choices.map(version => new Option(version.version, version.id)));
      const preferred = selected || targets.at(-1);
      if (preferred) draftVersion.value = preferred.id;
    }
    milestoneFields.hidden = isCheckpoint;
    const previousCheckpoint = previous && 'revision_id' in previous ? previous : undefined;
    function updateValue(field: HTMLInputElement | HTMLTextAreaElement, value: string, before: string): void {
      if ((!previous || field.value === before) && field.value !== value) field.value = value;
    }
    updateValue(number, itemRecord ? String(itemRecord.number) : '', previous ? String(previous.number) : '');
    updateValue(title, itemRecord?.title ?? '', previous?.title ?? '');
    updateValue(description, itemRecord && 'description' in itemRecord ? itemRecord.description : '',
      previous && 'description' in previous ? previous.description : '');
    const extended = checkpoint && (checkpoint.extended_definition !== false || previousCheckpoint &&
      definitionControls.some(({ key, compact, field }) => !compact && field.value !== editorText(previousCheckpoint[key])));
    for (const { key, field, compact, group, caption } of definitionControls) {
      group.hidden = !extended && !compact;
      caption.textContent = !extended && compact ? compact.label : definitionLabels[key];
      field.name = !extended && compact ? compact.key : key;
      field.required = isCheckpoint && !extended && !!compact;
      updateValue(field, editorText(checkpoint?.[key]), editorText(previousCheckpoint?.[key]));
      field.readOnly = !editable;
    }
    number.readOnly = title.readOnly = !editable || checkpoint?.metadata_editable === false;
    description.readOnly = !editable;
    for (const updateView of definitionViews) updateView(!previous);
    move.hidden = !canMove || !editable || (checkpoint?.metadata_editable === false);
    save.hidden = !editable;
    save.textContent = item?.id ? 'Save changes' : isCheckpoint ? 'Create checkpoint' : 'Create milestone';
    addCheckpoint.hidden = !canWrite || !item?.id || isCheckpoint || Boolean(latest?.released_at);
    addCheckpointVersion.hidden = !targets.length;
    addCheckpointVersion.textContent = 'Create checkpoint version';
    if (targets.length === 1) {
      const target = document.createElement('span');
      target.textContent = target.title = targets[0].version;
      addCheckpointVersion.append(' for ', target);
    }
    historyCurrent.hidden = !historicalRevision;
  }

  function numberFor(item: Selection, number: number): string {
    return item.kind === 'milestone' ? `M${number}`
      : `M${branches.find((branch) => branch.id === item.milestoneId)?.number}.${number}`;
  }

  function titleFor(item: Selection, record: Pick<Milestone, 'number' | 'title'>): string {
    return `${numberFor(item, record.number)} – ${record.title}`;
  }

  function updateEntryLabel(button: HTMLButtonElement, label: string): void {
    if (button.getAttribute('aria-label') === label) return;
    button.setAttribute('aria-label', label);
    if (button === tooltipEntry) showTooltip(button);
  }

  function updateCodeTree(byOwner?: Map<string, CodeTreeJob[]>): void {
    const { snapshot, selected } = jobs.treeState();
    for (const [owner, { list, toggle, item }] of codeLists) {
      const onMilestone = item.kind === 'milestone';
      // Only the matching run can replace the compact milestone list.
      const current = selection?.id === owner && !!record && (onMilestone
        ? !!milestoneRun && branches.find(branch => branch.id === owner)?.milestone_run_id === milestoneRun
        : 'revision_id' in record);
      if (!byOwner && !current) continue;
      list.toggleAttribute('data-historical', current && Boolean(historicalRevision));
      let rows = byOwner?.get(owner) ?? [];
      if (current && snapshot) {
        rows = snapshot.tree;
      } else if (current && historicalRevision) {
        rows = [];
      }
      const running = rows.filter(job => job.status === 'running');
      const runningParents = new Set(running.map(job => job.parent_job_id));
      const ownerIcon = toggle.parentElement!.querySelector('.status-icon')!;
      const entry = toggle.parentElement!.querySelector<HTMLButtonElement>('.roadmap-entry')!;
      if (!onMilestone) ownerIcon.classList.toggle('dg-spinner', running.length > 0 || entry.dataset.helper === 'running');
      const activity = rows.find(job => job.status === 'running') ?? rows.find(job => job.status === 'queued');
      const label = [entry.dataset.helper && 'HELPER ' + entry.dataset.helper,
        activity && activity.job_type + ' ' + (activity.waiting_for_input ? jobStatusLabel(activity) : activity.status)].filter(Boolean).join(' · ');
      const badge = entry.querySelector<HTMLElement>('.checkpoint-state');
      if (badge && badge.textContent !== label) badge.textContent = label;
      updateEntryLabel(entry, [entry.dataset.label, label].filter(Boolean).join(' · '));
      const existing = new Map(Array.from(list.children, node => [(node as HTMLElement).dataset.jobId, node as HTMLLIElement]));
      // Remove evicted entries first. Moving surviving buttons through
      // insertBefore would drop keyboard focus as the five-row window slides.
      for (const [id, row] of existing) {
        if (rows.some(job => job.id === id)) continue;
        if (tooltipEntry && row.contains(tooltipEntry)) hideTooltip();
        row.remove();
      }
      for (const [index, job] of rows.entries()) {
        let row = existing.get(job.id);
        if (!row) {
          row = document.createElement('li');
          row.dataset.jobId = job.id;
          row.classList.toggle('roadmap-code-child', Boolean(job.parent_job_id));
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'roadmap-entry';
          const icon = document.createElement('span');
          icon.setAttribute('aria-hidden', 'true');
          const title = document.createElement('span');
          button.append(icon, title);
          button.addEventListener('click', async () => {
            if (busy) return;
            if (item.kind === 'milestone') {
              const branch = branches.find(row => row.id === item.id);
              if (!branch?.milestone_run_id || !branch.project_version_id) return;
              if (await openMilestone(branch.id, branch.project_version_id)) openMilestoneJob(branch.milestone_run_id, job.id);
              return;
            }
            if (selection?.id !== item.id || !record) await select(item);
            if (selection?.id === item.id && record && button.isConnected) {
              activateTab(jobsTab);
              jobs.open(job.id);
            }
          });
          row.append(button);
        }
        const button = row.querySelector('button')!;
        if (button.disabled !== busy) button.disabled = busy;
        const icon = button.firstElementChild as HTMLElement;
        const title = (onMilestone || ['REVIEW','VALIDATE'].includes(job.job_type) ? job.job_type + ' · ' : '') + job.title;
        if (button.lastElementChild!.textContent !== title) button.lastElementChild!.textContent = title;
        const review = job.job_type === 'REVIEW' ? visualJobStatus(job) : undefined;
        if (review) button.dataset.statusTooltip = review.title;
        paintJobStatus(icon, review?.status ?? job.status, Boolean(current && job.id === snapshot?.latest));
        icon.classList.toggle('dg-spinner', job.status === 'running' || runningParents.has(job.id));
        const pressed = String(current && job.id === selected);
        if (button.getAttribute('aria-pressed') !== pressed) button.setAttribute('aria-pressed', pressed);
        updateEntryLabel(button, [title, review?.title ?? jobStatusLabel(job)].join(' · '));
        if (list.children[index] !== row) list.insertBefore(row, list.children[index] ?? null);
      }
      const hidden = !rows.length || collapsed.has(owner);
      if (list.hidden !== hidden) list.hidden = hidden;
      if (!onMilestone && toggle.hidden !== !rows.length) toggle.hidden = !rows.length;
      if (toggle.disabled !== busy) toggle.disabled = busy;
    }
    // Collapsing a branch only hides its list. Include all sibling checkpoints,
    // also when the live job stream refreshed just the selected checkpoint.
    for (const milestone of tree.children) {
      const icon = milestone.querySelector(':scope > .roadmap-branch .status-icon')!;
      icon.classList.toggle('dg-spinner', !!milestone.querySelector(':scope > ul .dg-spinner'));
    }
  }

  async function refreshRoadmap(): Promise<void> {
    const project = current;
    if (!project || sidebar.closest('[hidden]') || !loaded || busy || moveDialog.open || openingItemPath || roadmapRefresh) return;

    if (!developmentTab.hidden) void development.refresh();
    const controller = new AbortController();
    roadmapRefresh = controller;
    const init = { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(4500)]) };
    void jobs.pollDisconnected(init.signal);
    const requestGeneration = generation;
    const item = selection;
    const previous = record;
    const view = treeQuery();
    const valid = () => generation === requestGeneration && !init.signal.aborted && !sidebar.closest('[hidden]');
    const code = new Map<string, CodeTreeJob[]>();
    let codePending = false;
    const applyCodeTree = () => {
      if (!codePending || !valid()) return;
      codePending = false;
      updateCodeTree(code);
    };
    try {
      const [result, all] = await Promise.all([
        request<RoadmapBranch[]>(project, '/roadmap' + view + (view ? '&' : '?') + 'include=code-jobs', init),
        versionId ? request<RoadmapBranch[]>(project, '/roadmap', init) : [],
      ]);
      if (!valid()) return;
      overall = all;
      if (versionId) updateProgress();
      const latest = result.map(({ code_jobs, ...branch }) => {
        code.set(branch.id, code_jobs ?? []);
        return { ...branch, checkpoints: branch.checkpoints.map(({ code_jobs, ...checkpoint }) => {
          code.set(checkpoint.id, code_jobs ?? []);
          return checkpoint;
        }) };
      });
      codePending = true;

      if (item?.id && previous && !latest.some(branch => item.kind === 'milestone' ? branch.id === item.id
        : branch.id === item.milestoneId && branch.checkpoints.some(checkpoint => checkpoint.id === item.id))) {
        updateTree(latest, applyCodeTree);
        showEditor();
        actionFeedback('This item is no longer in the selected roadmap.');
        return;
      }

      if (item?.kind === 'checkpoint' && item.id && previous && 'revision_id' in previous) {
        const path = itemPath(item);
        const checkpoint = await request<Checkpoint>(project, path + query(historicalRevision || undefined), init);
        if (!valid()) return;
        // The separate reads can straddle a status transition. Apply them together on the next pass.
        const row = latest.find(branch => branch.id === item.milestoneId)?.checkpoints.find(row => row.id === item.id);
        if (!historicalRevision) {
          if (row && row.status !== checkpoint.status) return;
        }
        const treeChanged = updateTree(latest, applyCodeTree);
        const revisionChanged = checkpoint.revision_id !== previous.revision_id;

        const defer = revisionChanged && (hasDefinitionDraft(previous) || jobs.hasDraft());
        showRevisionPending(defer);
        if (defer) return;

        const changed = JSON.stringify(checkpoint) !== JSON.stringify(previous);
        if (revisionChanged) {
          showEditor(item, checkpoint, true);
          feedback(message, '');
        } else if (changed || treeChanged) {
          record = checkpoint;
          updateEditor(item, checkpoint, previous);
        }

        if (changed) jobs.select(project, { revision: checkpoint.revision_id }, Boolean(
          checkpoint.discarded || checkpoint.released_at || historicalRevision));
        if (previous.status !== 'accepted' && checkpoint.status === 'accepted' &&
            versions.some(version => version.release_scope)) void refreshRelease(project);
      } else if (item?.kind === 'milestone' && item.id && previous && 'description' in previous) {
        const milestone = await request<Milestone>(project, itemPath(item) + query(), init);
        if (!valid()) return;
        if (updateTree(latest, applyCodeTree) || JSON.stringify(milestone) !== JSON.stringify(previous)) {
          record = milestone;
          updateEditor(item, milestone, previous);
        }
      } else {
        updateTree(latest, applyCodeTree);
      }
    } catch {
      // Retain the last confirmed state while the connection recovers.
    } finally {
      roadmapRefresh = undefined;
      applyCodeTree();
    }
  }

  window.setInterval(() => void refreshRoadmap(), 1500);

  function updateTreeEntry(button: HTMLButtonElement, item: Selection,
    itemRecord: RoadmapBranch | RoadmapBranch['checkpoints'][number]): void {
    const [icon, name, value] = Array.from(button.children) as HTMLElement[];
    const label = titleFor(item, itemRecord);
    icon.dataset.status = itemRecord.status;
    if (name.textContent !== label) name.textContent = label;
    const percentage = 'progress' in itemRecord ? formatProgress(itemRecord.progress) : '';
    const description = [label, statusLabels[itemRecord.status], percentage].filter(Boolean).join(' · ');
    button.dataset.label = description;
    updateEntryLabel(button, description);
    if ('progress' in itemRecord) value.textContent = formatPercent(itemRecord.progress);
    else {
      button.dataset.helper = itemRecord.helper ?? '';
      const report = button.nextElementSibling as HTMLButtonElement;
      report.hidden = !itemRecord.validation_status;
      if (!itemRecord.validation_status) return;
      const version = itemRecord.validation_version_id ?? '';
      const other = version && version !== developmentVersion() && versions.find(v => v.id === version);
      report.dataset.version = version;
      report.dataset.verdict = itemRecord.validation_status;
      report.textContent = itemRecord.validation_status + (other ? ' · ' + other.version : '');
      report.title = 'Open validation report for ' + label + ' · ' + report.textContent;
      report.setAttribute('aria-label', 'Open validation report for ' + numberFor(item, itemRecord.number) + ' · ' + report.textContent);
    }
  }

  function updateTree(latest: RoadmapBranch[], applyCodeTree: () => void): boolean {
    if (JSON.stringify(latest) === JSON.stringify(branches)) return false;
    const sameStructure = latest.length === branches.length && latest.every((branch, index) => {
      const previous = branches[index];
      return branch.id === previous.id && branch.number === previous.number &&
        branch.checkpoints.length === previous.checkpoints.length &&
        branch.checkpoints.every((checkpoint, index) => checkpoint.id === previous.checkpoints[index].id &&
          checkpoint.number === previous.checkpoints[index].number);
    });
    branches = latest;
    if (sameStructure) {
      const entries = tree.querySelectorAll<HTMLButtonElement>('button[data-id]');
      let index = 0;
      for (const branch of branches) {
        updateTreeEntry(entries[index++], { kind: 'milestone', id: branch.id }, branch);
        for (const checkpoint of branch.checkpoints) {
          updateTreeEntry(entries[index++], { kind: 'checkpoint', milestoneId: branch.id, id: checkpoint.id }, checkpoint);
        }
      }
      updateProgress();
    } else {
      renderTree(applyCodeTree);
      showTreeMessage();
      if (current && versions.some(version => version.release_scope)) void refreshRelease(current);
    }
    return true;
  }

  function renderTree(applyCodeTree?: () => void): void {
    const focusKey = (button: Element) => button.getAttribute('data-id') ??
      (button.hasAttribute('data-report') ? 'report/' + button.getAttribute('data-report') : button.getAttribute('aria-controls')) ??
      button.parentElement?.dataset.jobId;
    const focused = document.activeElement;
    const focusKeys = new Set<string>();
    if (focused && tree.contains(focused) && focused.matches('button')) {
      const key = focusKey(focused);
      if (key) focusKeys.add(key);
      // Fall back to the row entry or the nearest surviving ancestor.
      for (let row = focused.closest('li'); row && tree.contains(row); row = row.parentElement?.closest('li') ?? null) {
        for (const button of row.querySelectorAll(':scope > .roadmap-branch > button')) {
          const key = focusKey(button);
          if (key) focusKeys.add(key);
        }
      }
    }
    hideTooltip();
    codeLists.clear();
    function entry(item: Selection, record: RoadmapBranch | RoadmapBranch['checkpoints'][number]): HTMLLIElement {
      const li = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.id = record.id;
      button.className = 'roadmap-entry';
      const icon = document.createElement('span');
      icon.className = 'status-icon';
      icon.setAttribute('aria-hidden', 'true');
      const name = document.createElement('span');
      name.className = 'roadmap-entry-title';
      button.append(icon, name);
      if ('progress' in record) {
        const value = document.createElement('span');
        value.className = 'roadmap-percentage';
        button.append(value);
      }
      if (!('progress' in record)) {
        const state = document.createElement('span');
        state.className = 'checkpoint-state';
        button.append(state);
      }
      button.addEventListener('click', () => void select(item));
      const row = document.createElement('div');
      row.className = 'roadmap-branch';
      row.append(button);
      if (item.kind === 'checkpoint') {
        const report = document.createElement('button');
        report.type = 'button';
        report.dataset.report = record.id;
        report.addEventListener('click', () => void openValidation(item.milestoneId, record.id, report.dataset.version ?? ''));
        row.append(report);
      }
      updateTreeEntry(button, item, record);
      li.append(row);
      return li;
    }

    function addBranch(li: HTMLLIElement, id: string, label: string, children: HTMLUListElement,
      runJobs?: HTMLUListElement): HTMLButtonElement {
      const toggle = document.createElement('button');
      toggle.className = 'roadmap-toggle';
      toggle.type = 'button';
      toggle.setAttribute('aria-controls', runJobs ? runJobs.id + ' ' + children.id : children.id);
      function showChildren(): void {
        const expanded = !collapsed.has(id);
        children.hidden = toggle.hidden || !expanded;
        if (runJobs) runJobs.hidden = !expanded || !runJobs.childElementCount;
        toggle.textContent = expanded ? '▾' : '▸';
        toggle.setAttribute('aria-expanded', String(expanded));
        toggle.setAttribute('aria-label', `${expanded ? 'Collapse' : 'Expand'} ${label}`);
      }
      toggle.addEventListener('click', () => {
        if (collapsed.has(id)) collapsed.delete(id);
        else collapsed.add(id);
        if (current) writePreference('roadmap-collapsed:' + current.id, [...collapsed].join(' '));
        if (tooltipEntry && (children.contains(tooltipEntry) || runJobs?.contains(tooltipEntry))) hideTooltip();
        showChildren();
      });
      showChildren();
      li.firstElementChild!.prepend(toggle);
      if (runJobs) li.append(runJobs);
      li.append(children);
      return toggle;
    }

    tree.replaceChildren(...branches.map((branch) => {
      const milestone: Selection = { kind: 'milestone', id: branch.id };
      const li = entry(milestone, branch);
      if (branch.checkpoints.length || branch.milestone_run_id) {
        const children = document.createElement('ul');
        children.id = 'milestone-children-' + branch.id;
        const jobs = document.createElement('ul');
        jobs.id = 'milestone-code-' + branch.id;
        jobs.className = 'roadmap-code-jobs';
        const toggle = addBranch(li, branch.id, `M${branch.number}`, children, jobs);
        codeLists.set(branch.id, { list: jobs, toggle, item: milestone });
        for (const checkpoint of branch.checkpoints) {
          const item: Selection = { kind: 'checkpoint', milestoneId: branch.id, id: checkpoint.id };
          const checkpointEntry = entry(item, checkpoint);
          const code = document.createElement('ul');
          code.className = 'roadmap-code-jobs';
          code.id = 'checkpoint-code-' + checkpoint.id;
          const toggle = addBranch(checkpointEntry, checkpoint.id, `M${branch.number}.${checkpoint.number}`, code);
          toggle.hidden = true;
          code.hidden = true;
          codeLists.set(checkpoint.id, { list: code, toggle, item });
          children.append(checkpointEntry);
        }
      }
      return li;
    }));
    updateTreeSelection();
    updateProgress();
    // Code jobs determine whether the rebuilt checkpoint toggles can receive focus.
    applyCodeTree?.();
    if (!focusKeys.size || document.activeElement !== document.body || tree.closest('[hidden]')) return;
    const buttons = [...tree.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
      .filter(button => !button.closest('[hidden]'));
    for (const key of focusKeys) {
      const replacement = buttons.find(button => focusKey(button) === key);
      if (!replacement) continue;
      replacement.focus({ preventScroll: true });
      return;
    }
    tree.tabIndex = -1;
    tree.focus({ preventScroll: true });
  }

  let overall: RoadmapBranch[] = [];
  function updateProgress(): void {
    const counts = (versionId ? overall : branches).reduce<Progress>((sum, branch) => ({
      accepted: sum.accepted + branch.progress.accepted,
      total: sum.total + branch.progress.total,
    }), { accepted: 0, total: 0 });
    const text = loaded ? formatProgress(counts) : '…';
    if (progress.textContent !== text) progress.textContent = text;
  }

  function oldestUnpublished(): ProductVersion | undefined {
    return versions.find(version => !version.released_at);
  }

  function developmentView(checkpoint: Checkpoint | undefined): boolean {
    const oldest = oldestUnpublished();
    return !versionId || Boolean(oldest?.release_scope && oldest.id === versionId &&
      checkpoint?.project_version_id === versionId);
  }

  function selectedReleaseVersion(): ProductVersion | undefined {
    const selected = versionId || releaseFocus;
    return selected ? versions.find(version => version.id === selected) : oldestUnpublished() ?? versions.at(-1);
  }

  function renderRelease(): void {
    clearTimeout(releaseTimer);
    const version = selectedReleaseVersion();
    productRelease.hidden = !version?.release_scope;
    productReleaseAction.hidden = true;
    productReleaseNotes.hidden = true;
    if (!version?.release_scope) return;
    const release = version.release;
    const scope = version.release_scope;
    const eligible = version.id === oldestUnpublished()?.id && scope.total > 0 && scope.accepted === scope.total;
    const status = version.released_at
      ? 'Published ' + new Date(version.released_at).toLocaleString()
      : release?.state === 'blocked' ? 'Release blocked'
      : release?.state === 'queued' || release?.state === 'dispatched' ? 'Waiting for Git confirmation'
      : version.id !== oldestUnpublished()?.id ? 'Earlier version must be published first'
      : scope.total === 0 ? 'Release scope is empty'
      : scope.accepted !== scope.total ? 'Release scope is incomplete' : 'Ready to verify and publish';
    const text = [
      version.version, status, formatProgress(scope), release?.detail, release?.git_tag,
      release?.target_commit, release && 'Operation ' + release.id, release && 'Attempt ' + release.attempt,
    ].filter(Boolean).join(' · ');
    if (release?.state === 'queued' || release?.state === 'dispatched') pendingFeedback(productReleaseStatus, text);
    else feedback(productReleaseStatus, text, release?.state === 'blocked');
    productReleaseAction.hidden = locked || Boolean(version.released_at) || !eligible ||
      Boolean(release && release.state !== 'blocked');
    productReleaseAction.disabled = releaseSubmitting;
    productReleaseAction.textContent = release?.state === 'blocked' ? 'Recheck release' : 'Publish product version';
    if (release) {
      productReleaseNotes.hidden = false;
      productReleaseNotes.querySelector('pre')!.textContent = release.release_notes;
    }
    if (release?.state === 'queued' || release?.state === 'dispatched') {
      releaseTimer = setTimeout(() => { if (current) void refreshRelease(current); }, 1500);
    }
  }

  async function refreshRelease(project: Project): Promise<void> {
    try {
      const updated = await request<ProductVersion[]>(project, '/versions');
      if (current !== project) return;
      const changed = updated.some((version, index) => version.released_at !== versions[index]?.released_at);
      versions = updated;
      if (changed) renderVersions();
      else renderRelease();
    } catch (error) {
      if (current !== project) return;
      feedback(productReleaseStatus, (error as Error).message, true);
      releaseTimer = setTimeout(() => void refreshRelease(project), 1500);
    }
  }

  productReleaseAction.addEventListener('click', async () => {
    const project = current;
    const version = selectedReleaseVersion();
    if (!project || !version || productReleaseAction.hidden || releaseSubmitting) return;
    const retry = version.release?.state === 'blocked' ? version.release : undefined;
    if (!retry && !window.confirm(`Publish ${project.name} · product version ${version.version} after verifying its consolidated Git commit?`)) return;
    releaseSubmitting = true;
    productReleaseAction.disabled = true;
    try {
      const release = await request<ProductRelease>(project, `/versions/${version.id}/release`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(retry ? { attempt: retry.attempt } : {}),
      });
      if (current !== project) return;
      productReleaseError.textContent = '';
      releaseFocus = version.id;
      versions = versions.map(row => row.id === version.id ? { ...row, release } : row);
      renderRelease();
    } catch (error) {
      if (current === project && selectedReleaseVersion()?.id === version.id) {
        productReleaseError.textContent = (error as Error).message;
      }
    } finally {
      releaseSubmitting = false;
      productReleaseAction.disabled = false;
    }
  });

  function renderVersions(): void {
    filter.replaceChildren(new Option('Latest overall', ''), ...versions.map((version, index) =>
      new Option(`${version.version} (${version.released_at ? 'published' : version.release_scope ? (oldestUnpublished()?.id === version.id ? 'unpublished' : 'planned') : index < versions.length - 1 ? 'historical' : 'version view'})`,
        version.id),
    ));
    filter.value = versionId;
    view.value = changesOnly ? 'changes' : 'all';
    createMilestone.hidden = locked || Boolean(versionId);
    newVersion.hidden = locked || Boolean(versionId);
    renderRelease();
  }

  function showTreeMessage(): void {
    feedback(treeMessage, branches.length ? '' : versionId ? (changesOnly ? 'No changes in this version.' : 'No checkpoints in this version.') : 'No milestones.');
  }

  async function load(project: Project, reopenId?: string, target?: DashboardTarget): Promise<void> {
    const requestGeneration = generation;
    loaded = false;
    progress.textContent = '';
    tree.hidden = true;
    setBusy(true);
    retry.hidden = true;
    pendingFeedback(treeMessage, 'Loading roadmap…');
    try {
      const [treeResult, versionResult, all] = await Promise.all([
        request<RoadmapBranch[]>(project, '/roadmap' + treeQuery()),
        request<ProductVersion[]>(project, '/versions'),
        versionId ? request<RoadmapBranch[]>(project, '/roadmap') : [],
      ]);
      if (requestGeneration !== generation) return;
      overall = all;
      branches = treeResult;
      versions = versionResult;
      loaded = true;
      renderVersions();
      renderTree();
      tree.hidden = false;
      setBusy(false);
      showTreeMessage();
      if (target) {
        if (target.milestone_run_id && target.job) {
          if (await openMilestone(target.milestone_id, target.project_version_id))
            openMilestoneJob(target.milestone_run_id, target.job);
          return;
        }
        if (!target.checkpoint_id || !target.revision_id) return;
        const item = { kind: 'checkpoint' as const, id: target.checkpoint_id, milestoneId: target.milestone_id };
        await select(item, '', target.revision_id);
        if (target.job && current === project && record && 'revision_id' in record && record.revision_id === target.revision_id) {
          activateTab(jobsTab);
          jobs.open(target.job);
        }
        return;
      }
      if (!reopenId) return;
      for (const branch of branches) {
        if (branch.id === reopenId) {
          void select({ kind: 'milestone', id: reopenId });
          break;
        }
        if (branch.checkpoints.some(checkpoint => checkpoint.id === reopenId)) {
          void select({ kind: 'checkpoint', id: reopenId, milestoneId: branch.id });
          break;
        }
      }
    } catch (error) {
      if (requestGeneration !== generation) return;
      feedback(treeMessage, (error as Error).message, true);
      retry.hidden = false;
      setBusy(false);
    }
  }

  async function select(item: Selection, revision = '', targetRevision?: string): Promise<void> {
    const project = current;
    if (!project || busy || (!item.id && (locked || versionId))) return;
    const requestGeneration = ++generation;
    roadmapRefresh?.abort();
    historicalRevision = revision;
    const path = item.id ? itemPath(item) + query(revision || undefined) : '';
    if (failedItemPath !== path || !path) feedback(message, '');
    failedItemPath = '';
    openingItemPath = path;
    if (!item.id) {
      showEditor(item);
      number.focus();
      try {
        const suggestion = await request<{ number: number | null }>(project, itemPath(item) + '/next-number',
          { signal: AbortSignal.timeout(4500) });
        if (requestGeneration !== generation || number.value !== '') return;
        if (suggestion.number !== null) {
          number.value = String(suggestion.number);
          if (document.activeElement === number) number.select();
          return;
        }
        numberHint.textContent = 'No higher multiple of ten is available. Enter an unused number.';
      } catch {
        if (requestGeneration !== generation || number.value !== '') return;
        numberHint.textContent = 'Number suggestion unavailable. Enter an unused number.';
      }
      numberHint.hidden = false;
      return;
    }

    showEditor();
    selection = item;
    updateTreeSelection();
    heading.textContent = 'Opening roadmap item…';
    try {
      let result = await request<Milestone | Checkpoint>(project, path, { signal: AbortSignal.timeout(15_000) });
      if (requestGeneration !== generation) return;
      if (targetRevision && 'revision_id' in result && result.revision_id !== targetRevision) {
        historicalRevision = targetRevision;
        result = await request<Checkpoint>(project, itemPath(item) + query(targetRevision), { signal: AbortSignal.timeout(15_000) });
      }
      if (requestGeneration !== generation) return;
      showEditor(item, result);
      feedback(message, '');
    } catch (error) {
      if (requestGeneration !== generation) return;
      historicalRevision = '';
      failedItemPath = path;
      showEditor();
      actionFeedback((error as Error).message, true);
    } finally {
      if (requestGeneration === generation) openingItemPath = '';
    }
    void refreshRoadmap();
  }

  filter.addEventListener('change', () => void changeView());
  view.addEventListener('change', () => void changeView());
  async function changeView(reopenSelection = true) {
    if (!current || busy) return;
    ++generation;
    openingItemPath = '';
    failedItemPath = '';
    versionId = filter.value;
    changesOnly = Boolean(versionId) && view.value === 'changes';
    if (!versionId) view.value = 'all';
    releaseFocus = '';
    feedback(treeMessage, '');
    productReleaseError.textContent = '';
    renderRelease();
    historicalRevision = '';
    const reopen = selection?.id;
    branches = [];
    loaded = false;
    showEditor();
    renderTree();
    versionForm.hidden = true;
    feedback(versionMessage, '');
    feedback(message, '');
    await load(current, reopenSelection ? reopen : undefined);
  }

  versionForm.addEventListener('input', () => { versionForm.dataset.dirty = 'true'; });
  versionForm.addEventListener('discard', () => { versionForm.reset(); versionForm.hidden = true; });
  newVersion.addEventListener('click', () => {
    if (locked || busy || versionId || !versionForm.hidden) return;
    versionName.value = '';
    versionForm.hidden = false;
    feedback(versionMessage, '');
    versionName.focus();
  });
  versionForm.querySelector('#product-version-cancel')!.addEventListener('click', () => {
    versionForm.hidden = true;
    delete versionForm.dataset.dirty;
    newVersion.focus();
  });
  versionForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const project = current;
    if (!project || locked || busy || versionId) return;
    const requestGeneration = ++generation;
    versionForm.dataset.saving = 'true';
    versionForm.inert = true;
    setBusy(true);
    try {
      await request<ProductVersion>(project, '/versions', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ version: versionName.value }),
      });
      if (requestGeneration !== generation) return;
      versionForm.hidden = true;
      delete versionForm.dataset.dirty;
      feedback(versionMessage, 'Product version created.');
      const reopen = selection?.id;
      historicalRevision = '';
      showEditor();
      await load(project, reopen);
    } catch (error) {
      if (requestGeneration === generation) feedback(versionMessage, (error as Error).message, true);
    } finally {
      delete versionForm.dataset.saving;
      versionForm.inert = false;
      if (requestGeneration === generation) setBusy(false);
    }
  });

  historyOpen.addEventListener('click', () => {
    if (selection?.id && historyPicker.value) void select(selection, historyPicker.value);
  });
  historyCurrent.addEventListener('click', () => {
    if (selection?.id) void select(selection);
  });
  addCheckpointVersion.addEventListener('click', async () => {
    const project = current;
    const item = selection;
    if (!project || !item?.id || !record || !('revision_id' in record)
      || busy || locked || versionId || historicalRevision || addCheckpointVersion.hidden) return;
    const target = draftVersion.value;
    const requestGeneration = ++generation;
    setBusy(true);
    pendingFeedback(message, 'Creating checkpoint version…');
    try {
      const result = await request<Checkpoint>(project, itemPath(item) + '/versions', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ project_version_id: target, revision_id: record.revision_id }),
      });
      if (requestGeneration !== generation) return;
      await load(project);
      if (requestGeneration !== generation) return;
      showEditor(item, result);
      actionFeedback('Checkpoint version created.');
    } catch (error) {
      if (requestGeneration === generation) actionFeedback((error as Error).message, true);
    } finally {
      if (requestGeneration === generation) setBusy(false);
    }
  });

  createMilestone.addEventListener('click', () => void select({ kind: 'milestone' }));
  addCheckpoint.addEventListener('click', () => {
    if (selection?.kind === 'milestone' && selection.id) {
      void select({ kind: 'checkpoint', milestoneId: selection.id });
    }
  });
  retry.addEventListener('click', () => {
    if (current) void load(current, selection?.id ?? readPreference('roadmap-selection:' + current.id) ?? undefined);
  });

  function setMovePending(value: boolean) {
    movePending = value;
    moveProject.disabled = moveVersion.disabled = moveMilestone.disabled = moveCancel.disabled = value;
    moveConfirm.disabled = value || !moveProject.value || !moveVersion.value || (moveMilestone.required && !moveMilestone.value);
  }

  function resetMovePreview() {
    moveToken = undefined;
    movePreview.replaceChildren();
    moveConfirm.textContent = 'Preview move';
    feedback(moveError, '');
  }

  move.addEventListener('click', async () => {
    const [project, item, draft] = [current, selection, record] as const;
    if (busy || move.hidden || !project || !item?.id || !draft) return;
    if ('revision_id' in draft ? hasDefinitionDraft(draft)
      : number.valueAsNumber !== draft.number || title.value !== draft.title || description.value !== draft.description) {
      actionFeedback('Save your changes before moving this item.', true);
      return;
    }
    const epoch = ++moveEpoch;
    moveMilestone.required = item.kind === 'checkpoint';
    moveMilestone.hidden = moveForm.querySelector<HTMLLabelElement>('label[for="roadmap-move-milestone"]')!.hidden = !moveMilestone.required;
    for (const select of [moveProject, moveVersion, moveMilestone]) select.replaceChildren();
    resetMovePreview();
    moveForm.querySelector<HTMLElement>('#roadmap-move-heading')!.textContent = 'Move ' + titleFor(item, draft) + ' to project';
    moveDialog.showModal();
    setMovePending(true);
    try {
      const response = await fetch('/api/projects');
      if (!response.ok) throw new Error('Destination projects are unavailable.');
      const projects: Project[] = await response.json();
      if (epoch !== moveEpoch || !moveDialog.open) return;
      const destinations = projects.filter(target => target.id !== project.id && !target.archived && !target.readonly);
      moveProject.replaceChildren(new Option('Choose a project', ''), ...destinations.map(target => new Option(target.name, target.id)));
      if (!destinations.length) feedback(moveError, 'No writable destination project is available.', true);
    } catch (error) {
      if (epoch === moveEpoch && moveDialog.open) feedback(moveError, (error as Error).message, true);
    } finally {
      if (epoch === moveEpoch && moveDialog.open) setMovePending(false);
    }
  });

  moveProject.addEventListener('change', async () => {
    const epoch = ++moveEpoch;
    const id = moveProject.value;
    resetMovePreview();
    moveVersion.replaceChildren();
    moveMilestone.replaceChildren();
    setMovePending(Boolean(id));
    if (!id) return;
    try {
      const target = { id };
      const [versions, milestones] = await Promise.all([
        request<ProductVersion[]>(target, '/versions'),
        moveMilestone.required ? request<RoadmapBranch[]>(target, '/roadmap') : [],
      ]);
      if (epoch !== moveEpoch || !moveDialog.open) return;
      const versionsOpen = versions.filter(version => !version.released_at && !version.release);
      moveVersion.replaceChildren(new Option('Choose a product version', ''), ...versionsOpen.map(version => new Option(version.version, version.id)));
      moveMilestone.replaceChildren(new Option('Choose a milestone', ''), ...milestones.map(milestone =>
        new Option(`M${milestone.number} – ${milestone.title}`, milestone.id)));
      if (!versionsOpen.length) feedback(moveError, 'The destination has no available unpublished product version.', true);
      else if (moveMilestone.required && !milestones.length) feedback(moveError, 'The destination has no milestone.', true);
    } catch (error) {
      if (epoch === moveEpoch && moveDialog.open) feedback(moveError, (error as Error).message, true);
    } finally {
      if (epoch === moveEpoch && moveDialog.open) setMovePending(false);
    }
  });

  for (const control of [moveVersion, moveMilestone]) control.addEventListener('change', () => {
    resetMovePreview();
    setMovePending(false);
  });
  moveCancel.addEventListener('click', () => moveDialog.close());
  moveDialog.addEventListener('cancel', event => { if (movePending) event.preventDefault(); });
  moveForm.addEventListener('submit', async event => {
    event.preventDefault();
    const [project, item] = [current, selection] as const;
    if (moveConfirm.disabled || !project || !item?.id) return;
    const epoch = ++moveEpoch;
    setMovePending(true);
    try {
      const result = await request<MovePreview & ({ confirmation: string } | { source_progress: Progress; target_progress: Progress })>(
        project, itemPath(item) + '/move', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ project_id: moveProject.value, project_version_id: moveVersion.value,
            milestone_id: moveMilestone.required ? moveMilestone.value : undefined, confirmation: moveToken }),
        });
      if (epoch !== moveEpoch || !moveDialog.open || selection !== item) return;
      if ('confirmation' in result) {
        moveToken = result.confirmation;
        movePreview.textContent = `${result.source} · ${result.before} → ${result.target} · Version ${result.version} · ${result.after}. ` +
          (item.kind === 'milestone' ? `${result.checkpoints.length} checkpoints.` : '');
        moveConfirm.textContent = 'Confirm move';
      } else {
        const requestGeneration = ++generation;
        moveDialog.close();
        showEditor();
        await load(project);
        if (requestGeneration !== generation) return;
        actionFeedback(`Moved ${result.after} to ${result.target} · Version ${result.version}. ` +
          `${result.source} progress ${formatProgress(result.source_progress)} · ${result.target} progress ${formatProgress(result.target_progress)}.`);
      }
    } catch (error) {
      if (epoch !== moveEpoch || !moveDialog.open) return;
      resetMovePreview();
      feedback(moveError, (error as Error).message, true);
    } finally {
      if (epoch === moveEpoch && moveDialog.open) setMovePending(false);
    }
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const project = current;
    const item = selection;
    if (!project || !item || locked || busy || form.hidden || details.hidden || save.hidden) return;
    if (!number.checkValidity() || !title.checkValidity()) {
      activateTab(detailsTab);
      form.reportValidity();
      return;
    }
    const definition: Record<string, string> = {};
    if (item.kind === 'checkpoint') {
      for (const { key, field, group } of definitionControls) {
        if (group.hidden) continue;
        if (field.required && !field.value.trim()) {
          if (field.hidden) group.querySelector<HTMLButtonElement>('.definition-toggle')!.click();
          actionFeedback('Enter the checkpoint requirement and test instruction.', true);
          field.focus();
          return;
        }
        const original = record && 'revision_id' in record ? record[key] : null;
        definition[field.name] = original != null && editorText(original) === field.value
          ? original : field.value;
      }
    }
    const fields = {
      number: number.valueAsNumber, title: title.value,
      ...(item.kind === 'milestone' ? { description: description.value }
        : {
          ...definition,
          ...(record && 'revision_id' in record ? { revision_id: record.revision_id }
            : { project_version_id: (draftVersionLabel.hidden ? versions.at(-1)?.id : draftVersion.value) ?? null }),
        }),
    };
    const requestGeneration = ++generation;
    setBusy(true);
    pendingFeedback(message, 'Saving…');
    try {
      const record = await request<Milestone | Checkpoint>(project, itemPath(item), {
        method: item.id ? 'PUT' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(fields),
      });
      if (requestGeneration !== generation) return;
      if (item.kind === 'checkpoint' && !item.id && collapsed.delete(item.milestoneId)) {
        writePreference('roadmap-collapsed:' + project.id, [...collapsed].join(' '));
      }
      await load(project);
      if (requestGeneration !== generation) return;
      showEditor({ ...item, id: record.id }, record, true);
      actionFeedback(item.id ? 'Changes saved.' : item.kind === 'milestone' ? 'Milestone created.' : 'Checkpoint created.');
    } catch (error) {
      if (requestGeneration === generation) actionFeedback((error as Error).message, true);
    } finally {
      if (requestGeneration === generation) setBusy(false);
    }
  });

  return (project?: Project, target?: DashboardTarget) => {
    if (!target && current?.name === project?.name && current?.id === project?.id && current?.archived === project?.archived && current?.readonly === project?.readonly &&
        current?.test_environment_project_id === project?.test_environment_project_id) return;
    ++generation;
    planner.close();
    current = project;
    ++workflowRequest;
    protection.hidden = true;
    ++usageRequest;
    budget.hidden = true;
    budget.querySelector('dialog')?.close();
    usageData.replaceChildren();
    usageMessage.textContent = '';
    download.onclick = null;
    download.disabled = true;
    workflowEditor.inert = false;
    delete workflowEditor.dataset.dirty;
    delete workflowEditor.dataset.saving;

    saveWorkflow.disabled = true;
    workflowError.textContent = workflowNotice.textContent = '';
    if (project) void syncWorkflow(project);
    openingItemPath = '';
    failedItemPath = '';
    locked = Boolean(project?.archived || project?.readonly);
    branches = [];
    versions = [];
    versionId = target?.project_version_id ?? '';

    changesOnly = false;
    releaseFocus = '';
    feedback(treeMessage, '');
    productReleaseError.textContent = '';
    historicalRevision = '';
    loaded = false;
    versionForm.hidden = true;
    feedback(versionMessage, '');
    renderVersions();
    collapsed = new Set((project && readPreference('roadmap-collapsed:' + project.id) || '').split(' ').filter(Boolean));
    renderTree();
    setBusy(false);
    showEditor();
    sidebar.hidden = !project;
    progress.textContent = '—';
    mode.textContent = [project?.archived && 'Archived', project?.readonly && 'Read-only'].filter(Boolean).join(' · ');
    mode.hidden = !locked;
    feedback(message, '');
    if (project) void load(project, readPreference('roadmap-selection:' + project.id) ?? undefined, target);
  };
}
