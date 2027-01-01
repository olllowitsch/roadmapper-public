import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { hasCodexProfiles, hasDevelopmentProfile, readCodexProfile, type CodexProfile, type ReviewProfile } from './codex-profiles.js';
import { readPendingRelease } from './product-releases.js';
import { hasAcceptanceSchema } from './acceptance.js';
import { hasRevisionRestartSchema } from './checkpoint-git.js';
import type { Client } from 'pg';
import { withDatabase } from './database.js';
import { ProjectError, requireWritableProject, validateId, withLockedProject } from './projects.js';
import { canonicalWorkspacePath, waitForWorkspacePathCheck } from './workspace-path-checks.js';

export type WorkspaceFields = {
  agent_id: string;
  name: string;
  working_directory: string;
  repository_path: string | null;
  main_branch: string | null;
  primary_workspace: boolean;
  code_profile?: CodexProfile;
  review_profile?: ReviewProfile;
  correct_retries?: number | null;
};

export type Workspace = WorkspaceFields & { id: string; project_id: string };

type WorkspaceSaveAuthorization =
  | { sessionId: string }
  | { requestId: string; requireMcpCredential: () => Promise<void> };

function text(value: unknown, limit: number, label: string): string {
  if (typeof value !== 'string' || !value.trim() || !value.isWellFormed() ||
      /[\x00-\x1f\x7f]/.test(value) || Buffer.byteLength(value.trim()) > limit) {
    throw new ProjectError(400, `Invalid ${label}.`);
  }
  return value.trim();
}

function readWorkspace(input: unknown): WorkspaceFields {
  const keys = ['agent_id', 'name', 'working_directory', 'repository_path', 'main_branch', 'primary_workspace', 'code_profile', 'review_profile', 'correct_retries'];
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(key => !keys.includes(key))) {
    throw new ProjectError(400, 'Invalid workspace data.');
  }
  const { agent_id, name, working_directory, repository_path = null, main_branch = null, primary_workspace = false } =
    input as Partial<WorkspaceFields>;
  if (typeof agent_id !== 'string' || typeof primary_workspace !== 'boolean') {
    throw new ProjectError(400, 'Select an agent and a valid primary setting.');
  }
  const { correct_retries } = input as WorkspaceFields;
  if (correct_retries != null && (!Number.isInteger(correct_retries) || correct_retries < 0 || correct_retries > 2147483647))
    throw new ProjectError(400, 'Choose a nonnegative workspace Correct-Retries limit.');
  validateId(agent_id, 'agent');
  const directory = canonicalWorkspacePath(working_directory, 'working directory');
  const repository = repository_path === null ? null : canonicalWorkspacePath(repository_path, 'repository path');
  if (repository !== null && posix.dirname(repository) !== directory) {
    throw new ProjectError(400, 'Repository path must be a direct child of the working directory.');
  }
  return {
    agent_id: agent_id.toLowerCase(),
    name: text(name, 200, 'workspace name'),
    working_directory: directory,
    repository_path: repository,
    main_branch: main_branch === null ? null : text(main_branch, 255, 'main branch'),
    primary_workspace, correct_retries,
    code_profile: 'code_profile' in input ? readCodexProfile((input as WorkspaceFields).code_profile, 'CODE') : undefined,
    review_profile: 'review_profile' in input ? readCodexProfile((input as WorkspaceFields).review_profile, 'REVIEW') : undefined,
  };
}

export function listWorkspaces(projectId: string): Promise<Workspace[]> {
  validateId(projectId, 'project');
  return withDatabase(2000, client => readWorkspaces(client, projectId));
}

export async function readWorkspaces(client: Client, projectId: string, limit?: number): Promise<Workspace[]> {
  const { rows } = await client.query<{ workspaces: Workspace[] }>(
    `SELECT ARRAY(
       SELECT to_jsonb(w) FROM public.workspaces w WHERE w.project_id = p.id
       ORDER BY w.primary_workspace DESC, w.name, w.id LIMIT $2
     ) AS workspaces FROM public.projects p WHERE p.id = $1`, [projectId, limit ?? null]);
  if (!rows.length) throw new ProjectError(404, 'Project not found.');
  return rows[0].workspaces;
}

async function checkWorkspaceSave(client: Client, projectId: string, fields: WorkspaceFields, id?: string) {
  let stamp: string | undefined;
  const profiles = await hasCodexProfiles(client);
  if (!profiles && [fields.code_profile, fields.review_profile].includes('isolated-tests')) {
    throw new ProjectError(409, 'Execution profiles require migration 022.');
  }
  if (fields.review_profile === 'administrative-review' || fields.code_profile === 'development-db') {
    if (!(await client.query('SELECT 1 FROM public.schema_migrations WHERE version=46')).rowCount) {
      throw new ProjectError(409, 'Administrative test operations require migration 046.');
    }
    if (!fields.primary_workspace || !fields.repository_path || !fields.main_branch) {
      throw new ProjectError(400, 'Administrative test operations require a primary Git workspace.');
    }
  }
  if (fields.review_profile === 'development-review') {
    if (!(await client.query('SELECT 1 FROM public.schema_migrations WHERE version=45')).rowCount) {
      throw new ProjectError(409, 'Development REVIEW requires migration 045.');
    }
    if (!fields.primary_workspace || !fields.repository_path || !fields.main_branch) {
      throw new ProjectError(400, 'Development REVIEW requires a primary Git workspace.');
    }
  }
  if (fields.code_profile === 'development' && !await hasDevelopmentProfile(client)) {
    throw new ProjectError(409, 'The development execution profile requires migration 026.');
  }
  if (id !== undefined) {
    const { rows: [current] } = await client.query<{ stamp: string }>(
      'SELECT updated_at::text AS stamp FROM public.workspaces WHERE project_id = $1 AND id = $2', [projectId, id]);
    if (!current) throw new ProjectError(404, 'Workspace not found.');
    stamp = current.stamp;
    const pendingRelease = await readPendingRelease(client, projectId);
    if (pendingRelease && (fields.primary_workspace || (await client.query(
      'SELECT 1 FROM public.workspaces WHERE project_id = $1 AND id = $2 AND primary_workspace', [projectId, id],
    )).rowCount)) {
      throw new ProjectError(409, 'Resolve the pending release before changing the primary workspace.');
    }
    if (await hasRevisionRestartSchema(client)) {
      const acceptance = await hasAcceptanceSchema(client) ? `
         OR EXISTS (
           SELECT 1 FROM public.checkpoint_acceptances a WHERE a.git_operation_id = g.id
             AND a.state IN ('inspect_queued', 'inspecting', 'apply_queued', 'applying', 'blocked')
         )` : '';
      const git = await client.query<{ restarting: boolean }>(
        `SELECT g.replaces_operation_id IS NOT NULL AND g.status IN ('queued', 'dispatched', 'unclear') AS restarting
         FROM public.git_operations g WHERE g.project_id = $1 AND g.workspace_id = $2
           AND (g.status IN ('queued', 'dispatched', 'unclear') ${acceptance}
             OR EXISTS (SELECT FROM public.milestone_runs mr WHERE mr.operation_id=g.id AND mr.stage<>'accepted'))
           AND (g.agent_id <> $3 OR g.workspace_directory <> $4 OR g.repository_path IS DISTINCT FROM $5
             OR g.main_branch IS DISTINCT FROM $6 OR NOT $7::boolean) LIMIT 1`,
        [projectId, id, fields.agent_id, fields.working_directory, fields.repository_path, fields.main_branch, fields.primary_workspace]);
      if (git.rows[0]) {
        throw new ProjectError(409, git.rows[0].restarting
          ? 'Wait for the Git restart to finish before changing the workspace assignment.'
          : 'Wait for the pending Git operation to finish before changing the workspace assignment.');
      }
    }
    const active = await client.query(
      `SELECT 1 FROM public.workspaces w JOIN public.jobs j ON j.workspace_id = w.id
       WHERE w.project_id = $1 AND w.id = $2 AND j.status IN ('queued', 'running')
         AND (w.agent_id <> $3 OR w.working_directory <> $4
           OR (j.job_type IN ('CODE', 'REVIEW', 'VALIDATE') AND (w.repository_path IS DISTINCT FROM $5 OR w.main_branch IS DISTINCT FROM $6
             OR w.primary_workspace <> $7
             ${profiles ? `OR ($8::text IS NOT NULL AND w.code_profile <> $8)
                          OR ($9::text IS NOT NULL AND w.review_profile <> $9)` : ''}))) LIMIT 1`,
      [projectId, id, fields.agent_id, fields.working_directory, fields.repository_path, fields.main_branch, fields.primary_workspace,
        ...(profiles ? [fields.code_profile, fields.review_profile] : [])]);
    if (active.rowCount) throw new ProjectError(409, 'Wait for active jobs before changing the workspace assignment, path or execution profile.');
  }
  return { stamp, profiles };
}

export async function saveWorkspace(
  projectId: string, input: unknown, authorization: WorkspaceSaveAuthorization, id?: string, signal?: AbortSignal,
): Promise<Workspace> {
  validateId(projectId, 'project');
  if (id !== undefined) validateId(id, 'workspace');
  const fields = readWorkspace(input);
  const mcp = 'requestId' in authorization && {
    ...authorization,
    fingerprint: createHash('sha256').update(JSON.stringify([id?.toLowerCase() ?? null, fields])).digest(),
  };
  const readReplay = async (client: Client): Promise<Workspace | undefined> => {
    if (!mcp) return undefined;
    const { rows: [receipt] } = await client.query<{ matches: boolean; workspace: Workspace }>(
      `SELECT fingerprint = $3 AS matches, workspace FROM public.mcp_workspace_requests
       WHERE project_id = $1 AND request_id = $2`, [projectId, mcp.requestId, mcp.fingerprint]);
    if (receipt && !receipt.matches) {
      throw new ProjectError(409, 'This request_id was already used for a different workspace save in this project.');
    }
    return receipt?.workspace;
  };
  const initial = await withLockedProject(projectId, async (client, project) => {
    requireWritableProject(project);
    if (mcp) {
      const { rows: [schema] } = await client.query<{ present: boolean }>(
        "SELECT to_regclass('public.mcp_workspace_requests') IS NOT NULL AS present");
      if (!schema.present) throw new ProjectError(409, 'MCP workspace saves require migration 027.');
      const replay = await readReplay(client);
      if (replay) {
        await mcp.requireMcpCredential();
        return { replay };
      }
    }
    const { stamp } = await checkWorkspaceSave(client, projectId, fields, id);
    const { rows: [agent] } = await client.query<{ enabled: boolean; token_sha256: Buffer }>(
      'SELECT enabled, token_sha256 FROM public.agents WHERE id = $1', [fields.agent_id]);
    if (!agent) throw new ProjectError(404, 'Agent not found.');
    if (!agent.enabled) throw new ProjectError(409, 'The assigned agent is disabled and cannot check workspace paths.');
    return { stamp, verifier: agent.token_sha256 };
  });
  if (initial.replay) return initial.replay;
  const { stamp, verifier } = initial;
  // The agent must be able to pull and report while the save waits for its result.
  const { working_directory, repository_path } = fields;
  const deadline = await waitForWorkspacePathCheck(
    { working_directory, repository_path }, id === undefined ? 'create' : 'update', fields.agent_id, verifier, signal);
  const requireFreshCheck = () => {
    if (signal?.aborted) throw new ProjectError(409, 'Workspace save was cancelled.');
    if (performance.now() >= deadline) throw new ProjectError(503, 'The workspace path check expired before saving. Try again.');
  };

  return withLockedProject(projectId, async (client, project) => {
    requireWritableProject(project);
    if (mcp) {
      await mcp.requireMcpCredential();
      // Another request may have committed while this agent check was in flight.
      const replay = await readReplay(client);
      if (replay) return replay;
    }
    const current = await checkWorkspaceSave(client, projectId, fields, id);
    if (current.stamp !== stamp) throw new ProjectError(409, 'Workspace changed during the path check. Reload it and try again.');
    const agent = await client.query(
      'SELECT 1 FROM public.agents WHERE id = $1 AND enabled AND token_sha256 = $2 FOR SHARE', [fields.agent_id, verifier]);
    if (!agent.rowCount) throw new ProjectError(409, 'The assigned agent changed during the workspace path check. Try again.');
    if ('sessionId' in authorization) {
      // Hold the session against logout, explicit revocation and updates until commit.
      const session = await client.query(
        'SELECT 1 FROM public.operator_sessions WHERE id = $1 FOR SHARE', [authorization.sessionId]);
      if (!session.rowCount) throw new ProjectError(401, 'Operator session is no longer active.');
    }
    requireFreshCheck();
    const { profiles } = current;
    const values = [projectId, fields.agent_id, fields.name, fields.working_directory,
      fields.repository_path, fields.main_branch, fields.primary_workspace];
    const profileValues = profiles ? [fields.code_profile, fields.review_profile] : [];
    try {
      const { rows } = id === undefined
        ? await client.query<Workspace>(
          `INSERT INTO public.workspaces
           (project_id, agent_id, name, working_directory, repository_path, main_branch, primary_workspace
             ${profiles ? ', code_profile, review_profile' : ''})
           VALUES ($1, $2, $3, $4, $5, $6, $7
             ${profiles ? ", COALESCE($8, 'restricted'), COALESCE($9, 'restricted')" : ''}) RETURNING *`, [...values, ...profileValues])
        : await client.query<Workspace>(
          `UPDATE public.workspaces SET agent_id = $2, name = $3, working_directory = $4,
             repository_path = $5, main_branch = $6, primary_workspace = $7,
             updated_at = GREATEST(updated_at + interval '1 microsecond', clock_timestamp())
             ${profiles ? `, code_profile = COALESCE($9, CASE WHEN agent_id = $2 AND working_directory = $4
                   AND repository_path IS NOT DISTINCT FROM $5 AND main_branch IS NOT DISTINCT FROM $6
                   THEN code_profile ELSE 'restricted' END),
                 review_profile = COALESCE($10, CASE WHEN agent_id = $2 AND working_directory = $4
                   AND repository_path IS NOT DISTINCT FROM $5 AND main_branch IS NOT DISTINCT FROM $6
                   THEN review_profile ELSE 'restricted' END)` : ''}
           WHERE project_id = $1 AND id = $8 RETURNING *`, [...values, id, ...profileValues]);
      if (!rows.length) throw new ProjectError(404, 'Workspace not found.');
      if (fields.correct_retries !== undefined) {
        if (!('correct_retries' in rows[0])) throw new ProjectError(409, 'Workspace Correct-Retries requires migration 062.');
        await client.query('UPDATE public.workspaces SET correct_retries=$2 WHERE id=$1', [rows[0].id,fields.correct_retries]);
        rows[0].correct_retries = fields.correct_retries;
      }
      if (mcp) {
        await client.query(
          `INSERT INTO public.mcp_workspace_requests (project_id, request_id, fingerprint, workspace)
           VALUES ($1, $2, $3, $4)`, [projectId, mcp.requestId, mcp.fingerprint, rows[0]]);
      }
      requireFreshCheck();
      return rows[0];
    } catch (error) {
      const constraint = (error as { constraint?: string }).constraint;
      if (constraint === 'workspaces_one_primary_per_project') {
        throw new ProjectError(409, 'This project already has a primary workspace.');
      }
      if (constraint === 'workspaces_agent_id_fkey') throw new ProjectError(404, 'Agent not found.');
      throw error;
    }
  });
}

export async function requireNoWorkspaceJobs(client: Client, projectId: string, id: string) {
  const references = await client.query(
    'SELECT 1 FROM public.jobs WHERE project_id = $1 AND workspace_id = $2 LIMIT 1', [projectId, id]);
  if (references.rowCount) throw new ProjectError(409, 'This workspace is referenced by job history.');
}

export function removeWorkspace(projectId: string, id: string): Promise<void> {
  validateId(projectId, 'project');
  validateId(id, 'workspace');
  return withLockedProject(projectId, async (client, project) => {
    requireWritableProject(project);
    await requireNoWorkspaceJobs(client, projectId, id);
    const result = await client.query('DELETE FROM public.workspaces WHERE project_id = $1 AND id = $2', [projectId, id])
      .catch(error => {
        if (['git_operations_workspace_id_fkey', 'product_releases_workspace_id_fkey'].includes(error.constraint)) {
          throw new ProjectError(409, 'This workspace is referenced by Git operation history.');
        }
        throw error;
      });
    if (!result.rowCount) throw new ProjectError(404, 'Workspace not found.');
  });
}
