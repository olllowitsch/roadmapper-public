import type { Client } from 'pg';
import { ProjectError, requireWritableProject, validateId, withLockedProject } from './projects.js';
import { hasMilestoneReviewOrders } from './milestone-review-order.js';
import { fixesVersionSql } from './milestone-fixes.js';
import { reconcileDevelopmentRun } from './development-runs.js';

export type ReviewPolicy = 'strict' | 'milestone';
export type CheckpointReview = 'run' | 'skip';
export type MilestoneReviewTarget = { choice: CheckpointReview; plan_hash: string };

export const effectiveReviewPolicySql = "coalesce(to_jsonb(m)->>'review_policy',to_jsonb(p)->>'review_policy','strict')";
export const checkpointReviewSql = "coalesce(to_jsonb(c)->>'checkpoint_review','run')";

export async function hasMilestoneReviewPolicy(client: Client) {
  return !!(await client.query('SELECT 1 FROM public.schema_migrations WHERE version=55')).rowCount;
}

export async function currentMilestoneReview(client: Client, operation: string): Promise<MilestoneReviewTarget | undefined> {
  const { rows: [entry] } = await client.query(
    `SELECT b.scope->'targets'->o.position->'milestone_review' AS target
     FROM public.development_run_operations o JOIN public.development_runs b ON b.id=o.run_id
     WHERE o.operation_id=$1 AND to_jsonb(o)->>'invalidated_at' IS NULL
       AND to_jsonb(b)->>'batch_state'='building' AND b.scope->>'milestone_mode'='true'`, [operation]);
  return entry?.target;
}

export async function hasCriticalReproduction(client: Client, revision: string) {
  if (!await hasMilestoneReviewPolicy(client)) return false;
  return !!(await client.query(
    `SELECT 1 FROM public.milestone_review_findings f JOIN public.checkpoint_revisions old ON old.id=f.revision_id
     JOIN public.checkpoint_revisions candidate ON candidate.id=$1 AND candidate.checkpoint_version_id=old.checkpoint_version_id
     WHERE f.critical_confirmed LIMIT 1`, [revision])).rowCount;
}

export async function reviewPolicySettings(client: Client, project: string) {
  if (!await hasMilestoneReviewPolicy(client)) return;
  const { rows: [settings] } = await client.query(
    `SELECT p.review_policy AS mode, coalesce((SELECT jsonb_agg(jsonb_build_object(
        'id',m.id,'milestone_review_enabled',to_jsonb(m)->'milestone_review_enabled','label','M'||m.number||' · '||m.title,'mode',m.review_policy,
        'checkpoints',coalesce((SELECT jsonb_agg(jsonb_build_object('id',c.id,'label','M'||m.number||'.'||c.number||' · '||c.title,
          'choice',c.checkpoint_review) ORDER BY c.number) FROM public.checkpoints c
          WHERE c.milestone_id=m.id AND ${fixesVersionSql} IS NULL),'[]'))
        ORDER BY m.number) FROM public.milestones m WHERE m.project_id=p.id),'[]') AS milestones
      FROM public.projects p WHERE p.id=$1`, [project]);
  return settings;
}

export function changeReviewPolicy(project: string, input: unknown, session?: string) {
  validateId(project, 'project');
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ProjectError(400, 'Choose a review policy.');
  const fields = input as Record<string, unknown>;
  const { milestone, checkpoint, mode, choice, milestone_review_enabled: enabled } = fields;
  if (enabled !== undefined) {
    if (typeof milestone !== 'string' || typeof enabled !== 'boolean' || Object.keys(fields).length !== 2)
      throw new ProjectError(400, 'Choose one milestone and its Milestone REVIEW policy.');
    validateId(milestone, 'milestone');
    return withLockedProject(project, async (client, state) => {
      requireWritableProject(state);
      if (!await hasMilestoneReviewOrders(client)) throw new ProjectError(409, 'Milestone REVIEW requires migration 057.');
      if (!(await client.query('SELECT id FROM public.operator_sessions WHERE id=$1 FOR SHARE', [session])).rowCount)
        throw new ProjectError(401, 'Operator session is no longer active.');
      if (!(await client.query('UPDATE public.milestones SET milestone_review_enabled=$3 WHERE project_id=$1 AND id=$2',
        [project, milestone, enabled])).rowCount) throw new ProjectError(404, 'Milestone not found.');
      await reconcileDevelopmentRun(client, project);
      return reviewPolicySettings(client, project);
    });
  }
  if (Object.keys(fields).some(key => !['milestone','checkpoint','mode','choice'].includes(key)) ||
      (milestone !== undefined && typeof milestone !== 'string') ||
      (checkpoint !== undefined && (typeof checkpoint !== 'string' || typeof milestone !== 'string')) ||
      (checkpoint !== undefined ? mode !== undefined || choice !== 'run' && choice !== 'skip' :
        choice !== undefined || !(mode === 'strict' || mode === 'milestone' || milestone && mode === null))) {
    throw new ProjectError(400, 'Choose a project or milestone mode, or a checkpoint REVIEW choice.');
  }
  if (typeof milestone === 'string') validateId(milestone, 'milestone');
  if (typeof checkpoint === 'string') validateId(checkpoint, 'checkpoint');
  return withLockedProject(project, async (client, state) => {
    requireWritableProject(state);
    if (!await hasMilestoneReviewPolicy(client)) throw new ProjectError(409, 'Review policy requires migration 055.');
    if (!(await client.query('SELECT id FROM public.operator_sessions WHERE id=$1 FOR SHARE', [session])).rowCount)
      throw new ProjectError(401, 'Operator session is no longer active.');
    const updated = checkpoint !== undefined ? await client.query(
      `UPDATE public.checkpoints c SET checkpoint_review=$4 FROM public.milestones m
       WHERE c.id=$3 AND c.milestone_id=m.id AND m.id=$2 AND m.project_id=$1 AND ${fixesVersionSql} IS NULL`,
      [project, milestone, checkpoint, choice]) :
      milestone !== undefined ? await client.query(
        'UPDATE public.milestones SET review_policy=$3 WHERE project_id=$1 AND id=$2', [project, milestone, mode]) :
      await client.query('UPDATE public.projects SET review_policy=$2 WHERE id=$1', [project, mode]);
    if (!updated.rowCount) throw new ProjectError(404, 'Review policy target not found.');
    await reconcileDevelopmentRun(client, project);
    return reviewPolicySettings(client, project);
  });
}
