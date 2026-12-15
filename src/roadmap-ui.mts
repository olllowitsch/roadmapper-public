import { feedback, pendingFeedback } from './feedback.mjs';
import type { ProductRelease } from './product-releases.js';
import type { Acceptance } from './acceptance.js';
import type { GitOperation } from './checkpoint-git.js';
import { label as jobStatusLabel } from './job-grid.mjs';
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
} as const;

const statusLabels: Record<CheckpointStatus, string> = {
  concept: 'Planned',
  in_progress: 'In Progress',
  accepted: 'Accepted',
};

const percent = new Intl.NumberFormat('en-GB', { style: 'percent' });
function formatPercent({ accepted, total }: Progress): string {
  return percent.format(total ? accepted / total : 0);
}

function formatProgress(progress: Progress): string {
  return `${formatPercent(progress)} (${progress.accepted}/${progress.total})`;
}

export function mountRoadmap(openTab: () => void): (project?: Project) => void {
  const sidebar = document.querySelector<HTMLElement>('#roadmap-sidebar')!;
  const sidebarViewport = sidebar.closest<HTMLElement>('.dpl-panel__content')!;
  const tree = document.querySelector<HTMLUListElement>('#roadmap-tree')!;
  const createMilestone = document.querySelector<HTMLButtonElement>('#milestone-new')!;
  const progress = sidebar.querySelector<HTMLElement>('#roadmap-progress')!;
  const treeMessage = document.querySelector<HTMLElement>('#roadmap-tree-message')!;
  const retry = document.querySelector<HTMLButtonElement>('#roadmap-retry')!;
  const panel = document.querySelector<HTMLElement>('#roadmap-panel')!;
  const heading = panel.querySelector<HTMLElement>('#roadmap-heading')!;
  const metadata = panel.querySelector<HTMLElement>('#roadmap-revision-label')!;
  const revisionMessage = panel.querySelector<HTMLElement>('#checkpoint-refresh-message')!;
  const filter = sidebar.querySelector<HTMLSelectElement>('#roadmap-version')!;
  const newVersion = sidebar.querySelector<HTMLButtonElement>('#product-version-new')!;
  const versionForm = sidebar.querySelector<HTMLFormElement>('#product-version-form')!;
  const versionName = versionForm.querySelector<HTMLInputElement>('#version-name')!;
  const versionMessage = sidebar.querySelector<HTMLElement>('#product-version-message')!;
  const productRelease = sidebar.querySelector<HTMLElement>('#product-release')!;
  const productReleaseStatus = sidebar.querySelector<HTMLElement>('#product-release-status')!;
  const productReleaseAction = sidebar.querySelector<HTMLButtonElement>('#product-release-action')!;
  const productReleaseNotes = sidebar.querySelector<HTMLDetailsElement>('#product-release-notes')!;
  const mode = panel.querySelector<HTMLElement>('#roadmap-mode')!;
  const message = panel.querySelector<HTMLElement>('#roadmap-message')!;
  const form = panel.querySelector<HTMLFormElement>('form')!;
  const detailsTab = form.querySelector<HTMLButtonElement>('#definition-tab')!;
  const reviewTab = form.querySelector<HTMLButtonElement>('#review-tab')!;
  const details = form.querySelector<HTMLFieldSetElement>('#definition-panel')!;
  const review = form.querySelector<HTMLFieldSetElement>('#review-panel')!;
  const jobsTab = form.querySelector<HTMLButtonElement>('#jobs-tab')!;
  const jobsPanel = form.querySelector<HTMLElement>('#jobs-panel')!;
  const jobs = mountJobs(jobsPanel);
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
  const title = form.querySelector<HTMLInputElement>('#roadmap-title')!;
  const description = form.querySelector<HTMLTextAreaElement>('#milestone-description')!;
  const save = form.querySelector<HTMLButtonElement>('#roadmap-save')!;
  const release = form.querySelector<HTMLButtonElement>('#checkpoint-release')!;
  const discard = form.querySelector<HTMLButtonElement>('#checkpoint-discard')!;
  const setAside = form.querySelector<HTMLButtonElement>('#checkpoint-set-aside')!;
  const resume = form.querySelector<HTMLButtonElement>('#checkpoint-resume')!;
  const acceptancePanel = form.querySelector<HTMLElement>('#checkpoint-acceptance')!;
  const acceptanceStatus = form.querySelector<HTMLElement>('#acceptance-status')!;
  const acceptanceTest = form.querySelector<HTMLElement>('#acceptance-test')!;
  const acceptanceInstructions = form.querySelector<HTMLElement>('#acceptance-instructions')!;
  const acceptanceNote = form.querySelector<HTMLTextAreaElement>('#acceptance-note')!;
  const checkCandidate = form.querySelector<HTMLButtonElement>('#checkpoint-prepare-acceptance')!;
  const accept = form.querySelector<HTMLButtonElement>('#checkpoint-accept')!;
  const retryAcceptance = form.querySelector<HTMLButtonElement>('#checkpoint-retry-acceptance')!;
  let acceptance: Acceptance | null = null;
  const acceptancePending = ['inspect_queued', 'inspecting', 'apply_queued', 'applying'];
  const acceptanceApplying = ['apply_queued', 'applying', 'blocked'];
  const restartDialog = panel.querySelector<HTMLDialogElement>('#revision-restart-dialog')!;
  const restartForm = restartDialog.querySelector<HTMLFormElement>('form')!;
  const restartHeading = restartForm.querySelector<HTMLElement>('#revision-restart-heading')!;
  const restartConfirm = restartForm.querySelector<HTMLButtonElement>('#revision-restart-confirm')!;
  let settingAside = false;
  let restartRevision = '';
  const restartReason = restartForm.querySelector<HTMLTextAreaElement>('#revision-discard-reason')!;
  const restartDefinition = restartForm.querySelector<HTMLFieldSetElement>('#revision-new-definition')!;
  const acceptanceError = form.querySelector<HTMLElement>('#acceptance-error')!;
  const productReleaseError = sidebar.querySelector<HTMLElement>('#product-release-error')!;
  const restartMessage = restartForm.querySelector<HTMLElement>('#revision-restart-message')!;
  let currentGit: GitOperation | undefined;
  const gitStatus = panel.querySelector<HTMLElement>('#checkpoint-git-status')!;
  const gitLabels = {
    queued: 'Git operation queued',
    dispatched: 'Git operation dispatched · outcome unconfirmed; further releases blocked',
    succeeded: 'Git worktree ready',
    failed: 'Git preflight failed',
    unclear: 'Git outcome unclear · further releases blocked',
  };
  const addCheckpoint = form.querySelector<HTMLButtonElement>('#checkpoint-new')!;

  function definitionFields(prefix: string, container: (key: string) => HTMLElement, required = false) {
    return Object.entries(definitionLabels).map(([key, label]) => {
      const field = document.createElement('textarea');
      field.id = prefix + key;
      field.rows = 3;
      field.spellcheck = false;
      field.required = required && key !== 'review_instructions';
      const caption = document.createElement('label');
      caption.htmlFor = field.id;
      caption.textContent = label;
      container(key).append(caption, field);
      return { key: key as keyof typeof definitionLabels, field };
    });
  }

  const definitionControls = definitionFields('checkpoint-', key => key === 'review_instructions' ? review : checkpointFields);
  const restartFields = document.createElement('div');
  const restartControls = definitionFields('revision-new-', () => restartFields, true);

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
    tooltip.textContent = entry.getAttribute('aria-label');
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

  const tabs = [detailsTab, jobsTab, reviewTab, historyTab];
  function activateTab(tab: HTMLButtonElement): void {
    for (const [index, button] of tabs.entries()) {
      button.setAttribute('aria-selected', String(button === tab));
      button.tabIndex = button === tab ? 0 : -1;
      [details, jobsPanel, review, history][index].hidden = button !== tab;
    }
    actions.hidden = tab === jobsTab;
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
    try {
      const entries = await request<RevisionSummary[]>(project, itemPath(item) + '/history' + query());
      if (requestGeneration !== generation) return;
      historyPicker.replaceChildren(...entries.map((entry) => new Option(
        `Version ${entry.version} · Revision ${entry.revision_number} · ${entry.discarded ? 'Discarded' : entry.latest_in_version ? statusLabels[entry.status] : 'Earlier revision'}`, entry.revision_id,
      )));
      if (historicalRevision) historyPicker.value = historicalRevision;
      historyOpen.disabled = false;
      feedback(historyMessage, '');
    } catch (error) {
      if (requestGeneration === generation) feedback(historyMessage, (error as Error).message, true);
    }
  }

  function itemPath(item: Selection): string {
    if (item.kind === 'milestone') return '/milestones' + (item.id ? '/' + item.id : '');
    return '/milestones/' + item.milestoneId + '/checkpoints' + (item.id ? '/' + item.id : '');
  }

  async function request<T>(project: Project, path: string, init?: RequestInit): Promise<T> {
    const response = await fetch('/api/projects/' + project.id + path, init);
    if (response.status === 401) throw new Error('Your session expired. Reload the page to sign in.');
    if (response.status === 413) throw new Error('Roadmap request is too large.');
    if (response.headers.get('Content-Type')?.startsWith('application/json')) {
      const body = await response.json();
      if (response.ok) return body;
      if (typeof body.error === 'string') throw new Error(body.error);
    }
    throw new Error('Roadmap is unavailable. Try again.');
  }

  function setBusy(value: boolean): void {
    busy = value;
    if (value) {
      roadmapRefresh?.abort();
      openingItemPath = '';
    }
    details.disabled = review.disabled = save.disabled = addCheckpoint.disabled = value;
    addCheckpointVersion.disabled = draftVersion.disabled = historyCurrent.disabled = release.disabled = value;
    discard.disabled = setAside.disabled = resume.disabled = value;
    checkCandidate.disabled = accept.disabled = retryAcceptance.disabled = value;
    for (const button of restartForm.querySelectorAll('button')) button.disabled = value;
    filter.disabled = value || !loaded;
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

  function showEditor(item?: Selection, itemRecord?: Milestone | Checkpoint, preserveTab = false): void {
    showRevisionPending(false);
    acceptance = null;
    acceptancePanel.hidden = true;
    acceptanceNote.value = '';
    acceptanceError.textContent = '';
    if (restartDialog.open) restartDialog.close();
    currentGit = undefined;
    discard.hidden = setAside.hidden = resume.hidden = true;
    gitStatus.hidden = true;
    feedback(gitStatus, '');
    selection = item;
    record = itemRecord;
    if (current && itemRecord) writePreference('roadmap-selection:' + current.id, itemRecord.id);
    updateTreeSelection();
    updateEditor(item, itemRecord);
    const checkpoint = itemRecord && 'revision_id' in itemRecord ? itemRecord : undefined;
    jobs.select(current, checkpoint?.revision_id, Boolean(checkpoint?.discarded || checkpoint?.released_at || historicalRevision));
    jobs.setCodeWorkspace();
    if (!preserveTab) activateTab(detailsTab);
  }

  function showRevisionPending(pending: boolean): void {
    const text = pending ? ' · Newer revision available. Unsaved edits stay with this revision.' : '';
    if (revisionMessage.textContent !== text) revisionMessage.textContent = text;
  }

  function hasDefinitionDraft(checkpoint: Checkpoint): boolean {
    return number.valueAsNumber !== checkpoint.number || title.value !== checkpoint.title ||
      definitionControls.some(({ key, field }) => field.value !== (checkpoint[key] ?? ''));
  }

  function updateEditor(item?: Selection, itemRecord?: Milestone | Checkpoint,
    previous?: Milestone | Checkpoint): void {
    const isCheckpoint = item?.kind === 'checkpoint';
    const checkpoint = itemRecord && 'revision_id' in itemRecord ? itemRecord : undefined;
    const canWrite = !locked && !historicalRevision && developmentView(checkpoint);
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
        checkpoint.base_commit && `Base ${checkpoint.base_commit}`,
        checkpoint.latest_in_version && checkpoint.released_at && 'Published', historicalRevision && 'Selected revision',
        !editable && 'Read-only', checkpoint.revision_reason && `Revision reason: ${checkpoint.revision_reason}`,
        checkpoint.discard_reason && `Discard reason: ${checkpoint.discard_reason}`]
        .filter(Boolean).join(' · ')
      : itemRecord && branch
        ? [statusLabels[branch.status], formatProgress(branch.progress), !editable && 'Read-only'].filter(Boolean).join(' · ')
        : itemRecord && !editable ? 'Read-only' : '';
    form.hidden = !item;
    reviewTab.hidden = !isCheckpoint;
    historyTab.hidden = !checkpoint;
    jobsTab.hidden = !checkpoint;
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
    for (const { key, field } of definitionControls) {
      updateValue(field, checkpoint?.[key] ?? '', previousCheckpoint?.[key] ?? '');
      field.readOnly = !editable;
    }
    number.readOnly = title.readOnly = !editable || checkpoint?.metadata_editable === false;
    description.readOnly = !editable;
    release.hidden = !canWrite || !checkpoint || (!editable && !(checkpoint.set_aside &&
      checkpoint.status === 'concept' && !checkpoint.released_at &&
      (oldestUnpublished()?.release_scope ? oldestUnpublished()?.id : latest?.id) === checkpoint.project_version_id));
    if (checkpoint && oldestUnpublished()?.release_scope) {
      release.hidden ||= oldestUnpublished()?.id !== checkpoint.project_version_id ||
        versions.some(version => version.release && version.release.state !== 'published');
    }
    release.textContent = checkpoint?.set_aside ? 'Release new revision on current main branch' : 'Release for development';
    save.hidden = !editable;
    save.textContent = item?.id ? 'Save changes' : isCheckpoint ? 'Create checkpoint' : 'Create milestone';
    addCheckpoint.hidden = !canWrite || !item?.id || isCheckpoint || Boolean(latest?.released_at);
    addCheckpointVersion.hidden = !targets.length;
    addCheckpointVersion.textContent = targets.length === 1
      ? `Create checkpoint version for ${targets[0].version}` : 'Create checkpoint version';
    historyCurrent.hidden = !historicalRevision;
  }

  function showGit(operation: GitOperation): void {
    currentGit = operation;
    const checkpoint = record && 'revision_id' in record ? record : undefined;
    const active = checkpoint?.status === 'in_progress' && checkpoint.latest_in_version &&
      !checkpoint.released_at && !locked && developmentView(checkpoint) && !historicalRevision;
    const canDiscard = active && !checkpoint.discarded && !operation.set_aside && operation.status === 'succeeded' &&
      ![...acceptanceApplying, ...acceptancePending].includes(acceptance?.state ?? '');
    discard.hidden = setAside.hidden = !canDiscard;
    resume.hidden = !active || !operation.replaces_operation_id || operation.status !== 'unclear';
    if (operation.set_aside) {
      jobs.select(current, checkpoint?.revision_id, true);
      jobs.setCodeWorkspace();
      acceptancePanel.hidden = true;
    }
    gitStatus.hidden = false;
    const label = operation.set_aside
      ? operation.status === 'succeeded' ? 'Worktree and branch removal confirmed' : 'Set aside · ' + gitLabels[operation.status]
      : checkpoint?.discarded ? 'Historical Git assignment' : gitLabels[operation.status];
    const text = [label, operation.detail,
      `${operation.repository_path} · ${operation.main_branch}`,
      operation.base_commit && `Base ${operation.base_commit}`,
      !operation.set_aside && operation.status !== 'failed' && operation.branch,
      !operation.set_aside && operation.status !== 'failed' && operation.worktree,
      `Operation ${operation.id}`].filter(Boolean).join(' · ');
    if (operation.status === 'queued' || operation.status === 'dispatched') pendingFeedback(gitStatus, text);
    else feedback(gitStatus, text, operation.status === 'failed' || operation.status === 'unclear');
  }

  function showAcceptance(checkpoint: Checkpoint, operation: Acceptance | null): void {
    acceptance = operation;
    if (currentGit?.set_aside) return;
    const active = checkpoint.status === 'in_progress' && checkpoint.latest_in_version &&
      !checkpoint.discarded && !checkpoint.released_at && !locked && developmentView(checkpoint) && !historicalRevision;
    const state = operation?.state ?? '';
    acceptancePanel.hidden = !active && !operation;
    checkCandidate.hidden = !active || !['', 'ready', 'stale', 'inspect_failed'].includes(state);
    checkCandidate.textContent = state === 'ready' ? 'Check candidate again' : 'Check candidate';
    accept.hidden = acceptanceTest.hidden = !active || state !== 'ready';
    acceptanceInstructions.textContent = checkpoint.practical_test;
    retryAcceptance.hidden = !active || state !== 'blocked';
    if (state === 'completed') gitStatus.hidden = true;
    if (acceptanceApplying.includes(state) || acceptancePending.includes(state)) {
      discard.hidden = setAside.hidden = true;
      jobs.setCodeWorkspace();
    }
    const labels: Record<string, string> = {
      inspect_queued: 'Candidate check queued',
      inspecting: 'Checking candidate',
      inspect_failed: 'Candidate check blocked',
      ready: 'Candidate checked. Run the practical test before accepting.',
      stale: 'Candidate check is stale',
      apply_queued: 'Acceptance queued',
      applying: 'Acceptance in progress',
      blocked: 'Acceptance blocked',
      completed: 'Git consolidation and worktree cleanup confirmed',
    };
    const text = [labels[state], operation?.detail, operation?.base_commit && 'Base ' + operation.base_commit,
      operation?.candidate_head && 'Candidate HEAD ' + operation.candidate_head,
      operation?.candidate_tree && 'Candidate tree ' + operation.candidate_tree,
      operation?.target_commit && 'Target commit ' + operation.target_commit,
      operation?.note && 'Note: ' + operation.note].filter(Boolean).join(' · ');
    if (acceptancePending.includes(state)) pendingFeedback(acceptanceStatus, text);
    else feedback(acceptanceStatus, text, ['blocked', 'inspect_failed', 'stale'].includes(state));
  }

  async function submitAcceptance(action: 'prepare-acceptance' | 'accept' | 'retry-acceptance'): Promise<void> {
    const [project, item, checkpoint, checked] = [current, selection, record, acceptance] as const;
    if (busy || !project || !item || !checkpoint || !('revision_id' in checkpoint)) return;
    if (action !== 'prepare-acceptance' && !checked) return;
    const currentGeneration = generation;
    setBusy(true);
    try {
      const body = action === 'prepare-acceptance' ? { revision_id: checkpoint.revision_id } : {
        revision_id: checkpoint.revision_id, id: checked!.id, attempt: checked!.attempt, base_commit: checked!.base_commit,
        candidate_head: checked!.candidate_head, candidate_tree: checked!.candidate_tree, target_tree: checked!.target_tree,
        ...(action === 'accept' ? { note: acceptanceNote.value } : {}),
      };
      const operation = await request<Acceptance>(project, itemPath(item) + '/' + action, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      if (currentGeneration !== generation || record !== checkpoint) return;
      acceptanceError.textContent = '';
      showAcceptance(checkpoint, operation);
    } catch (error) {
      if (currentGeneration === generation && record === checkpoint) acceptanceError.textContent = (error as Error).message;
    } finally {
      if (currentGeneration === generation) setBusy(false);
    }
  }

  checkCandidate.addEventListener('click', () => void submitAcceptance('prepare-acceptance'));
  accept.addEventListener('click', () => void submitAcceptance('accept'));
  retryAcceptance.addEventListener('click', () => void submitAcceptance('retry-acceptance'));

  function titleFor(item: Selection, record: Pick<Milestone, 'number' | 'title'>): string {
    const prefix = item.kind === 'milestone' ? `M${record.number}`
      : `M${branches.find((branch) => branch.id === item.milestoneId)?.number}.${record.number}`;
    return `${prefix} – ${record.title}`;
  }

  function updateEntryLabel(button: HTMLButtonElement, label: string): void {
    if (button.getAttribute('aria-label') === label) return;
    button.setAttribute('aria-label', label);
    if (button === tooltipEntry) showTooltip(button);
  }

  function updateCodeTree(byCheckpoint: Map<string, CodeTreeJob[]>): void {
    for (const [checkpoint, { list, toggle, item }] of codeLists) {
      const rows = byCheckpoint.get(checkpoint) ?? [];
      const existing = new Map(Array.from(list.children, node => [(node as HTMLElement).dataset.jobId, node as HTMLLIElement]));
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
          title.textContent = job.title;
          button.append(icon, title);
          button.addEventListener('click', async () => {
            if (busy) return;
            if (selection?.id !== item.id || historicalRevision || !record) await select(item);
            if (selection?.id === item.id && record && !historicalRevision) {
              activateTab(jobsTab);
              jobs.open(job.id);
            }
          });
          row.append(button);
        }
        existing.delete(job.id);
        const button = row.querySelector('button')!;
        button.disabled = busy;
        const icon = button.firstElementChild as HTMLElement;
        icon.className = job.status === 'running' ? 'job-status dg-spinner' : 'job-status';
        icon.dataset.status = job.status;
        updateEntryLabel(button, [job.title, jobStatusLabel(job.status)].join(' · '));
        if (list.children[index] !== row) list.insertBefore(row, list.children[index] ?? null);
      }
      for (const row of existing.values()) {
        if (tooltipEntry && row.contains(tooltipEntry)) hideTooltip();
        row.remove();
      }
      list.hidden = !rows.length || collapsed.has(checkpoint);
      toggle.hidden = !rows.length;
      toggle.disabled = busy;
    }
  }

  async function refreshRoadmap(): Promise<void> {
    const project = current;
    if (!project || sidebar.hidden || !loaded || busy || openingItemPath || roadmapRefresh) return;
    const controller = new AbortController();
    roadmapRefresh = controller;
    const init = { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(4500)]) };
    const requestGeneration = generation;
    const item = selection;
    const previous = record;
    const view = treeQuery();
    const valid = () => generation === requestGeneration && !init.signal.aborted;
    const code = new Map<string, CodeTreeJob[]>();
    let codePending = false;
    const applyCodeTree = () => {
      if (!codePending || !valid()) return;
      codePending = false;
      updateCodeTree(code);
    };
    try {
      const result = await request<RoadmapBranch[]>(project, '/roadmap' + view +
        (view ? '&' : '?') + 'include=code-jobs', init);
      if (!valid()) return;
      const latest = result.map(branch => ({ ...branch, checkpoints: branch.checkpoints.map(({ code_jobs, ...checkpoint }) => {
        code.set(checkpoint.id, code_jobs ?? []);
        return checkpoint;
      }) }));
      codePending = true;

      if (item?.kind === 'checkpoint' && item.id && previous && 'revision_id' in previous) {
        const path = itemPath(item);
        const checkpoint = await request<Checkpoint>(project, path + query(historicalRevision || undefined), init);
        if (!valid()) return;
        const revision = query(checkpoint.revision_id);
        const operation = await request<GitOperation | null>(project, path + '/git' + revision, init);
        if (!valid()) return;
        const checked = operation?.status === 'succeeded' && !operation.set_aside
          ? await request<Acceptance | null>(project, path + '/acceptance' + revision, init) : null;
        if (!valid()) return;

        // The separate reads can straddle a status transition. Apply them together on the next pass.
        const row = latest.find(branch => branch.id === item.milestoneId)?.checkpoints.find(row => row.id === item.id);
        if (!historicalRevision) {
          if (row && row.status !== checkpoint.status) return;
          if (checkpoint.status === 'in_progress' && (operation?.status === 'failed' ||
              (operation?.set_aside && operation.status === 'succeeded') || checked?.state === 'completed')) return;
          if (checkpoint.status === 'concept' && !checkpoint.set_aside && operation && operation.status !== 'failed') return;
          if (operation?.status === 'succeeded' && !operation.set_aside && !checkpoint.base_commit) return;
        }

        const treeChanged = updateTree(latest, applyCodeTree);
        const revisionChanged = checkpoint.revision_id !== previous.revision_id;
        // The displayed record and job endpoint own the drafts until the editor is clean.
        const defer = revisionChanged && (hasDefinitionDraft(previous) || jobs.hasDraft() || restartDialog.open ||
          (!acceptancePanel.hidden && !acceptanceTest.hidden && acceptanceNote.value !== ''));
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
        if (changed || JSON.stringify(operation ?? undefined) !== JSON.stringify(currentGit) ||
            JSON.stringify(checked) !== JSON.stringify(acceptance)) {
          jobs.select(project, checkpoint.revision_id, Boolean(
            checkpoint.discarded || checkpoint.released_at || historicalRevision || operation?.set_aside));
          acceptance = checked;
          if (operation) showGit(operation);
          else {
            currentGit = undefined;
            gitStatus.hidden = discard.hidden = setAside.hidden = resume.hidden = true;
          }
          if (operation?.status === 'succeeded' && !operation.set_aside) showAcceptance(checkpoint, checked);
          else acceptancePanel.hidden = true;
          jobs.setCodeWorkspace(discard.hidden ? undefined : operation?.workspace_id);
        }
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
    updateEntryLabel(button, [label, statusLabels[itemRecord.status], percentage].filter(Boolean).join(' · '));
    if (value && 'progress' in itemRecord) value.textContent = formatPercent(itemRecord.progress);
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
    }
    return true;
  }

  function renderTree(applyCodeTree?: () => void): void {
    const focusKey = (button: Element) => button.getAttribute('data-id') ?? button.getAttribute('aria-controls') ??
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
      updateTreeEntry(button, item, record);
      button.addEventListener('click', () => void select(item));
      const row = document.createElement('div');
      row.className = 'roadmap-branch';
      row.append(button);
      li.append(row);
      return li;
    }

    function addBranch(li: HTMLLIElement, id: string, label: string, children: HTMLUListElement): HTMLButtonElement {
      const toggle = document.createElement('button');
      toggle.className = 'roadmap-toggle';
      toggle.type = 'button';
      toggle.setAttribute('aria-controls', children.id);
      function showChildren(): void {
        const expanded = !collapsed.has(id);
        children.hidden = toggle.hidden || !expanded;
        toggle.textContent = expanded ? '▾' : '▸';
        toggle.setAttribute('aria-expanded', String(expanded));
        toggle.setAttribute('aria-label', `${expanded ? 'Collapse' : 'Expand'} ${label}`);
      }
      toggle.addEventListener('click', () => {
        if (collapsed.has(id)) collapsed.delete(id);
        else collapsed.add(id);
        if (current) writePreference('roadmap-collapsed:' + current.id, [...collapsed].join(' '));
        if (tooltipEntry && children.contains(tooltipEntry)) hideTooltip();
        showChildren();
      });
      showChildren();
      li.firstElementChild!.prepend(toggle);
      li.append(children);
      return toggle;
    }

    tree.replaceChildren(...branches.map((branch) => {
      const li = entry({ kind: 'milestone', id: branch.id }, branch);
      if (branch.checkpoints.length) {
        const children = document.createElement('ul');
        children.id = 'milestone-children-' + branch.id;
        addBranch(li, branch.id, `M${branch.number}`, children);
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

  function updateProgress(): void {
    const counts = branches.reduce<Progress>((sum, branch) => ({
      accepted: sum.accepted + branch.progress.accepted,
      total: sum.total + branch.progress.total,
    }), { accepted: 0, total: 0 });
    const text = loaded ? `${changesOnly ? 'Changes' : versionId ? 'Version' : 'Project'} progress · ${formatProgress(counts)}` : '';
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
    if (!retry && !window.confirm(`Publish product version ${version.version} after verifying its consolidated Git commit?`)) return;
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
    ), ...versions.filter(version => version.release_scope).map(version =>
      new Option(`${version.version} · Changes`, 'changes:' + version.id)));
    filter.value = changesOnly ? 'changes:' + versionId : versionId;
    createMilestone.hidden = locked || Boolean(versionId);
    newVersion.hidden = locked || Boolean(versionId);
    renderRelease();
  }

  function showTreeMessage(): void {
    feedback(treeMessage, branches.length ? '' : versionId ? (changesOnly ? 'No changes in this version.' : 'No checkpoints in this version.') : 'No milestones.');
  }

  async function load(project: Project, reopenId?: string, activateRoadmap = true): Promise<void> {
    const requestGeneration = generation;
    loaded = false;
    progress.textContent = '';
    tree.hidden = true;
    setBusy(true);
    retry.hidden = true;
    pendingFeedback(treeMessage, 'Loading roadmap…');
    try {
      const [treeResult, versionResult] = await Promise.all([
        request<RoadmapBranch[]>(project, '/roadmap' + treeQuery()),
        request<ProductVersion[]>(project, '/versions'),
      ]);
      if (requestGeneration !== generation) return;
      branches = treeResult;
      versions = versionResult;
      loaded = true;
      renderVersions();
      renderTree();
      tree.hidden = false;
      setBusy(false);
      showTreeMessage();
      if (!reopenId) return;
      for (const branch of branches) {
        if (branch.id === reopenId) {
          void select({ kind: 'milestone', id: reopenId }, '', activateRoadmap);
          break;
        }
        if (branch.checkpoints.some(checkpoint => checkpoint.id === reopenId)) {
          void select({ kind: 'checkpoint', id: reopenId, milestoneId: branch.id }, '', activateRoadmap);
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

  async function select(item: Selection, revision = '', activateRoadmap = true): Promise<void> {
    const project = current;
    if (!project || busy || (!item.id && (locked || versionId))) return;
    const requestGeneration = ++generation;
    roadmapRefresh?.abort();
    historicalRevision = revision;
    if (activateRoadmap) openTab();
    const path = item.id ? itemPath(item) + query(revision || undefined) : '';
    if (failedItemPath !== path || !path) feedback(message, '');
    failedItemPath = '';
    openingItemPath = path;
    if (!item.id) {
      showEditor(item);
      number.focus();
      return;
    }

    showEditor();
    selection = item;
    updateTreeSelection();
    heading.textContent = 'Opening roadmap item…';
    try {
      const result = await request<Milestone | Checkpoint>(project, path, { signal: AbortSignal.timeout(15_000) });
      if (requestGeneration !== generation) return;
      showEditor(item, result);
      feedback(message, '');
    } catch (error) {
      if (requestGeneration !== generation) return;
      historicalRevision = '';
      failedItemPath = path;
      showEditor();
      feedback(message, (error as Error).message, true);
    } finally {
      if (requestGeneration === generation) openingItemPath = '';
    }
    void refreshRoadmap();
  }

  filter.addEventListener('change', () => {
    if (!current || busy) return;
    ++generation;
    openingItemPath = '';
    failedItemPath = '';
    changesOnly = filter.value.startsWith('changes:');
    versionId = changesOnly ? filter.value.slice('changes:'.length) : filter.value;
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
    void load(current, reopen);
  });

  newVersion.addEventListener('click', () => {
    if (locked || busy || versionId) return;
    versionName.value = '';
    versionForm.hidden = false;
    feedback(versionMessage, '');
    versionName.focus();
  });
  versionForm.querySelector('#product-version-cancel')!.addEventListener('click', () => {
    versionForm.hidden = true;
    newVersion.focus();
  });
  versionForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const project = current;
    if (!project || locked || busy || versionId) return;
    const requestGeneration = ++generation;
    setBusy(true);
    try {
      await request<ProductVersion>(project, '/versions', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ version: versionName.value }),
      });
      if (requestGeneration !== generation) return;
      versionForm.hidden = true;
      feedback(versionMessage, 'Product version created.');
      const reopen = selection?.id;
      historicalRevision = '';
      showEditor();
      await load(project, reopen);
    } catch (error) {
      if (requestGeneration === generation) feedback(versionMessage, (error as Error).message, true);
    } finally {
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
      feedback(message, 'Checkpoint version created.');
    } catch (error) {
      if (requestGeneration === generation) feedback(message, (error as Error).message, true);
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
    if (current) void load(current, selection?.id ?? readPreference('roadmap-selection:' + current.id) ?? undefined, Boolean(selection));
  });

  release.addEventListener('click', async () => {
    const project = current;
    const item = selection;
    const checkpoint = record;
    if (!project || !item?.id || !checkpoint || !('revision_id' in checkpoint) || busy || release.hidden) return;
    if (hasDefinitionDraft(checkpoint)) {
      feedback(message, 'Save your changes before releasing the checkpoint.', true);
      return;
    }
    const requestGeneration = ++generation;
    setBusy(true);
    try {
      const operation = await request<GitOperation>(project, itemPath(item) + '/git', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ project_version_id: checkpoint.project_version_id, revision_id: checkpoint.revision_id }),
      });
      if (requestGeneration !== generation) return;
      const started = operation.revision_id === checkpoint.revision_id
        ? { ...checkpoint, status: 'in_progress' as const, editable: false, metadata_editable: false }
        : await request<Checkpoint>(project, itemPath(item) + query());
      if (requestGeneration !== generation) return;
      feedback(message, '');
      showEditor(item, started, true);
      showGit(operation);
      const latestTree = await request<RoadmapBranch[]>(project, '/roadmap' + treeQuery());
      if (requestGeneration === generation) {
        branches = latestTree;
        renderTree();
      }
    } catch (error) {
      if (requestGeneration === generation) feedback(message, (error as Error).message, true);
    } finally {
      if (requestGeneration === generation) setBusy(false);
    }
  });

  function openDiscardDialog(aside: boolean): void {
    const checkpoint = record;
    if (busy || (aside ? setAside.hidden : discard.hidden) || !checkpoint || !('revision_id' in checkpoint)) return;
    settingAside = aside;
    restartRevision = checkpoint.revision_id;
    restartHeading.textContent = aside ? `Set revision ${checkpoint.revision_number} aside to Planned`
      : `Discard revision ${checkpoint.revision_number} and start revision ${checkpoint.revision_number + 1}`;
    restartConfirm.textContent = aside ? 'Discard implementation and set aside' : 'Discard and start new revision';
    restartDefinition.hidden = restartDefinition.disabled = aside;
    restartReason.value = '';
    restartMessage.textContent = '';
    for (const { key, field } of restartControls) field.value = checkpoint[key] ?? '';
    if (!aside) restartDefinition.append(restartFields);
    restartDialog.showModal();
    restartReason.focus();
  }
  discard.addEventListener('click', () => openDiscardDialog(false));
  setAside.addEventListener('click', () => openDiscardDialog(true));
  restartForm.querySelector('#revision-restart-cancel')!.addEventListener('click', () => restartDialog.close());
  restartDialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
  restartDialog.addEventListener('close', () => { if (!restartDialog.open) restartFields.remove(); });

  restartForm.addEventListener('submit', async event => {
    event.preventDefault();
    const [project, item, checkpoint] = [current, selection, record] as const;
    if (busy || (settingAside ? setAside.hidden : discard.hidden) || !project || !item?.id || !checkpoint || !('revision_id' in checkpoint)) return;
    if (restartRevision !== checkpoint.revision_id) {
      restartMessage.textContent = 'The revision changed. Reopen this dialog to review the current revision.';
      return;
    }
    const requestGeneration = generation;
    setBusy(true);
    try {
      if (settingAside) {
        const queued = await request<GitOperation>(project, itemPath(item) + '/set-aside', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ revision_id: checkpoint.revision_id, confirm_discard: true, reason: restartReason.value }),
        });
        if (requestGeneration !== generation) return;
        restartDialog.close();
        showGit(queued);
        return;
      }
      const next = await request<Checkpoint>(project, itemPath(item) + '/discard', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          revision_id: checkpoint.revision_id, reason: restartReason.value,
          definition: Object.fromEntries(restartControls.map(({ key, field }) => [key, field.value])),
        }),
      });
      if (requestGeneration !== generation) return;
      showEditor(item, next);
      feedback(message, `Revision ${next.revision_number} created.`);
    } catch (error) {
      if (requestGeneration === generation) restartMessage.textContent = (error as Error).message;
    } finally {
      if (requestGeneration === generation) setBusy(false);
    }
  });

  resume.addEventListener('click', async () => {
    const [project, item, checkpoint, operation] = [current, selection, record, currentGit] as const;
    if (busy || resume.hidden || !project || !item?.id || !checkpoint || !('revision_id' in checkpoint) || !operation ||
        !window.confirm(operation.set_aside ? 'Recheck the Git state and continue the confirmed worktree and branch removal?'
          : 'Recheck the Git state and continue the verified restart for this revision?')) return;
    const requestGeneration = generation;
    setBusy(true);
    try {
      const queued = await request<GitOperation>(project, itemPath(item) + '/resume', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision_id: checkpoint.revision_id, attempt: operation.attempt }),
      });
      if (requestGeneration !== generation) return;
      feedback(message, '');
      showGit(queued);
    } catch (error) {
      if (requestGeneration === generation) feedback(message, (error as Error).message, true);
    } finally {
      if (requestGeneration === generation) setBusy(false);
    }
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const project = current;
    const item = selection;
    if (!project || !item || locked || busy || form.hidden || save.hidden) return;
    // Details can be hidden when submitting from Review.
    if (!number.checkValidity() || !title.checkValidity()) {
      activateTab(detailsTab);
      form.reportValidity();
      return;
    }
    const fields = {
      number: number.valueAsNumber, title: title.value,
      ...(item.kind === 'milestone' ? { description: description.value }
        : {
          ...Object.fromEntries(definitionControls.map(({ key, field }) => [key, field.value])),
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
      feedback(message, item.id ? 'Changes saved.' : item.kind === 'milestone' ? 'Milestone created.' : 'Checkpoint created.');
    } catch (error) {
      if (requestGeneration === generation) feedback(message, (error as Error).message, true);
    } finally {
      if (requestGeneration === generation) setBusy(false);
    }
  });

  return (project) => {
    if (current?.id === project?.id && current?.archived === project?.archived && current?.readonly === project?.readonly) return;
    ++generation;
    current = project;
    openingItemPath = '';
    failedItemPath = '';
    locked = Boolean(project?.archived || project?.readonly);
    branches = [];
    versions = [];
    versionId = '';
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
    mode.textContent = [project?.archived && 'Archived', project?.readonly && 'Read-only'].filter(Boolean).join(' · ');
    mode.hidden = !locked;
    feedback(message, '');
    if (project) void load(project, readPreference('roadmap-selection:' + project.id) ?? undefined, false);
  };
}
