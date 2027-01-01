import { requireEditableMilestone } from './development-runs.js';
import { createHash } from 'node:crypto';
import type { Client } from 'pg';
import type { OperatorActor } from './operator-actor.js';
import { withDatabase } from './database.js';
import { ProjectError, requireWritableProject, validateId, withLockedProject, type Project } from './projects.js';
import { requireNoRelease } from './product-releases.js';
import { readRoadmap, type Progress } from './roadmap.js';
import { fixesVersionSql } from './milestone-fixes.js';

type Source = { project: string; milestone: string; checkpoint?: string };
type Stamped = { id: string; stamp: string };
type Item = Stamped & { number: number; title: string };
type Member = Item & { checkpoint_version_id: string; project_version_id: string; eligible: boolean };
type Version = Stamped & { version: string; released_at: Date | null };
type Target = { project: string; version: string; milestone: string | null };
type MoveRequest = { target: Target; confirmation?: string };

function validateSource(source: Source) {
  validateId(source.project, 'project');
  validateId(source.milestone, 'milestone');
  if (source.checkpoint !== undefined) validateId(source.checkpoint, 'checkpoint');
}

function moveRequest(input: unknown, checkpoint: boolean): MoveRequest {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(key => !['project_id', 'project_version_id', 'milestone_id', 'confirmation'].includes(key))) {
    throw new ProjectError(400, 'Choose a destination project and product version.');
  }
  const { project_id, project_version_id, milestone_id, confirmation } = input as Record<string, unknown>;
  if (typeof project_id !== 'string' || typeof project_version_id !== 'string' ||
      (checkpoint ? typeof milestone_id !== 'string' : milestone_id !== undefined) ||
      (confirmation !== undefined && (typeof confirmation !== 'string' || !/^[a-f0-9]{64}$/.test(confirmation)))) {
    throw new ProjectError(400, 'Invalid move destination or confirmation.');
  }
  validateId(project_id, 'project');
  validateId(project_version_id, 'product version');
  if (typeof milestone_id === 'string') validateId(milestone_id, 'milestone');
  return { target: { project: project_id.toLowerCase(), version: project_version_id.toLowerCase(),
    milestone: typeof milestone_id === 'string' ? milestone_id.toLowerCase() : null }, confirmation };
}

// Eligibility depends on immutable backlog history. An older installation
// cannot establish it, even for an apparently empty milestone.
async function hasMoveSchema(client: Client) {
  return Boolean((await client.query('SELECT 1 FROM public.schema_migrations WHERE version=42')).rowCount);
}

async function readMovable(client: Client, source: Source) {
  await requireEditableMilestone(client,source.project,source.milestone);
  const { rows: [milestone] } = await client.query<Item>(
    'SELECT id, number, title, xmin::text AS stamp FROM public.milestones WHERE project_id=$1 AND id=$2',
    [source.project, source.milestone]);
  if (!milestone) throw new ProjectError(404, 'Source milestone not found.');
  const { rows: members } = await client.query<Member>(
    `SELECT c.id, c.number, c.title, cv.id AS checkpoint_version_id, pv.id AS project_version_id,
       concat_ws(':', c.xmin, cv.xmin, r.xmin, pv.xmin) AS stamp,
       coalesce(${fixesVersionSql} IS NULL AND cv.status='concept' AND pv.project_id=$3 AND pv.released_at IS NULL
         AND r.revision_number=1 AND r.discard_reason IS NULL
         AND NOT EXISTS (SELECT 1 FROM public.checkpoint_versions other WHERE other.checkpoint_id=c.id AND other.id<>cv.id)
         AND NOT EXISTS (SELECT 1 FROM public.checkpoint_revisions other WHERE other.checkpoint_version_id=cv.id AND other.id<>r.id)
         AND NOT EXISTS (SELECT 1 FROM public.jobs j WHERE j.checkpoint_revision_id=r.id)
         AND NOT EXISTS (SELECT 1 FROM public.git_operations g WHERE g.revision_id=r.id)
         AND ($2::uuid IS NOT NULL OR NOT EXISTS (
           SELECT 1 FROM public.project_versions newer WHERE newer.project_id=$3 AND newer.sequence_number>pv.sequence_number
         )), false) AS eligible
     FROM public.checkpoints c
     LEFT JOIN public.checkpoint_versions cv ON cv.checkpoint_id=c.id
     LEFT JOIN public.project_versions pv ON pv.id=cv.project_version_id
     LEFT JOIN public.checkpoint_revisions r ON r.checkpoint_version_id=cv.id
     WHERE c.milestone_id=$1 AND ($2::uuid IS NULL OR c.id=$2)
     ORDER BY c.number, cv.id, r.id`, [milestone.id, source.checkpoint ?? null, source.project]);
  if (source.checkpoint && !members.length) throw new ProjectError(404, 'Source checkpoint not found.');
  const blocked = members.find(member => !member.eligible);
  if (blocked) {
    throw new ProjectError(409, `M${milestone.number}.${blocked.number} must be a single editable concept without development or version history.`);
  }
  const link = await client.query(
    `SELECT 1 FROM public.backlog_revisions
     WHERE ($1::uuid IS NOT NULL AND milestone_id=$1) OR checkpoint_id=ANY($2::uuid[]) LIMIT 1`,
    [source.checkpoint ? null : milestone.id, members.map(member => member.id)]);
  if (link.rowCount) throw new ProjectError(409, 'A backlog entry or its history references this roadmap item.');
  return { milestone, members };
}

export function checkRoadmapMove(source: Source) {
  validateSource(source);
  return withLockedProject(source.project, async (client, project) => {
    requireWritableProject(project);
    if (!await hasMoveSchema(client)) return { available: false };
    await requireNoRelease(client, project.id);
    await readMovable(client, source);
    return { available: true };
  });
}

function label(milestone: Item, checkpoint?: Item) {
  return checkpoint ? `M${milestone.number}.${checkpoint.number} – ${checkpoint.title}`
    : `M${milestone.number} – ${milestone.title}`;
}

export async function moveRoadmap(source: Source, input: unknown, actor: OperatorActor) {
  validateSource(source);
  const { target, confirmation } = moveRequest(input, Boolean(source.checkpoint));
  if (target.project === source.project.toLowerCase()) throw new ProjectError(400, 'Choose a different destination project.');
  return withDatabase(2000, async client => {
    await client.query('BEGIN');
    try {
      // The other roadmap writers hold the project row lock. Lock both projects in UUID order.
      const { rows: projects } = await client.query<Project & Stamped>(
        'SELECT id, name, readonly, archived, xmin::text AS stamp FROM public.projects WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE',
        [[source.project, target.project]]);
      const from = projects.find(project => project.id === source.project.toLowerCase());
      const to = projects.find(project => project.id === target.project);
      if (!from || !to) throw new ProjectError(404, 'Source or destination project not found.');
      requireWritableProject(from);
      requireWritableProject(to);
      if (!await hasMoveSchema(client)) throw new ProjectError(409, 'Apply pending migrations before moving roadmap items.');
      await requireNoRelease(client, from.id);
      await requireNoRelease(client, to.id);
      const { milestone, members } = await readMovable(client, source);
      const { rows: [version] } = await client.query<Version>(
        'SELECT id, version, released_at, xmin::text AS stamp FROM public.project_versions WHERE project_id=$1 AND id=$2', [to.id, target.version]);
      if (!version) throw new ProjectError(404, 'Destination product version not found.');
      if (version.released_at) throw new ProjectError(409, 'Choose an unpublished destination product version.');

      const checkpoint = source.checkpoint ? members[0] : undefined;
      let destination: Item | undefined;
      if (checkpoint) {
        const { rows } = await client.query<Item>(
          'SELECT id, number, title, xmin::text AS stamp FROM public.milestones WHERE project_id=$1 AND id=$2', [to.id, target.milestone]);
        destination = rows[0];
        if (!destination) throw new ProjectError(404, 'Destination milestone not found.');
        await requireEditableMilestone(client,to.id,destination.id,version.id);
        const clash = await client.query('SELECT 1 FROM public.checkpoints WHERE milestone_id=$1 AND number=$2',
          [destination.id, checkpoint.number]);
        if (clash.rowCount) throw new ProjectError(409, `M${destination.number}.${checkpoint.number} already exists in the destination milestone.`);
      } else {
        const clash = await client.query('SELECT 1 FROM public.milestones WHERE project_id=$1 AND number=$2', [to.id, milestone.number]);
        if (clash.rowCount) throw new ProjectError(409, `M${milestone.number} already exists in the destination project.`);
      }

      const preview = { source: from.name, target: to.name, version: version.version,
        before: label(milestone, checkpoint), after: label(destination ?? milestone, checkpoint),
        checkpoints: members.map(member => ({ number: member.number, title: member.title })) };
      const token = createHash('sha256')
        .update(JSON.stringify([actor, from, to, milestone, members, version, destination])).digest('hex');
      if (!confirmation) {
        await client.query('COMMIT');
        return { ...preview, confirmation: token };
      }
      if (confirmation !== token) throw new ProjectError(409, 'Roadmap move preview is out of date. Preview the move again.');
      if (checkpoint) {
        await client.query('UPDATE public.checkpoints SET milestone_id=$1, updated_at=clock_timestamp() WHERE id=$2',
          [destination!.id, checkpoint.id]);
      } else {
        await client.query('UPDATE public.milestones SET project_id=$1, updated_at=clock_timestamp() WHERE id=$2', [to.id, milestone.id]);
      }
      await client.query(
        'UPDATE public.checkpoint_versions SET project_version_id=$1, auto_release=false, updated_at=clock_timestamp() WHERE id=ANY($2::uuid[])',
        [version.id, members.map(member => member.checkpoint_version_id)]);

      // Reconcile both ranges under the dispatch locks before a reverse move can restore the old scope.

      async function progress(project: string) {
        return (await readRoadmap(client, project)).reduce<Progress>((sum, branch) => ({
          accepted: sum.accepted + branch.progress.accepted, total: sum.total + branch.progress.total,
        }), { accepted: 0, total: 0 });
      }
      const result = { ...preview, source_progress: await progress(from.id), target_progress: await progress(to.id) };
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    }
  });
}
