import type { CheckpointPlan } from './checkpoint-plans.js';
import type { Checkpoint } from './roadmap.js';
import { feedback } from './feedback.mjs';

type Planning = NonNullable<Checkpoint['planning']>;
type WorkPackage = CheckpointPlan['work_packages'][number];
type CoreTest = CheckpointPlan['core_tests'][number];
type Proposal = Awaited<ReturnType<typeof import('./roadmap.js').checkpointPlanProposal>>;
type PlanTarget = { revision_id: string; expected_plan_hash: string | null; expected_definition_hash: string };

const workFields = [
  ['title', 'Title'], ['goal', 'Goal'], ['scope', 'Scope, including relevant interfaces and state transitions'],
  ['out_of_scope', 'Out of scope'], ['verification', 'Verification task'], ['expected_artifacts', 'Expected artifacts'],
] as const;
const testFields = [
  ['preconditions', 'Preconditions'], ['action', 'Action'], ['expected_result', 'Expected result'], ['evidence', 'Required evidence'],
] as const;

export function checkpointPlanEditor(form: HTMLElement,
  save: (plan: CheckpointPlan | null, target: PlanTarget) => Promise<Planning>,
  propose: (target: PlanTarget, job?: string) => Promise<Proposal>) {
  const panel = form.querySelector<HTMLDetailsElement>('#checkpoint-planning')!;
  const status = panel.querySelector<HTMLElement>('#checkpoint-plan-state')!;
  const packages = panel.querySelector('#work-package-rows')!;
  const tests = panel.querySelector('#core-test-rows')!;
  const addPackage = panel.querySelector<HTMLButtonElement>('#work-package-add')!;
  const addTest = panel.querySelector<HTMLButtonElement>('#core-test-add')!;
  const saveButton = panel.querySelector<HTMLButtonElement>('#checkpoint-plan-save')!;
  const remove = panel.querySelector<HTMLButtonElement>('#checkpoint-plan-remove')!;
  const assistant = panel.querySelector<HTMLElement>('#checkpoint-plan-assistant')!;
  const request = panel.querySelector<HTMLButtonElement>('#checkpoint-plan-request')!;
  const load = panel.querySelector<HTMLButtonElement>('#checkpoint-plan-load')!;
  const reset = panel.querySelector<HTMLButtonElement>('#checkpoint-plan-reset')!;
  const proposalState = panel.querySelector<HTMLElement>('#checkpoint-plan-proposal-state')!;
  // M10.60: Save and Remove report their outcome next to the buttons.
  const saveState = panel.querySelector<HTMLElement>('#checkpoint-plan-save-state')!;
  let revision: string | undefined;
  let loaded: Planning | undefined;
  let latest: Planning | undefined;
  let draft: CheckpointPlan = { work_packages: [], core_tests: [] };
  let editable = false;
  let pending = false;
  let dirty = false;
  let proposal: Planning['proposal'];

  function controls() {
    addPackage.hidden = addTest.hidden = saveButton.hidden = !editable;
    remove.hidden = !editable || !loaded?.plan;
    addPackage.disabled = addTest.disabled = remove.disabled = pending;
    saveButton.disabled = pending || !dirty;
    assistant.hidden = !editable;
    request.disabled = pending || dirty || proposal?.status === 'queued' || proposal?.status === 'running';
    load.hidden = proposal?.status !== 'completed' || proposal.stale || proposal.adoptable === false;
    request.textContent = proposal?.adoptable === false ? 'Request new AI proposal' : 'Request AI proposal';
    load.disabled = pending || dirty;
    reset.hidden = !dirty;
    reset.disabled = pending;
    packages.querySelectorAll('fieldset').forEach(field => { field.disabled = pending || !editable; });
    tests.querySelectorAll('fieldset').forEach(field => { field.disabled = pending || !editable; });
  }

  function changed() {
    dirty = true;
    feedback(status, 'Unsaved plan changes.');
    if (!saveState.classList.contains('dialog-error')) feedback(saveState, '');
    controls();
  }

  function label(parent: HTMLElement, name: string, field: HTMLElement) {
    const element = document.createElement('label');
    element.append(name, field);
    parent.append(element);
  }

  function textField(parent: HTMLElement, name: string, value: string, set: (value: string) => void, multiline = true) {
    const field = multiline ? document.createElement('textarea') : document.createElement('input');
    if (field instanceof HTMLTextAreaElement) field.rows = 2;
    field.value = value;
    field.addEventListener('input', () => { set(field.value); changed(); });
    label(parent, name, field);
  }

  function choice(parent: HTMLElement, name: string, value: string, options: [string, string][], set: (value: string) => void) {
    const field = document.createElement('select');
    field.replaceChildren(...options.map(([id, title]) => new Option(title, id)));
    if (value && !options.some(([id]) => id === value)) field.add(new Option('Unavailable · ' + value, value));
    field.value = value;
    field.addEventListener('change', () => { set(field.value); changed(); });
    label(parent, name, field);
  }

  function button(parent: HTMLElement, title: string, action: () => void, disabled = false) {
    if (!editable) return;
    const element = document.createElement('button');
    element.type = 'button';
    element.textContent = title;
    element.disabled = disabled;
    element.addEventListener('click', () => { action(); changed(); render(); });
    parent.append(element);
  }

  function row(parent: Element, title: string) {
    const fieldset = document.createElement('fieldset');
    const legend = document.createElement('legend');
    legend.textContent = title;
    fieldset.append(legend);
    parent.append(fieldset);
    return fieldset;
  }

  function render() {
    packages.replaceChildren();
    tests.replaceChildren();
    draft.work_packages.forEach((item, index) => {
      const field = row(packages, `Work package ${index + 1} · ${item.id}`);
      for (const [key, title] of workFields) textField(field, title, item[key], value => { item[key] = value; }, key !== 'title');
      textField(field, 'Model (blank inherits)', item.model ?? '', value => { item.model = value.trim() || undefined; }, false);
      choice(field, 'Reasoning', item.reasoning_effort ?? '', [['', 'Inherit'],
        ...['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].map(value => [value, value] as [string, string])],
        value => { item.reasoning_effort = value as WorkPackage['reasoning_effort'] || undefined; });
      choice(field, 'Strategy', item.strategy ?? '', [['', 'Inherit'], ['manual', 'Manual'], ['coherent', 'Coherent'], ['focused', 'Focused']],
        value => { item.strategy = value as WorkPackage['strategy'] || undefined; });
      const move = (offset: number) => {
        const to = index + offset;
        const list = draft.work_packages;
        [list[index], list[to]] = [list[to], list[index]];
      };
      button(field, 'Move up', () => move(-1), index === 0);
      button(field, 'Move down', () => move(1), index === draft.work_packages.length - 1);
      const assigned = draft.core_tests.some(test => test.work_package_id === item.id);
      button(field, assigned ? 'Remove after reassigning tests' : 'Remove work package', () => draft.work_packages.splice(index, 1), assigned);
    });
    draft.core_tests.forEach((test, index) => {
      const field = row(tests, 'Core test · ' + test.id);
      choice(field, 'Acceptance criterion', test.criterion_id, [['', 'Choose criterion'],
        ...(loaded?.criteria ?? []).map(item => [item.id, `${item.id} · ${item.text}`] as [string, string])],
        value => { test.criterion_id = value; });
      choice(field, 'Work package', test.work_package_id ?? '', [['', 'Checkpoint-wide'],
        ...draft.work_packages.map(item => [item.id, item.title || item.id] as [string, string])],
        value => { test.work_package_id = value || undefined; });
      choice(field, 'Test type', test.kind ?? '', [['', 'Unspecified'], ['functional', 'Functional'], ['negative', 'Negative']],
        value => { test.kind = value as CoreTest['kind'] || undefined; });
      for (const [key, title] of testFields) textField(field, title, test[key], value => { test[key] = value; });
      button(field, 'Remove core test', () => draft.core_tests.splice(index, 1));
    });
    controls();
  }

  // Stable comparison after the PostgreSQL jsonb round-trip, which reorders keys.
  function canonical(value: unknown): string {
    return JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).filter(([, v]) => v !== undefined).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : item);
  }

  function read(next: Planning | undefined) {
    loaded = next;
    dirty = false;
    draft = next?.plan ? structuredClone(next.plan) : { work_packages: [], core_tests: [] };
    feedback(status, next?.release ? 'Approved · Plan hash ' + next.release.plan_hash :
      next?.plan ? 'Saved draft · Plan hash ' + next.hash : 'No plan saved. A core test plan can be saved on its own.');
    render();
  }

  function showProposal(next: Planning['proposal']) {
    if (JSON.stringify(next) === JSON.stringify(proposal)) return;
    proposal = next;
    const mode = next?.mode === 'milestone' ? ' for private Milestone mode' : next?.mode === 'checkpoint' ? ' for individual release' : '';
    // An invalid result is never loaded or repaired. Show every diagnosis and offer a new request or manual editing.
    if (next?.adoptable === false && !next.stale) feedback(proposalState, `Proposal${mode} not adoptable · ${
      (next.diagnostics ?? []).join(' · ')} · Request a new proposal or edit the plan manually.`, true);
    else feedback(proposalState, !next ? '' : next.stale ? 'Proposal belongs to an earlier definition or draft.' :
      next.status === 'completed' ? `Proposal${mode} ready. Load it to edit or discard it before saving.` : 'Proposal job · ' + next.status);
    controls();
  }

  function target() {
    return { revision_id: revision!, expected_plan_hash: loaded!.hash, expected_definition_hash: loaded!.definition_hash };
  }

  async function submit(plan: CheckpointPlan | null) {
    const before = revision;
    pending = true;
    controls();
    feedback(saveState, plan ? 'Saving plan…' : 'Removing draft plan…');
    const trigger = document.activeElement;
    try {
      const result = await save(plan, target());
      if (before === revision) {
        latest = result;
        if (plan && result.plan && !result.release && canonical(result.plan) === canonical(plan)) {
          // The stored plan equals the editor. Keep the fields, focus, selection and scroll position.
          draft.work_packages.forEach((item, index) => { item.order = index + 1; });
          loaded = result;
          dirty = false;
          feedback(status, 'Saved draft · Plan hash ' + result.hash);
        } else read(result);
        feedback(saveState, plan ? 'Plan saved · hash ' + (result.hash ?? '').slice(0, 12) : 'Draft plan removed.');
        showProposal(result.proposal);
      }
    } catch (error) {
      if (before === revision) feedback(saveState, (plan ? 'Plan not saved · ' : 'Draft plan not removed · ') + (error as Error).message, true);
    } finally {
      pending = false;
      controls();
      // The disabled button lost focus while saving. Keep the keyboard position at the outcome.
      if (before === revision && (trigger === saveButton || trigger === remove) && !panel.contains(document.activeElement)) {
        if (trigger instanceof HTMLButtonElement && !trigger.disabled && !trigger.hidden) trigger.focus({ preventScroll: true });
        else saveState.focus({ preventScroll: true });
      }
    }
  }

  async function suggestion(job?: string) {
    const before = revision;
    pending = true;
    controls();
    try {
      const result = await propose(target(), job);
      if (before !== revision) return;
      if (result.proposal) showProposal(result.proposal);
      if (result.plan && editable) {
        draft = result.plan;
        changed();
        render();
      }
    } catch (error) {
      if (before === revision) feedback(proposalState, (error as Error).message, true);
    } finally {
      pending = false;
      controls();
    }
  }

  addPackage.addEventListener('click', () => {
    draft.work_packages.push({ id: 'WP-' + crypto.randomUUID(), order: draft.work_packages.length + 1,
      title: '', goal: '', scope: '', out_of_scope: '', verification: '', expected_artifacts: '',
      model: undefined, reasoning_effort: undefined, strategy: undefined });
    changed();
    render();
  });
  addTest.addEventListener('click', () => {
    draft.core_tests.push({ id: 'T-' + crypto.randomUUID(), criterion_id: '', preconditions: '', action: '', expected_result: '', evidence: '' });
    changed();
    render();
  });
  saveButton.addEventListener('click', () => void submit({ ...draft,
    work_packages: draft.work_packages.map((item, index) => ({ ...item, order: index + 1 })) }));
  remove.addEventListener('click', () => void submit(null));
  request.addEventListener('click', () => void suggestion());
  load.addEventListener('click', () => void suggestion(proposal?.id));
  reset.addEventListener('click', () => read(latest));

  return {
    hasDraft: () => dirty || pending,
    update(checkpoint: Checkpoint | undefined, canEdit: boolean) {
      const same = revision === checkpoint?.revision_id;
      const next = checkpoint?.planning;
      latest = next;
      const wasEditable = editable;
      editable = canEdit && Boolean(next && !next.release);
      panel.hidden = !next || (!editable && !next.plan);
      revision = checkpoint?.revision_id;
      if (!same) panel.open = Boolean(next?.plan || next?.proposal);
      // Job status can change during editing. Keep the editor and its focus intact.
      if (!same) feedback(saveState, '');
      if (!same || (wasEditable && !editable) || (!dirty && !pending &&
          (next?.hash !== loaded?.hash || next?.definition_hash !== loaded?.definition_hash ||
            JSON.stringify(next?.release) !== JSON.stringify(loaded?.release)))) read(next);
      else if (wasEditable !== editable) render();
      if (!pending || !same) showProposal(next?.proposal);
    },
  };
}
