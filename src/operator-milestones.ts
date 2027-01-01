import { z } from 'zod';
import { milestoneDevelopment, startStep } from './development-runs.js';
import { previewProductRelease, requestProductRelease } from './product-releases.js';
import { ProjectError } from './project-error.js';
import type { OperatorActions } from './operator-actions.js';

const version = { project_id: z.uuid(), project_version_id: z.uuid() };
const selection = { ...version, milestone_id: z.uuid() };
const generation = z.int().nonnegative().describe('Copy the current generation from get_development_run.');
const run = { ...selection, id: z.uuid().describe('Milestone run ID from get_development_run.'), generation };
const commit = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const acceptance = z.strictObject({
  ...run, candidate: z.string().regex(/^(?:[a-f0-9]{40}:[a-f0-9]{40}|[a-f0-9]{64}:[a-f0-9]{64})$/)
    .describe('Exact inspected Git head:tree from get_development_run.'),
});
const publication = z.strictObject({ ...version, target_commit: commit.describe('Commit from preview_product_release.'),
  attempt: z.int().positive().max(2147483647).optional().describe('Only for retry of a blocked release.') });

const steps = {
  start_milestone: ['start', 'Freeze the displayed plan and prepare its Git workspace. Auto can continue through VALIDATE.'],
  resume_milestone: ['start', 'Resume a paused or stopped run, retrying an interrupted step if necessary.'],
  start_code: ['start', 'Queue CODE for the prepared milestone.'],
  validate_milestone: ['start', 'Queue an independent VALIDATE for the inspected Git candidate.'],
  pause_milestone: ['pause', 'Pause after the current step. Active work may finish.'],
  stop_milestone: ['stop', 'Stop automatic progress and request cancellation of active milestone jobs.'],
  review_milestone: ['review', 'Queue an optional advisory REVIEW of the current CODE candidate.'],
  correct_milestone: ['correct', 'Queue one CODE correction with the operator instruction, current findings and evidence for affected or unresolved checkpoints. Suggestions and earlier reports are excluded.'],
  set_milestone_auto: ['auto', 'Change automatic progress for this run. Enabling it can start the next job immediately.'],
  accept_milestone: ['accept', 'Personally accept all listed checkpoints and queue Git integration or retry it, including any FAIL, BLOCKED or OPEN findings.'],
} as const;

export function isMilestoneStep(name: string): name is keyof typeof steps {
  return Object.hasOwn(steps, name);
}

type RunView = Awaited<ReturnType<typeof milestoneDevelopment>>;
export function stepBlocker(name: keyof typeof steps, view: RunView, args: Record<string, unknown>) {
  const [action] = steps[name];
  if ((args.id !== undefined && args.id !== view.id) || (args.generation !== undefined && args.generation !== view.generation) ||
      (args.candidate !== undefined && args.candidate !== view.candidate)) return 'The selected run, generation or candidate changed.';
  if (!view.actions.includes(action) || (action === 'start' && name !== startStep(view)))
    return view.detail || 'Unavailable at stage ' + view.stage + '. Refresh get_development_run.';
  if (action === 'auto' && args.auto === view.auto) return 'Choose a different Auto setting.';
}

export async function decisionSummary(name: string, args: unknown) {
  if (name === 'accept_milestone') {
    const input = acceptance.parse(args);
    const view = await milestoneDevelopment(input.project_id, input.milestone_id, input.project_version_id);
    const reason = stepBlocker(name, view, input);
    if (reason) throw new ProjectError(409, reason);
    return { stage: view.stage, candidate: view.candidate, validation_job: view.validation_job,
      checkpoints: view.checkpoints.map(({ number, title, revision, status, criteria }) =>
        ({ number, title, revision, status, criteria: criteria.map(({ id, status }) => ({ id, status })) })) };
  }
  if (name === 'release_product_version') {
    const input = publication.parse(args);
    const preview = await previewProductRelease(input.project_id, input.project_version_id);
    if (preview.target_commit !== input.target_commit || ('attempt' in preview ? preview.attempt : undefined) !== input.attempt)
      throw new ProjectError(409, 'Preview the current release target and attempt.');
    return preview;
  }
}

export function registerMilestones(actions: OperatorActions, requireMcpCredential: () => Promise<void>) {
  for (const [name, [action, effect]] of Object.entries(steps)) {
    const shape = name === 'start_milestone' ? { ...selection, id: z.null(), generation,
      auto: z.boolean().optional().describe('Defaults to the project Auto setting.'),
      access: z.string().trim().max(8000).optional().describe('Required services and permissions. Never enter credentials.') }
      : action === 'auto' ? { ...run, auto: z.boolean() }
      : action === 'correct' ? { ...run, instruction: z.string().trim().min(1).max(32000) }
      : action === 'accept' ? acceptance.shape : run;
    actions.add(name, effect, action === 'accept' ? 'operator' : 'write', shape,
      ({ project_id, milestone_id, project_version_id, ...input }, session) =>
        milestoneDevelopment(project_id, milestone_id, project_version_id,
          { ...input, action, ...(action === 'accept' && { confirmed: true }) },
          { action: name, requireMcpCredential, session }));
  }
  actions.add('preview_product_release', 'Check the release scope, target commit, Git tag and release notes without publishing.',
    'read', version, args => previewProductRelease(args.project_id, args.project_version_id));
  actions.add('release_product_version', 'Queue publication of the approved Git target or retry its blocked attempt.',
    'operator', publication.shape, ({ project_id, project_version_id, attempt, target_commit }, session) =>
      requestProductRelease(project_id, project_version_id, attempt, { session, target_commit }));
}
