import { ProjectError } from './project-error.js';
import { requireOperatorActor, type OperatorActor } from './operator-actor.js';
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
  test_environment_project_id?: string | null;
  product_project_id?: string | null;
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

async function hasTestEnvironments(client: Client): Promise<boolean> {
  return !!(await client.query("SELECT to_regclass('public.project_test_environments') AS links")).rows[0].links;
}

// Resolve both ends through the visible projects, never through an unfiltered
// foreign key. Older staged releases can still serve their original project API.
async function readProjects(client: Client, includeArchived: boolean, id?: string): Promise<Project[]> {
  const links = await hasTestEnvironments(client);
  const { rows } = await client.query<Project>(
    `SELECT p.id, p.name, p.description, p.readonly, p.archived, p.created_at, p.updated_at
       ${links ? ', env.id AS test_environment_project_id, product.id AS product_project_id' : ''}
     FROM public.projects p
     ${links ? `LEFT JOIN public.project_test_environments outgoing ON outgoing.product_id = p.id
       LEFT JOIN public.projects env ON env.id = outgoing.environment_id
       LEFT JOIN public.project_test_environments incoming ON incoming.environment_id = p.id
       LEFT JOIN public.projects product ON product.id = incoming.product_id` : ''}
     WHERE ($1::boolean OR NOT p.archived) AND ($2::uuid IS NULL OR p.id = $2)
     ORDER BY p.name, p.created_at, p.id`,
    [includeArchived, id],
  );
  return rows;
}

export function listProjects(includeArchived = false): Promise<Project[]> {
  return withDatabase(2000, client => readProjects(client, includeArchived));
}

export function setTestEnvironment(id: string, input: unknown, actor: OperatorActor): Promise<Project> {
  validateId(id, 'project');
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).length !== 1 || !Object.hasOwn(input, 'test_environment_project_id')) {
    throw new ProjectError(400, 'Specify only test_environment_project_id.');
  }
  const value = (input as Record<string, unknown>).test_environment_project_id;
  if (value !== null && typeof value !== 'string') throw new ProjectError(400, 'Invalid project ID.');
  if (value !== null) validateId(value, 'project');
  const target = value === null ? null : value.toLowerCase();
  const source = id.toLowerCase();
  return withDatabase(2000, async client => {
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    try {
      if (!await hasTestEnvironments(client)) throw new ProjectError(409, 'Project links require migration 072.');
      // Serialize even changes with disjoint endpoints that could jointly close
      // a longer cycle. All graph reads use fresh snapshots after this lock.
      await client.query('LOCK TABLE public.project_test_environments IN SHARE ROW EXCLUSIVE MODE');
      await requireOperatorActor(client, actor);
      const { rows: [previous] } = await client.query<{ environment_id: string }>(
        'SELECT environment_id FROM public.project_test_environments WHERE product_id=$1', [source]);
      const ids = new Set([source]);
      if (target) ids.add(target);
      if (previous) ids.add(previous.environment_id);
      const { rows } = await client.query<Project>(
        'SELECT id, readonly, archived FROM public.projects WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE', [[...ids]]);
      if (rows.length !== ids.size) throw new ProjectError(404, 'Project not found.');
      for (const project of rows) requireWritableProject(project);
      if (source === target) throw new ProjectError(409, 'A project cannot be its own TestEnvironment.');
      if (target === null) {
        await client.query('DELETE FROM public.project_test_environments WHERE product_id=$1', [source]);
      } else {
        const cycle = await client.query(
          `WITH RECURSIVE path(id) AS (
             SELECT $1::uuid UNION
             SELECT e.environment_id FROM public.project_test_environments e JOIN path ON e.product_id=path.id
           ) SELECT 1 FROM path WHERE id=$2`, [target, source]);
        if (cycle.rowCount) throw new ProjectError(409, 'This TestEnvironment link would create a cycle.');
        if ((await client.query(
          'SELECT 1 FROM public.project_test_environments WHERE environment_id=$1 AND product_id<>$2', [target, source])).rowCount)
          throw new ProjectError(409, 'This TestEnvironment is already assigned.');
        await client.query(
          `INSERT INTO public.project_test_environments(product_id,environment_id) VALUES ($1,$2)
           ON CONFLICT (product_id) DO UPDATE SET environment_id=excluded.environment_id
           WHERE project_test_environments.environment_id<>excluded.environment_id`, [source, target]);
      }
      const [result] = await readProjects(client, true, source);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    }
  });
}

export function createProject(input: unknown): Promise<Project> {
  const { name, description } = projectFields(input);
  return withDatabase(2000, async (client) => {
    const links = await hasTestEnvironments(client);
    const { rows } = await client.query<Project>(
      `INSERT INTO public.projects (name, description) VALUES ($1, $2)
       RETURNING id, name, description, readonly, archived, created_at, updated_at
       ${links ? ', NULL::uuid AS test_environment_project_id, NULL::uuid AS product_project_id' : ''}`,
      [name, description],
    );
    return rows[0];
  });
}

export function validateId(id: string, label: 'project' | 'context document' | 'milestone' | 'milestone run' | 'checkpoint' | 'checkpoint version' | 'product version' | 'revision' | 'workspace' | 'agent' | 'job' | 'execution' | 'session'): void {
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
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    }
  });
}

export async function requireArchivable(client: Client, id: string) {
  if (await hasTestEnvironments(client) && (await client.query(
    'SELECT 1 FROM public.project_test_environments WHERE product_id=$1 OR environment_id=$1', [id])).rowCount)
    throw new ProjectError(409, 'Remove TestEnvironment links before archiving.');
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

export function changeProject(id: string, change: ProjectChange): Promise<Project> {
  validateId(id, 'project');
  const fields = change.action === 'edit' ? projectFields(change.fields) : undefined;
  return withLockedProject(id, async (client, project) => {
    requireWritableProject(project, change.action === 'restore');
    if (change.action === 'archive') await requireArchivable(client, id);
    if (change.action === 'restore' && !project.archived) {
      throw new ProjectError(409, 'This project is already active.');
    }
    const { rows } = await client.query<Project>(
      `UPDATE public.projects SET name = $2, description = $3, archived = $4,
       updated_at = GREATEST(updated_at, clock_timestamp()) WHERE id = $1 RETURNING id`,
      [id, fields?.name ?? project.name, fields?.description ?? project.description, change.action === 'archive'],
    );
    return (await readProjects(client, true, rows[0].id))[0];
  });
}
