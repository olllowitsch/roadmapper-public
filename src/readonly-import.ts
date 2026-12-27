import { DatabaseError, type Client } from 'pg';
import { withDatabase } from './database.js';
import { recordset, tables, type ImportPacket } from './import-contract.js';
import { ProjectError } from './projects.js';

function conflict(message: string): never {
  throw new ProjectError(409, message);
}

async function upsert(client: Client, packet: ImportPacket, group: keyof typeof tables): Promise<void> {
  const spec = tables[group];
  const fields = Object.keys(spec.rules);
  const projectScoped = spec.identity.includes('project_id');
  const columns = projectScoped ? [...fields, 'project_id'] : fields;
  const values = projectScoped ? [...fields, '$2::uuid'] : fields;
  // Every interpolated identifier and expression comes from the fixed contract above.
  const fixed = spec.identity;
  const updates = fields.filter(field => field !== 'id' && !fixed.includes(field))
    .map(field => field + ' = EXCLUDED.' + field);
  if ('timestamps' in spec) updates.push('updated_at = clock_timestamp()');
  const guards = fixed.map(field => 'existing.' + field + ' = EXCLUDED.' + field);
  if (group === 'milestones' || group === 'checkpoints') {
    const identity = group === 'milestones' ? 'c.milestone_id' : 'c.id';
    guards.push(`(existing.number = EXCLUDED.number OR NOT EXISTS (
      SELECT 1 FROM public.checkpoints c JOIN public.checkpoint_versions cv ON cv.checkpoint_id = c.id
      JOIN public.project_versions pv ON pv.id = cv.project_version_id
      WHERE ${identity} = existing.id AND (cv.status = 'accepted' OR pv.released_at IS NOT NULL)
    ))`);
  }
  if (group === 'checkpoint_versions') guards.push("(existing.status <> 'accepted' OR EXCLUDED.status = 'accepted')");
  if (group === 'product_versions') {
    guards.push('(existing.released_at IS NULL OR (existing.released_at = EXCLUDED.released_at' +
      ' AND existing.description = EXCLUDED.description))');
  }
  const result = await client.query(
    `INSERT INTO public.${spec.table} AS existing (${columns.join(', ')})
     SELECT ${values.join(', ')} FROM ${recordset(spec)}
     ON CONFLICT (id) DO UPDATE SET ${updates.join(', ')}
     WHERE ${guards.join(' AND ')}`,
    projectScoped ? [JSON.stringify(packet[group]), packet.project.id] : [JSON.stringify(packet[group])],
  );
  if (result.rowCount !== packet[group].length) conflict('An imported identity or historical status cannot be changed.');
}

async function requireStableHistory(client: Client, packet: ImportPacket): Promise<void> {
  const revisions = tables.revisions;
  const sameDefinition = Object.keys(revisions.rules)
    .map(field => 'existing.' + field + ' IS NOT DISTINCT FROM incoming.' + field).join(' AND ');
  const accepted = await client.query(
    `SELECT 1 FROM ${recordset(revisions)}
     JOIN public.checkpoint_versions cv ON cv.id = incoming.checkpoint_version_id AND cv.status = 'accepted'
     JOIN public.checkpoints c ON c.id = cv.checkpoint_id
     JOIN public.milestones m ON m.id = c.milestone_id AND m.project_id = $2
     LEFT JOIN public.checkpoint_revisions existing
       ON existing.id = incoming.id AND existing.checkpoint_version_id = cv.id
     WHERE existing.id IS NULL OR NOT (${sameDefinition})
     LIMIT 1`,
    [JSON.stringify(packet.revisions), packet.project.id],
  );
  if (accepted.rowCount) conflict('An accepted checkpoint definition is immutable.');

  const unauthorizedVersion = await client.query(
    `SELECT 1 FROM ${recordset(tables.checkpoint_versions)}
     JOIN jsonb_to_recordset($2::jsonb) AS target (id uuid, sequence_number integer)
       ON target.id = incoming.project_version_id
     WHERE NOT EXISTS (SELECT 1 FROM public.checkpoint_versions existing WHERE existing.id = incoming.id)
       AND (
         EXISTS (SELECT 1 FROM public.project_versions published
                 WHERE published.id = target.id AND published.project_id = $3 AND published.released_at IS NOT NULL)
         OR EXISTS (
           SELECT 1 FROM public.checkpoint_versions cv
           JOIN public.project_versions newer ON newer.id = cv.project_version_id
           WHERE cv.checkpoint_id = incoming.checkpoint_id AND newer.sequence_number > target.sequence_number
         )
       )
     LIMIT 1`,
    [JSON.stringify(packet.checkpoint_versions), JSON.stringify(packet.product_versions), packet.project.id],
  );
  if (unauthorizedVersion.rowCount) conflict('A new checkpoint version must follow the stored versions and cannot be added to a published product.');
}

async function requireConsistentRoadmap(client: Client, projectId: string): Promise<void> {
  const { rows: [integrity] } = await client.query(
    `WITH product AS (
       SELECT * FROM public.project_versions WHERE project_id = $1
     ), checkpoint AS (
       SELECT c.id FROM public.checkpoints c
       JOIN public.milestones m ON m.id = c.milestone_id WHERE m.project_id = $1
     ), assignment AS (
       SELECT cv.* FROM public.checkpoint_versions cv JOIN checkpoint c ON c.id = cv.checkpoint_id
     )
     SELECT (SELECT count(*) = coalesce(max(sequence_number), 0) FROM product) AS product_order,
       NOT EXISTS (
         SELECT 1 FROM checkpoint c WHERE NOT EXISTS (SELECT 1 FROM assignment WHERE checkpoint_id = c.id)
       ) AS assigned,
       NOT EXISTS (
         SELECT 1 FROM assignment cv LEFT JOIN product pv ON pv.id = cv.project_version_id WHERE pv.id IS NULL
       ) AS scoped,
       NOT EXISTS (
         SELECT 1 FROM assignment cv LEFT JOIN public.checkpoint_revisions r ON r.checkpoint_version_id = cv.id
         GROUP BY cv.id HAVING count(r.id) = 0 OR count(r.id) <> max(r.revision_number)
       ) AS revision_order,
       (SELECT count(*) <= 1 FROM assignment WHERE status = 'in_progress') AS exclusive,
       NOT EXISTS (
         SELECT 1 FROM assignment cv JOIN product pv ON pv.id = cv.project_version_id
         WHERE cv.status <> 'accepted' AND pv.released_at IS NOT NULL
       ) AS released_accepted`,
    [projectId],
  );
  if (!integrity.product_order || !integrity.revision_order || !integrity.assigned) {
    conflict('Version and revision sequences must be consecutive and checkpoints need a version and revision.');
  }
  if (!integrity.scoped) conflict('A checkpoint version must belong to this project.');
  if (!integrity.exclusive) conflict('Only one active checkpoint per project is allowed.');
  if (!integrity.released_accepted) conflict('A published product version can only contain accepted checkpoints.');
}

export async function applyImport(packet: ImportPacket, digest: string): Promise<'applied' | 'replayed'> {
  const { project, source_id, packet_number } = packet;
  try {
    return await withDatabase(5000, async client => {
      await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      try {
        const created = await client.query(
          'INSERT INTO public.projects (id, name, description, archived, readonly) VALUES ($1, $2, $3, $4, true) ' +
          'ON CONFLICT (id) DO NOTHING',
          [project.id, project.name, project.description, project.archived],
        );
        // Existing mutations acquire this same project lock. The unique project ID also
        // serializes two first imports before either can establish source ownership.
        const { rows: [current] } = await client.query('SELECT readonly FROM public.projects WHERE id = $1 FOR UPDATE', [project.id]);
        const { rows: [previous] } = await client.query(
          'SELECT source_id, packet_number, packet_sha256 FROM public.readonly_imports WHERE project_id = $1',
          [project.id],
        );
        if (!current?.readonly || (!created.rowCount && previous?.source_id !== source_id)) {
          throw new ProjectError(403, 'This project is unavailable to this import source.');
        }
        if (previous) {
          const last = Number(previous.packet_number);
          if (packet_number < last) conflict('The packet number is older than the current import.');
          if (packet_number === last) {
            if (previous.packet_sha256 !== digest) conflict('The packet number was used for different content.');
            await client.query('COMMIT');
            return 'replayed';
          }
        }
        await client.query(
          'UPDATE public.projects SET name = $2, description = $3, archived = $4, updated_at = clock_timestamp() WHERE id = $1',
          [project.id, project.name, project.description, project.archived],
        );
        await upsert(client, packet, 'contexts');
        await upsert(client, packet, 'milestones');
        await upsert(client, packet, 'checkpoints');
        await requireStableHistory(client, packet);
        await upsert(client, packet, 'product_versions');
        await upsert(client, packet, 'checkpoint_versions');
        await upsert(client, packet, 'revisions');
        await requireConsistentRoadmap(client, project.id);
        await client.query(
          'INSERT INTO public.readonly_imports (project_id, source_id, packet_number, packet_sha256) VALUES ($1, $2, $3, $4) ' +
          'ON CONFLICT (project_id) DO UPDATE SET packet_number = EXCLUDED.packet_number, packet_sha256 = EXCLUDED.packet_sha256',
          [project.id, source_id, packet_number, digest],
        );
        await client.query('COMMIT');
        return 'applied';
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      }
    });
  } catch (error) {
    if (error instanceof DatabaseError && error.code && ['23503', '23505', '23514'].includes(error.code)) {
      conflict('An imported record conflicts with existing roadmap data.');
    }
    throw error;
  }
}
