import { hasReleaseSchema } from './product-releases.js';
import type { Client } from 'pg';
import { ProjectError } from './projects.js';

// Scheduling callers hold the project lock. The latest operation must be a successful
// release proof with an unchanged primary workspace assignment.
export async function codeWorktree(client: Client, project: string, revision: string, workspace: string) {
  const { rows: [proof] } = await client.query<{
    id: string; revision_id: string; workspace_directory: string; repository_path: string; base_commit: string;
    agent_id: string; code_profile: string | null; review_profile: string | null; worktree: string; definition_snapshot: Record<string, unknown>;
  }>(
    `SELECT g.id, g.revision_id, g.workspace_directory, g.repository_path, g.base_commit, g.agent_id,
       to_jsonb(w) ->> 'code_profile' AS code_profile, to_jsonb(w) ->> 'review_profile' AS review_profile,
       g.workspace_directory || '/roadmapper-' || r.id AS worktree,
       (to_jsonb(r) - ARRAY['created_at', 'updated_at', 'discard_reason']) ||
       jsonb_build_object('checkpoint_id', c.id, 'title', c.title, 'checkpoint_number', c.number,
         'milestone_number', m.number, 'version', pv.version) AS definition_snapshot
     FROM public.checkpoint_revisions r
     JOIN public.checkpoint_versions cv ON cv.id = r.checkpoint_version_id AND cv.status = 'in_progress'
     JOIN public.project_versions pv ON pv.id = cv.project_version_id AND pv.project_id = $1 AND pv.released_at IS NULL
     JOIN public.checkpoints c ON c.id = cv.checkpoint_id
     JOIN public.milestones m ON m.id = c.milestone_id AND m.project_id = $1
     JOIN LATERAL (
       SELECT * FROM public.git_operations WHERE project_id = $1 AND revision_id = r.id
       ORDER BY requested_at DESC, id LIMIT 1
     ) g ON g.status = 'succeeded' AND g.workspace_id = $3
     JOIN public.workspaces w ON w.id = g.workspace_id AND w.project_id = g.project_id AND w.primary_workspace
       AND w.agent_id = g.agent_id AND w.working_directory = g.workspace_directory
       AND w.repository_path = g.repository_path AND w.main_branch = g.main_branch
     JOIN public.agents a ON a.id = g.agent_id AND a.enabled
     WHERE r.id = $2 AND NOT EXISTS (
       SELECT 1 FROM public.checkpoint_revisions newer WHERE newer.checkpoint_version_id = cv.id
         AND newer.revision_number > r.revision_number
     ) AND NOT EXISTS (
       ${await hasReleaseSchema(client)
         ? `SELECT 1 FROM public.project_versions earlier WHERE earlier.project_id = $1
             AND earlier.sequence_number < pv.sequence_number AND earlier.released_at IS NULL`
         : `SELECT 1 FROM public.checkpoint_versions newer
            JOIN public.project_versions npv ON npv.id = newer.project_version_id AND npv.project_id = $1
            WHERE newer.checkpoint_id = c.id AND npv.sequence_number > pv.sequence_number`}
     )`, [project, revision, workspace]);
  return proof;
}

export async function requireCodeParent(client: Client, project: string, revision: string, proof: string, parent: string | null) {
  const { rows: [root] } = await client.query<{ id: string; git_operation_id: string; ended: boolean }>(
    `SELECT id, git_operation_id, finished_at IS NOT NULL AND status IN ('completed', 'failed', 'cancelled') AS ended
     FROM public.jobs
     WHERE project_id = $1 AND checkpoint_revision_id = $2 AND job_type = 'CODE'
       AND git_operation_id IS NOT NULL AND parent_job_id IS NULL`, [project, revision]);
  if (parent === null) {
    if (root) throw new ProjectError(409, 'This revision already has a CODE parent.');
  } else {
    if (root?.id !== parent || root.git_operation_id !== proof) {
      throw new ProjectError(409, 'Select the CODE parent of this revision and worktree.');
    }
    if (!root.ended) throw new ProjectError(409, 'Wait for the CODE parent to finish.');
  }
}

export async function selectCodeSession(client: Client, project: string, revision: string,
  proof: string, agent: string, requested: string | null): Promise<string> {
  const { rows: [source] } = await client.query<{ session_id: string }>(
    `SELECT session_id FROM public.jobs j
     WHERE project_id = $1 AND checkpoint_revision_id = $2 AND git_operation_id = $3
       AND assigned_agent_id = $4 AND job_type = 'CODE' AND executor = 'codex'
       AND finished_at IS NOT NULL AND failure IS NULL AND session_id IS NOT NULL
       AND (to_jsonb(j) ->> 'codex_profile') IS DISTINCT FROM 'development'
       AND ($5::uuid IS NULL OR session_id = $5)
     ORDER BY finished_at DESC, id DESC LIMIT 1`, [project, revision, proof, agent, requested]);
  if (!source) throw new ProjectError(409, 'No eligible CODE session for this revision and agent. Select New session to start independently.');
  return source.session_id;
}
