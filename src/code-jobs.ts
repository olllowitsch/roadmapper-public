import { hasReleaseSchema } from './product-releases.js';
import type { Client } from 'pg';

// Shared by the release decision and the eventual job assignment.
export const definitionSnapshotSql = `(to_jsonb(r) - ARRAY['created_at', 'updated_at', 'discard_reason', 'development_plan', 'plan_release']
       - CASE WHEN to_jsonb(r)->>'advisory_visual_review' IS NULL THEN ARRAY['advisory_visual_review'] ELSE ARRAY[]::text[] END) ||
       jsonb_build_object('checkpoint_id', c.id, 'title', c.title, 'checkpoint_number', c.number,
         'milestone_number', m.number, 'version', pv.version) ||
       CASE WHEN to_jsonb(r)->>'plan_release' IS NULL THEN '{}'::jsonb
         ELSE jsonb_build_object('development_plan', to_jsonb(r)->'development_plan', 'plan_release', to_jsonb(r)->'plan_release') END`;

// Include only the two effective role profiles, never settings for other revisions.
export const roleProfilesSql = `(SELECT jsonb_build_array(
  coalesce(to_jsonb(p)->'ai_profiles'->'checkpoints'->r.id::text->'CODE', to_jsonb(p)->'ai_profiles'->'CODE'),
  coalesce(to_jsonb(p)->'ai_profiles'->'checkpoints'->r.id::text->'REVIEW', to_jsonb(p)->'ai_profiles'->'REVIEW'),
  to_jsonb(p)->'ai_profiles'->'provider_policy'->>'id')
  FROM public.projects p WHERE p.id=pv.project_id)`;

// Scheduling callers hold the project lock. The latest operation must be a successful
// release proof with an unchanged primary workspace assignment.
export async function codeWorktree(client: Client, project: string, revision: string, workspace: string, assigning = false, provisional = false) {
  const { rows: [proof] } = await client.query<{
    role_profiles: unknown[]; id: string; revision_id: string; workspace_id: string; workspace_directory: string; repository_path: string; base_commit: string; milestone_id: string; product_version_id: string; main_branch: string;
    agent_id: string; code_profile: string | null; review_profile: string | null; worktree: string; definition_snapshot: Record<string, unknown>;
  }>(
    `SELECT ${roleProfilesSql} AS role_profiles, m.id AS milestone_id, pv.id AS product_version_id, g.main_branch, g.id, g.revision_id, g.workspace_id, g.workspace_directory, g.repository_path, g.base_commit, g.agent_id,
       to_jsonb(w) ->> 'code_profile' AS code_profile, to_jsonb(w) ->> 'review_profile' AS review_profile,
       g.workspace_directory || '/roadmapper-' || r.id AS worktree,
       ${definitionSnapshotSql} AS definition_snapshot
     FROM public.checkpoint_revisions r
     JOIN public.checkpoint_versions cv ON cv.id = r.checkpoint_version_id AND (cv.status = 'in_progress' OR ($4 AND cv.status='provisional'))
     JOIN public.project_versions pv ON pv.id = cv.project_version_id AND pv.project_id = $1 AND pv.released_at IS NULL
     JOIN public.checkpoints c ON c.id = cv.checkpoint_id
     JOIN public.milestones m ON m.id = c.milestone_id AND m.project_id = $1
     JOIN LATERAL (
       SELECT * FROM public.git_operations WHERE project_id = $1 AND revision_id = r.id
       ORDER BY requested_at DESC, id LIMIT 1 ${assigning ? 'FOR SHARE' : ''}
     ) g ON g.status = 'succeeded' AND g.workspace_id = $3
       AND (to_jsonb(r)->>'plan_release' IS NULL OR g.base_commit = to_jsonb(r)->'plan_release'->>'base_commit')
     JOIN public.workspaces w ON w.id = g.workspace_id AND w.project_id = g.project_id AND w.primary_workspace
       AND w.agent_id = g.agent_id AND w.working_directory = g.workspace_directory
       AND w.repository_path = g.repository_path AND w.main_branch = g.main_branch
     JOIN public.agents a ON a.id = g.agent_id AND a.enabled
     WHERE r.id = $2
     AND (to_jsonb(r)->>'plan_release' IS NULL OR (
       w.id::text = to_jsonb(r)->'plan_release'->>'workspace_id'
       AND w.agent_id::text = to_jsonb(r)->'plan_release'->'workspace'->>'agent_id'
       AND w.working_directory = to_jsonb(r)->'plan_release'->'workspace'->>'working_directory'
       AND w.repository_path = to_jsonb(r)->'plan_release'->'workspace'->>'repository_path'
       AND w.main_branch = to_jsonb(r)->'plan_release'->'workspace'->>'main_branch'
     )) AND NOT EXISTS (
       SELECT 1 FROM public.checkpoint_revisions newer WHERE newer.checkpoint_version_id = cv.id
         AND newer.revision_number > r.revision_number
     ) AND NOT EXISTS (
       ${await hasReleaseSchema(client)
         ? `SELECT 1 FROM public.project_versions earlier WHERE earlier.project_id = $1
             AND earlier.sequence_number < pv.sequence_number AND earlier.released_at IS NULL`
         : `SELECT 1 FROM public.checkpoint_versions newer
            JOIN public.project_versions npv ON npv.id = newer.project_version_id AND npv.project_id = $1
            WHERE newer.checkpoint_id = c.id AND npv.sequence_number > pv.sequence_number`}
     ) ${assigning ? 'FOR SHARE OF a' : ''}`, [project, revision, workspace, provisional]);
  return proof;
}

export const ownReviewSession = (alias: 'j' | 'r' | 'review') => `(${alias}.resume_session_id IS NULL OR EXISTS (
  SELECT 1 FROM public.jobs previous WHERE previous.id=(${alias}.definition_snapshot->'session_binding'->>'source_job')::uuid
    AND previous.executor=${alias}.executor AND (to_jsonb(previous)->'ai_profile'->>'provider')
      IS NOT DISTINCT FROM (to_jsonb(${alias})->'ai_profile'->>'provider')
    AND previous.job_type='REVIEW' AND previous.status='completed'
    AND previous.session_id=${alias}.resume_session_id AND previous.session_id=${alias}.session_id
    AND previous.definition_snapshot->'session_binding'->>'key'=${alias}.definition_snapshot->'session_binding'->>'key'
    AND ((previous.checkpoint_revision_id,previous.git_operation_id)=(${alias}.checkpoint_revision_id,${alias}.git_operation_id)
      OR (${alias}.definition_snapshot->'session_binding'->>'mode' IN ('milestone','product_version','project')
        AND EXISTS (SELECT 1 FROM public.checkpoint_acceptances accepted WHERE accepted.git_operation_id=previous.git_operation_id
          AND previous.checkpoint_revision_id::text=${alias}.definition_snapshot->'session_binding'->>'source_revision'
          AND previous.review_binding->>'candidate'=${alias}.definition_snapshot->'session_binding'->>'accepted_candidate'
          AND accepted.state='completed' AND previous.review_binding->>'candidate'=accepted.candidate_head || ':' || accepted.candidate_tree)))
    AND (previous.project_id,previous.workspace_id,previous.assigned_agent_id)
      = (${alias}.project_id,${alias}.workspace_id,${alias}.assigned_agent_id)))`;
