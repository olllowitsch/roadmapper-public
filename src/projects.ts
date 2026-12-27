import { ProjectError } from './project-error.js';
import { reconcileDevelopmentRun } from './development-runs.js';
import type { Profiles, SessionMode } from './ai-profiles.js';
import { requireNoRelease } from './product-releases.js';
import { requireNoAcceptance } from './acceptance.js';
import type { Client } from 'pg';
import { withDatabase } from './database.js';

export type Project = {
  id: string;
  name: string;
  description: string;
  readonly: boolean;
  archived: boolean;
  created_at: Date;
  updated_at: Date;
  session_modes?: Partial<Record<'CODE' | 'REVIEW', { mode: SessionMode; generation: string }>>;
  quota_source?: string | null;
};

type ProjectFields = Pick<Project, 'name' | 'description'>;
type ProjectChange = { action: 'edit'; fields: unknown } | { action: 'archive' | 'restore' };

export { ProjectError };

function projectFields(input: unknown): ProjectFields {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some((key) => key !== 'name' && key !== 'description')) {
    throw new ProjectError(400, 'Only name and description can be set.');
  }
  const { name, description = '' } = input as Partial<ProjectFields>;
  if (typeof name !== 'string' || !name.trim()) {
    throw new ProjectError(400, 'Enter a project name.');
  }
  if (typeof description !== 'string' || [name, description].some(
    (value) => value.includes('\0') || !value.isWellFormed(),
  )) {
    throw new ProjectError(400, 'Enter valid text for the name and description.');
  }
  return { name: name.trim(), description };
}

export function listProjects(includeArchived = false): Promise<Project[]> {
  return withDatabase(2000, async (client) => {
    const { rows } = await client.query<Project>(
      `SELECT id, name, description, readonly, archived, created_at, updated_at FROM public.projects WHERE $1::boolean OR NOT archived
       ORDER BY name, created_at, id`,
      [includeArchived],
    );
    return rows;
  });
}

export function createProject(input: unknown): Promise<Project> {
  const { name, description } = projectFields(input);
  return withDatabase(2000, async (client) => {
    const { rows } = await client.query<Project>(
      'INSERT INTO public.projects (name, description) VALUES ($1, $2) RETURNING id, name, description, readonly, archived, created_at, updated_at',
      [name, description],
    );
    return rows[0];
  });
}

export function validateId(id: string, label: 'project' | 'context document' | 'milestone' | 'checkpoint' | 'checkpoint version' | 'product version' | 'revision' | 'workspace' | 'agent' | 'job' | 'execution' | 'session'): void {
  if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id)) {
    throw new ProjectError(400, `Invalid ${label} ID.`);
  }
}

export function requireWritableProject(project: Pick<Project, 'readonly' | 'archived'>, allowArchived = false): void {
  if (project.readonly) throw new ProjectError(403, 'This project is read-only.');
  if (project.archived && !allowArchived) {
    throw new ProjectError(409, 'Restore this project before making changes.');
  }
}

export function withLockedProject<T>(id: string, run: (client: Client, project: Project & { ai_profiles?: Profiles | null }) => Promise<T>): Promise<T> {
  return withDatabase(2000, async (client) => {
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    try {
      // Hold the project lock from the state check through the update.
      const current = await client.query<Project>('SELECT * FROM public.projects WHERE id = $1 FOR UPDATE', [id]);
      const project = current.rows[0];
      if (!project) throw new ProjectError(404, 'Project not found.');
      const result = await run(client, project);
      await reconcileDevelopmentRun(client, id);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    }
  });
}

export function changeProject(id: string, change: ProjectChange): Promise<Project> {
  validateId(id, 'project');
  const fields = change.action === 'edit' ? projectFields(change.fields) : undefined;
  return withLockedProject(id, async (client, project) => {
    requireWritableProject(project, change.action === 'restore');
    if (change.action === 'archive') {
      // Dispatch also locks the project. Pending operations must remain dispatchable.
      const { rows: [schema] } = await client.query(
        "SELECT to_regclass('public.jobs') AS jobs, to_regclass('public.git_operations') AS git");
      if (schema.jobs && (await client.query(
        "SELECT 1 FROM public.jobs WHERE project_id = $1 AND status IN ('queued', 'running') LIMIT 1", [id])).rowCount) {
        throw new ProjectError(409, 'Wait for queued and running jobs to finish before archiving.');
      }
      if (schema.git && (await client.query(
        "SELECT 1 FROM public.git_operations WHERE project_id = $1 AND status IN ('queued', 'dispatched', 'unclear') LIMIT 1", [id])).rowCount) {
        throw new ProjectError(409, 'Resolve pending or unclear Git operations before archiving.');
      }
      await requireNoRelease(client, id);
      await requireNoAcceptance(client, id);
    }
    if (change.action === 'restore' && !project.archived) {
      throw new ProjectError(409, 'This project is already active.');
    }
    const { rows } = await client.query<Project>(
      `UPDATE public.projects SET name = $2, description = $3, archived = $4,
       updated_at = GREATEST(updated_at, clock_timestamp()) WHERE id = $1 RETURNING id, name, description, readonly, archived, created_at, updated_at`,
      [id, fields?.name ?? project.name, fields?.description ?? project.description, change.action === 'archive'],
    );
    return rows[0];
  });
}
