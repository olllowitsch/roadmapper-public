import { DatabaseError, type Client } from 'pg';
import { withDatabase } from './database.js';
import { ProjectError, requireWritableProject, validateId, withLockedProject } from './projects.js';

const contextContentBytes = 256 * 1024;
const contextNameBytes = 200;

export type ContextDocument = {
  id: string;
  project_id: string;
  name: string;
  content: string;
  updated_at: Date;
};

export type ContextSummary = Omit<ContextDocument, 'content'>;

function contextFields(input: unknown): Pick<ContextDocument, 'name' | 'content'> {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some((key) => key !== 'name' && key !== 'content')) {
    throw new ProjectError(400, 'Only the document name and Markdown content can be set.');
  }
  const { name, content } = input as Partial<ContextDocument>;
  const trimmed = typeof name === 'string' ? name.trim() : '';
  if (!trimmed || /[\0\r\n]/.test(trimmed) || !trimmed.isWellFormed() || Buffer.byteLength(trimmed) > contextNameBytes) {
    throw new ProjectError(400, 'Enter a single-line document name of up to 200 UTF-8 bytes.');
  }
  if (typeof content !== 'string' || content.includes('\0') || !content.isWellFormed()) {
    throw new ProjectError(400, 'Enter valid Markdown text.');
  }
  if (Buffer.byteLength(content) > contextContentBytes) {
    throw new ProjectError(400, 'Markdown content exceeds 256 KiB.');
  }
  return { name: trimmed, content };
}

export function listContexts(projectId: string): Promise<ContextSummary[]> {
  validateId(projectId, 'project');
  return withDatabase(2000, async (client) => {
    const { rows } = await client.query<ContextSummary | { id: null }>(
      `SELECT context.id, context.project_id, context.name, context.updated_at
       FROM public.projects AS project
       LEFT JOIN public.project_contexts AS context ON context.project_id = project.id
       WHERE project.id = $1 ORDER BY context.name`,
      [projectId],
    );
    if (!rows.length) throw new ProjectError(404, 'Project not found.');
    return rows.filter((row): row is ContextSummary => row.id !== null);
  });
}

export function openContext(projectId: string, id: string): Promise<ContextDocument> {
  validateId(projectId, 'project');
  validateId(id, 'context document');
  return withDatabase(2000, async (client) => {
    const { rows } = await client.query<ContextDocument>(
      'SELECT * FROM public.project_contexts WHERE project_id = $1 AND id = $2',
      [projectId, id],
    );
    if (!rows[0]) throw new ProjectError(404, 'Context document not found.');
    return rows[0];
  });
}

export async function readContextPreviews(client: Client, project: string, limit: number, characters: number) {
  const { rows } = await client.query<ContextDocument & { content_truncated: boolean }>(
    `SELECT id, project_id, name, updated_at, left(content, $3) AS content,
       char_length(content) > $3 AS content_truncated
     FROM public.project_contexts WHERE project_id = $1 ORDER BY name, id LIMIT $2`, [project, limit, characters]);
  return rows;
}

export async function saveContext(projectId: string, input: unknown, id?: string): Promise<ContextDocument> {
  validateId(projectId, 'project');
  if (id !== undefined) validateId(id, 'context document');
  const { name, content } = contextFields(input);
  try {
    return await withLockedProject(projectId, async (client, project) => {
      requireWritableProject(project);
      const { rows } = id === undefined
        ? await client.query<ContextDocument>(
          'INSERT INTO public.project_contexts (project_id, name, content) VALUES ($1, $2, $3) RETURNING *',
          [projectId, name, content],
        )
        : await client.query<ContextDocument>(
          `UPDATE public.project_contexts SET name = $2, content = $3,
           updated_at = GREATEST(updated_at, clock_timestamp())
           WHERE project_id = $1 AND id = $4 RETURNING *`,
          [projectId, name, content, id],
        );
      if (!rows[0]) throw new ProjectError(404, 'Context document not found.');
      return rows[0];
    });
  } catch (error) {
    if (error instanceof DatabaseError && error.code === '23505' && error.constraint === 'project_contexts_project_name_key') {
      throw new ProjectError(409, 'A context document with this name already exists in this project.');
    }
    throw error;
  }
}
