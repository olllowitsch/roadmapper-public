import { feedback } from './feedback.mjs';
import type { PlanningReview, listRoadmapPlanning } from './roadmap-planner.js';
import type { PlanningSelection } from './planning-snapshot.js';
import type { PlanningTest } from './planning-proposals.js';
import type { Project } from './projects.js';
import type { RoadmapBranch } from './roadmap.js';

type Context = {
  project: Project; branches: RoadmapBranch[]; versionId: string;
  selection?: { kind: 'checkpoint' | 'milestone'; id?: string };
};
type History = Awaited<ReturnType<typeof listRoadmapPlanning>>;
const prefix = '/planning-reviews';
const testFields = [
  ['preconditions', 'Preconditions'], ['action', 'Action'], ['expected_result', 'Expected result'], ['evidence', 'Evidence'],
] as const;

export function mountRoadmapPlanner(context: () => Context | undefined,
  request: <T>(project: Pick<Project, 'id'>, path: string, init?: RequestInit) => Promise<T>,
  select: (milestone: string, checkpoint?: string, revision?: string) => void, activate: () => void) {
  const dialog = document.querySelector<HTMLDialogElement>('#planning-review-dialog')!;
  const openButton = document.querySelector<HTMLButtonElement>('#planning-review-open')!;
  const form = dialog.querySelector<HTMLFormElement>('form')!;
  const scope = dialog.querySelector<HTMLSelectElement>('#planning-review-scope')!;
  const target = dialog.querySelector<HTMLSelectElement>('#planning-review-target')!;
  const model = dialog.querySelector<HTMLInputElement>('#planning-review-model')!;
  const modelName = dialog.querySelector<HTMLInputElement>('#planning-review-model-name')!;
  const effort = dialog.querySelector<HTMLSelectElement>('#planning-review-effort')!;
  const profile = dialog.querySelector<HTMLFieldSetElement>('#planning-review-profile')!;
  const history = dialog.querySelector<HTMLSelectElement>('#planning-review-history')!;
  const runButton = dialog.querySelector<HTMLButtonElement>('#planning-review-run')!;
  const refresh = dialog.querySelector<HTMLButtonElement>('#planning-review-refresh')!;
  const rerun = dialog.querySelector<HTMLButtonElement>('#planning-review-rerun')!;
  const message = dialog.querySelector<HTMLElement>('#planning-review-message')!;
  const results = dialog.querySelector<HTMLElement>('#planning-review-result')!;
  let selected: Context | undefined;
  let review: PlanningReview | undefined;
  let busy = false;

  function paragraph(parent: HTMLElement, value: string) {
    const node = document.createElement('p');
    node.textContent = value;
    parent.append(node);
  }

  function button(parent: HTMLElement, title: string, action: () => void) {
    const node = document.createElement('button');
    node.type = 'button';
    node.textContent = title;
    node.onclick = action;
    parent.append(node);
  }

  function controls() {
    scope.disabled = target.disabled = history.disabled = busy;
    profile.disabled = busy || !model.checked;
    model.disabled = busy || !selected || selected.project.readonly || selected.project.archived;
    runButton.disabled = busy || !selected || scope.value !== 'project' && !target.value;
    refresh.disabled = rerun.disabled = busy || !review?.id;
    results.querySelectorAll('button').forEach(button => { button.disabled = busy; });
  }

  function updateTargets() {
    const branches = selected?.branches ?? [];
    const hidden = scope.value === 'project';
    target.hidden = dialog.querySelector<HTMLLabelElement>('label[for="planning-review-target"]')!.hidden = hidden;
    target.replaceChildren(...branches.flatMap(milestone => scope.value === 'milestone'
      ? [new Option(`M${milestone.number} · ${milestone.title}`, milestone.id)]
      : milestone.checkpoints.map(item => new Option(`M${milestone.number}.${item.number} · ${item.title}`, item.id))));
    if (selected?.selection?.kind === scope.value && target.querySelector(`option[value="${selected.selection.id}"]`))
      target.value = selected.selection.id!;
    controls();
  }

  function render(run: PlanningReview) {
    review = run;
    results.replaceChildren();
    paragraph(results, `${run.selection.scope} scope · ${run.created_at} · Rules ${run.rules_ms} ms`);
    if (run.stale) paragraph(results, 'The planning basis changed. Re-evaluate this scope before adopting or applying a proposal.');
    if (run.model) {
      const job = run.model;
      const modelSummary = [job.status, job.profile?.model ?? 'agent model default',
        job.profile?.reasoning_effort ?? 'agent reasoning default',
        job.runtime_ms === null ? 'duration pending or unavailable' : `${job.runtime_ms} ms`,
        job.tokens?.total == null ? 'token usage unavailable' : `${job.tokens.total} tokens${job.tokens.complete ? '' : ' (partial)'}`];
      paragraph(results, `Model review · ${modelSummary.join(' · ')} · Job ${job.id}`);
      if (job.error) paragraph(results, job.error);
    }
    const basis = document.createElement('details');
    const summary = document.createElement('summary');
    summary.textContent = 'Planning basis and source references';
    basis.append(summary);
    paragraph(basis, run.basis_hash);
    for (const version of run.basis.versions) paragraph(basis, `Version ${version.version} · ${version.id}${version.released_at ? ' · released' : ''}`);
    for (const milestone of run.basis.milestones) paragraph(basis, `M${milestone.number} · ${milestone.title} · ${milestone.id}`);
    for (const row of run.basis.checkpoints) {
      paragraph(basis, `${row.label} · ${row.title} · ${row.relation} · ${row.status} · Version ${row.version} · Revision ${row.revision_number} · ${row.id}\nRevision ID ${row.revision_id} · Plan ${row.plan_hash ?? 'unsaved'}${row.base_commit ? ` · Base commit ${row.base_commit}` : ''}${row.references.length ? ` · Roadmap references ${row.references.join(', ')}` : ''}`);
    }
    for (const source of run.basis.documents) paragraph(basis, `Context · ${source.name} · ${source.id} · ${source.updated_at}${source.truncated ? ' · excerpt' : ''}`);
    for (const source of run.basis.findings) paragraph(basis, `REVIEW finding · ${source.id} · Job ${source.review_job_id} · ${source.cause}`);
    for (const source of run.basis.notes) paragraph(basis, `${source.source} result · ${source.id}${source.imported_history ? ' · imported history' : ''}${source.truncated ? ' · excerpt' : ''}`);
    if (Object.values(run.basis.limits).some(Boolean)) paragraph(basis, 'The review uses a limited set of recent findings, results and project documents.');
    if (run.basis.comparison) {
      const prior = run.basis.comparison;
      paragraph(basis, `Compared with review ${prior.review_id}`);
      for (const item of prior.changes) paragraph(basis, `${item.id} · ${item.changed.join(', ')}`);
      for (const id of prior.removed) paragraph(basis, `${id} · left this scope`);
    }
    results.append(basis);
    if (run.proposals.filter(item => item.id.startsWith('R-')).length === 100)
      paragraph(results, 'Showing up to 100 rule-based proposals. Choose a narrower scope to examine more findings.');
    if (!run.proposals.length) paragraph(results, 'No proposals recorded for this review.');
    const labels = new Map(run.basis.checkpoints.map(row => [row.id, row.label]));
    for (const item of run.proposals) {
      const card = document.createElement('article');
      card.dataset.proposal = item.id;
      const heading = document.createElement('h4');
      heading.textContent = `${item.priority} · ${item.category.replaceAll('_', ' ')} · ${item.confidence}${item.id.startsWith('A-') ? ' · model' : ''}`;
      card.append(heading);
      paragraph(card, item.observation);
      paragraph(card, item.recommendation);
      paragraph(card, item.references.map(id => labels.has(id) ? `${labels.get(id)} (${id})` : id).join(' · '));
      const target = run.basis.checkpoints.find(row => row.id === item.target);
      const decision = run.decisions.find(row => row.proposal_id === item.id);
      if (decision) paragraph(card, `Decision · ${decision.decision}`);
      if (decision?.details && 'recommendation' in decision.details && decision.details.recommendation !== item.recommendation)
        paragraph(card, `Adopted wording · ${decision.details.recommendation}`);
      const allowed = run.id && run.writable && !decision;
      const apply = allowed && !run.stale && target?.editable_plan;
      if (item.test) {
        const test = structuredClone(decision?.details && 'test' in decision.details ? decision.details.test : item.test);
        const criterion = target?.criteria.find(entry => entry.id === test.criterion_id);
        paragraph(card, `${test.kind} · ${test.criterion_id} · ${criterion?.text ?? ''}`);
        for (const [field, title] of testFields) {
          if (!apply) {
            paragraph(card, `${title} · ${test[field]}`);
            continue;
          }
          const label = document.createElement('label');
          const input = document.createElement('textarea');
          input.rows = 2;
          input.maxLength = 4000;
          input.value = test[field];
          input.oninput = () => { test[field] = input.value; };
          label.append(title, input);
          card.append(label);
        }
        if (apply) button(card, 'Add test to draft plan', () => decide(run, item.id, { action: 'apply', test }));
      }
      if (allowed && !run.stale && !item.test) {
        const label = document.createElement('label');
        const input = document.createElement('textarea');
        input.rows = 2;
        input.maxLength = 4000;
        input.value = item.recommendation;
        label.append('Adapt recommendation', input);
        card.append(label);
        button(card, 'Record adoption for roadmap editing', () => decide(run, item.id, {
          action: 'adopt', recommendation: input.value,
        }));
      }
      if (allowed) button(card, 'Reject proposal', () => decide(run, item.id, { action: 'reject' }));
      if (target) button(card, 'Open checkpoint', () => {
        dialog.close();
        select(target.milestone_id, target.id, target.revision_id);
      });
      results.append(card);
    }
    controls();
  }

  async function fillHistory(owner: Context, id: string | null) {
    const entries = await request<History>(owner.project, prefix);
    if (owner !== selected || !dialog.open) return;
    history.replaceChildren(new Option('Choose a review', ''), ...entries.map(item =>
      new Option(`${item.selection.scope} · ${item.created_at}${item.model_status ? ' · model ' + item.model_status : ''}`, item.id!)));
    history.value = id ?? '';
  }

  async function perform(task: (owner: Context) => Promise<PlanningReview>) {
    const owner = selected;
    if (!owner || busy) return;
    busy = true;
    controls();
    feedback(message, 'Working…');
    try {
      const next = await task(owner);
      if (owner !== selected || !dialog.open) return;
      render(next);
      await fillHistory(owner, next.id);
      if (owner === selected) feedback(message, '');
    } catch (error) {
      if (owner === selected) feedback(message, (error as Error).message, true);
    } finally {
      if (owner === selected) {
        busy = false;
        controls();
      }
    }
  }

  function post<T>(owner: Context, path: string, data: unknown) {
    return request<T>(owner.project, path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
    });
  }

  function decide(run: PlanningReview, id: string, decision: { action: 'adopt'; recommendation: string } |
    { action: 'apply'; test: PlanningTest } | { action: 'reject' }) {
    void perform(async owner => {
      await post(owner, `${prefix}/${run.id}/proposals/${id}`, decision);
      return request(owner.project, `${prefix}/${run.id}`);
    });
  }

  function start(owner: Context, selection: PlanningSelection, previous?: string) {
    return post<PlanningReview>(owner, prefix, {
      selection, ...(previous && { previous_review_id: previous }),
      ...(model.checked && !owner.project.readonly && !owner.project.archived && {
        profile: { model: modelName.value.trim() || undefined, reasoning_effort: effort.value || undefined },
      }),
    });
  }

  scope.onchange = updateTargets;
  model.onchange = () => { profile.hidden = !model.checked; controls(); };
  form.onsubmit = event => {
    event.preventDefault();
    const version_id = selected?.versionId || undefined;
    const selection: PlanningSelection = scope.value === 'milestone' ? { scope: 'milestone', milestone_id: target.value, version_id }
      : scope.value === 'checkpoint' ? { scope: 'checkpoint', checkpoint_id: target.value, version_id }
        : { scope: 'project', version_id };
    void perform(owner => start(owner, selection));
  };
  history.onchange = () => {
    const id = history.value;
    if (id) void perform(owner => request(owner.project, `${prefix}/${id}`));
  };
  refresh.onclick = () => { void perform(owner => request(owner.project, `${prefix}/${review!.id}`)); };
  rerun.onclick = () => { void perform(owner => start(owner, review!.selection, review!.id!)); };
  dialog.querySelector<HTMLButtonElement>('#planning-review-close')!.onclick = () => dialog.close();
  dialog.addEventListener('close', () => { if (!dialog.open) selected = undefined; });
  openButton.onclick = () => {
    selected = context();
    if (!selected) return;
    busy = false;
    review = undefined;
    form.reset();
    profile.hidden = true;
    scope.value = 'project';
    results.replaceChildren();
    history.replaceChildren(new Option('Choose a review', ''));
    feedback(message, '');
    updateTargets();
    activate();
    dialog.showModal();
    const owner = selected;
    void fillHistory(owner, null).catch(error => {
      if (owner === selected) feedback(message, (error as Error).message, true);
    });
  };
  return {
    close() { if (dialog.open) dialog.close(); },
    updateAvailability() { openButton.disabled = !context(); },
  };
}
