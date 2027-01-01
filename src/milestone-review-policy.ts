import type { Client } from 'pg';
export type ReviewPolicy = 'strict' | 'milestone';
export type CheckpointReview = 'run' | 'skip';
export type MilestoneReviewTarget = { choice: CheckpointReview; plan_hash: string; per_job?: true; optional?: true };

export const effectiveReviewPolicySql = "coalesce(to_jsonb(m)->>'review_policy',to_jsonb(p)->>'review_policy','strict')";
export const checkpointReviewSql = "coalesce(to_jsonb(c)->>'checkpoint_review','run')";

export async function hasMilestoneReviewPolicy(client: Client) {
  return !!(await client.query('SELECT 1 FROM public.schema_migrations WHERE version=55')).rowCount;
}

export async function hasCriticalReproduction(client: Client, revision: string) {
  if (!await hasMilestoneReviewPolicy(client)) return false;
  return !!(await client.query(
    `SELECT 1 FROM public.milestone_review_findings f JOIN public.checkpoint_revisions old ON old.id=f.revision_id
     JOIN public.checkpoint_revisions candidate ON candidate.id=$1 AND candidate.checkpoint_version_id=old.checkpoint_version_id
     WHERE f.critical_confirmed LIMIT 1`, [revision])).rowCount;
}
