import { hasReleaseSchema, requireNoRelease, requireOldestUnpublished, type ProductRelease } from './product-releases.js';
import { authorizeAcceptance, hasAcceptanceSchema, prepareAcceptance, readAcceptance, requireIdleDevelopment, requireNoAcceptance } from './acceptance.js';
import { createHash } from 'node:crypto';
import { DatabaseError, type Client } from 'pg';
import {
  developmentWorkspace, discardedRevisionSql, hasRevisionRestartSchema, queueGitOperation, queueRevisionRestart,
  readDevelopmentGitOperation, readGitOperation, resumeRevisionRestart, setAsideRevisionSql,
  type DevelopmentGitOperation, type DevelopmentWorkspace, type GitOperation,
} from './checkpoint-git.js';
import { withDatabase } from './database.js';
import { ProjectError, requireWritableProject, validateId, withLockedProject } from './projects.js';

type RoadmapItem = { id: string; number: number; title: string };
export type Milestone = RoadmapItem & { description: string; editable: boolean };
export type ProductVersion = {
  id: string;
  version: string;
  sequence_number: number;
  released_at: Date | null;
  release?: ProductRelease | null;
  release_scope?: Progress;
};
export type CheckpointStatus = 'concept' | 'in_progress' | 'accepted';
export type RevisionSummary = {
  revision_id: string;
  revision_number: number;
  latest_in_version: boolean;
  checkpoint_version_id: string;
  project_version_id: string;
  version: string;
  status: CheckpointStatus;
  released_at: Date | null;
  revision_reason: string | null;
  discarded: boolean;
  set_aside: boolean;
  base_commit: string | null;
  discard_reason: string | null;
};
export type CodeTreeJob = { id: string; title: string; status: string; parent_job_id: string | null };
type RoadmapCheckpoint = RoadmapItem & { status: CheckpointStatus; code_jobs?: CodeTreeJob[] };
export type Progress = { accepted: number; total: number };
export type RoadmapBranch = RoadmapItem & {
  checkpoints: RoadmapCheckpoint[];
  status: CheckpointStatus;
  progress: Progress;
};

function summarizeBranch(branch: RoadmapItem & { checkpoints: RoadmapCheckpoint[] }): RoadmapBranch {
  const { checkpoints } = branch;
  const total = checkpoints.length;
  const accepted = checkpoints.filter(({ status }) => status === 'accepted').length;
  const status = checkpoints.every((checkpoint) => checkpoint.status === 'concept') ? 'concept'
    : accepted === total ? 'accepted' : 'in_progress';
  return { ...branch, status, progress: { accepted, total } };
}

const definitionFields = [
  'goal', 'initial_situation', 'scope', 'out_of_scope', 'expected_result',
  'acceptance_criteria', 'practical_test', 'review_instructions',
] as const;
type Definition = Record<Exclude<typeof definitionFields[number], 'review_instructions'>, string> &
  { review_instructions: string | null };
export type Checkpoint = RoadmapItem & Definition & RevisionSummary & {
  editable: boolean;
  metadata_editable: boolean;
};

function fields(input: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some((key) => !allowed.includes(key))) {
    throw new ProjectError(400, 'Only the editable roadmap fields can be set.');
  }
  return input as Record<string, unknown>;
}

function line(value: unknown, label: string): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed || /[\0\r\n]/.test(trimmed) || !trimmed.isWellFormed() || Buffer.byteLength(trimmed) > 200) {
    throw new ProjectError(400, `Enter a single-line ${label} of up to 200 UTF-8 bytes.`);
  }
  return trimmed;
}

function itemFields({ number, title }: Record<string, unknown>): Omit<RoadmapItem, 'id'> {
  if (typeof number !== 'number' || !Number.isInteger(number) || number <= 0 ||
      number > 2147483647 || number % 10 !== 0) {
    throw new ProjectError(400, 'Enter a positive whole number in steps of ten (up to 2147483640).');
  }
  return { number, title: line(title, 'title') };
}

function markdown(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.includes('\0') || !value.isWellFormed()) {
    throw new ProjectError(400, `Enter valid text for ${label}.`);
  }
  if (Buffer.byteLength(value) > 32 * 1024) throw new ProjectError(400, `${label} exceeds 32 KiB.`);
  return value;
}

async function write<T>(projectId: string, run: (client: Client) => Promise<T>): Promise<T> {
  try {
    return await withLockedProject(projectId, (client, project) => {
      requireWritableProject(project);
      return run(client);
    });
  } catch (error) {
    if (error instanceof DatabaseError && error.code === '23505') {
      if (error.constraint === 'project_versions_project_id_version_key') {
        throw new ProjectError(409, 'This product version already exists in this project.');
      }
      if (error.constraint === 'milestones_project_number_key') {
        throw new ProjectError(409, 'This milestone number already exists in this project.');
      }
      if (error.constraint === 'checkpoints_milestone_number_key') {
        throw new ProjectError(409, 'This checkpoint number already exists in this milestone.');
      }
    }
    throw error;
  }
}

const productColumns = 'id, version, sequence_number, released_at';

export async function latestProductVersion(client: Client, projectId: string): Promise<ProductVersion | undefined> {
  const { rows } = await client.query<ProductVersion>(
    `SELECT ${productColumns} FROM public.project_versions WHERE project_id = $1
     ORDER BY sequence_number DESC LIMIT 1`,
    [projectId],
  );
  return rows[0];
}

export function listProductVersions(projectId: string): Promise<ProductVersion[]> {
  validateId(projectId, 'project');
  return withDatabase(2000, async (client) => {
    const project = await client.query('SELECT id FROM public.projects WHERE id = $1', [projectId]);
    if (!project.rowCount) throw new ProjectError(404, 'Project not found.');
    const { rows } = await client.query<ProductVersion>(
      await hasReleaseSchema(client)
        ? `SELECT pv.id, pv.version, pv.sequence_number, pv.released_at,
             CASE WHEN r.id IS NOT NULL THEN jsonb_build_object('id', r.id, 'state', r.state, 'attempt', r.attempt,
               'target_commit', r.target_commit, 'git_tag', r.git_tag, 'release_notes', r.release_notes, 'detail', r.detail)
             END AS release, scope.release_scope
           FROM public.project_versions pv LEFT JOIN public.product_releases r ON r.project_version_id = pv.id
           CROSS JOIN LATERAL (
             SELECT jsonb_build_object('total', count(*), 'accepted', count(*) FILTER (WHERE cv.status = 'accepted')) AS release_scope
             FROM public.checkpoint_versions cv WHERE cv.project_version_id = pv.id
           ) scope
           WHERE pv.project_id = $1 ORDER BY pv.sequence_number`
        : `SELECT ${productColumns} FROM public.project_versions WHERE project_id = $1 ORDER BY sequence_number`,
      [projectId],
    );
    return rows;
  });
}

export function createProductVersion(projectId: string, input: unknown): Promise<ProductVersion> {
  validateId(projectId, 'project');
  const version = line(fields(input, ['version']).version, 'version name');
  return write(projectId, async (client) => {
    const latest = await latestProductVersion(client, projectId);
    if (latest?.sequence_number === 2147483647) throw new ProjectError(409, 'Version sequence is full.');
    const { rows } = await client.query<ProductVersion>(
      `INSERT INTO public.project_versions (project_id, version, sequence_number)
       VALUES ($1, $2, $3) RETURNING ${productColumns}`,
      [projectId, version, (latest?.sequence_number ?? 0) + 1],
    );
    return rows[0];
  });
}

function optionalId(value: unknown, label: 'product version' | 'revision'): string | undefined {
  if (value === undefined) return;
  if (typeof value !== 'string') throw new ProjectError(400, `Invalid ${label} ID.`);
  validateId(value, label);
  return value;
}

async function versionCutoff(client: Client, projectId: string, versionId?: string): Promise<number | null> {
  if (versionId === undefined) return null;
  const { rows } = await client.query<{ sequence_number: number }>(
    'SELECT sequence_number FROM public.project_versions WHERE project_id = $1 AND id = $2',
    [projectId, versionId],
  );
  if (!rows[0]) throw new ProjectError(404, 'Product version not found.');
  return rows[0].sequence_number;
}

export function listRoadmap(projectId: string, versionId?: string, includeCodeJobs = false,
  changesOnly = false): Promise<RoadmapBranch[]> {
  validateId(projectId, 'project');
  optionalId(versionId, 'product version');
  if (changesOnly && versionId === undefined) throw new ProjectError(400, 'Choose a product version to view its changes.');
  return withDatabase(2000, client => readRoadmap(client, projectId, versionId, includeCodeJobs, changesOnly));
}

export async function readRoadmap(client: Client, projectId: string, versionId?: string,
  includeCodeJobs = false, changesOnly = false): Promise<RoadmapBranch[]> {
  const cutoff = await versionCutoff(client, projectId, versionId);
  const { rows } = await client.query<Pick<RoadmapBranch, 'id' | 'number' | 'title' | 'checkpoints'> | { id: null }>(
    `SELECT m.id, m.number, m.title,
       COALESCE(json_agg(json_build_object('id', c.id, 'number', c.number, 'title', c.title, 'status', selected.status
         ${includeCodeJobs ? `, 'code_jobs', code.jobs` : ''})
         ORDER BY c.number) FILTER (WHERE selected.status IS NOT NULL), '[]'::json) AS checkpoints
     FROM public.projects p LEFT JOIN public.milestones m ON m.project_id = p.id
     LEFT JOIN public.checkpoints c ON c.milestone_id = m.id
     LEFT JOIN LATERAL (
       SELECT cv.status, r.id AS revision_id FROM public.checkpoint_versions cv
       JOIN public.project_versions pv ON pv.id = cv.project_version_id AND pv.project_id = p.id
       JOIN public.checkpoint_revisions r ON r.checkpoint_version_id = cv.id
       WHERE cv.checkpoint_id = c.id AND ($2::integer IS NULL OR pv.sequence_number <= $2)
         AND (NOT $3::boolean OR pv.sequence_number = $2)
       ORDER BY pv.sequence_number DESC, r.revision_number DESC LIMIT 1
     ) selected ON true
     ${includeCodeJobs ? `LEFT JOIN LATERAL (
       SELECT COALESCE(json_agg(json_build_object('id', j.id, 'title', j.title, 'status', j.status,
         'parent_job_id', j.parent_job_id) ORDER BY j.parent_job_id NULLS FIRST, j.created_at, j.id), '[]'::json) jobs
       FROM (
         SELECT id, title, status, parent_job_id, created_at FROM public.jobs
         WHERE project_id = p.id AND checkpoint_revision_id = selected.revision_id
           AND job_type = 'CODE' AND git_operation_id IS NOT NULL
         ORDER BY parent_job_id NULLS FIRST, created_at DESC, id DESC LIMIT 5
       ) j
     ) code ON true` : ''}
     WHERE p.id = $1 GROUP BY m.id ORDER BY m.number`,
    [projectId, cutoff, changesOnly],
  );
  if (!rows.length) throw new ProjectError(404, 'Project not found.');
  return rows.flatMap((row) =>
    row.id !== null && (cutoff === null || row.checkpoints.length > 0) ? [summarizeBranch(row)] : []);
}

async function readMilestone(client: Client, projectId: string, id: string, cutoff: number | null = null): Promise<Milestone> {
  const { rows } = await client.query<Milestone>(
    `SELECT m.id, m.number, m.title, m.description,
       (NOT p.readonly AND $3::integer IS NULL AND NOT EXISTS (
         SELECT 1 FROM public.checkpoints c
         JOIN public.checkpoint_versions cv ON cv.checkpoint_id = c.id
         JOIN public.project_versions pv ON pv.id = cv.project_version_id AND pv.project_id = m.project_id
         WHERE c.milestone_id = m.id AND (cv.status <> 'concept' OR pv.released_at IS NOT NULL
           OR EXISTS (SELECT 1 FROM public.project_versions newer
                      WHERE newer.project_id = m.project_id AND newer.sequence_number > pv.sequence_number)
           OR EXISTS (SELECT 1 FROM public.checkpoint_revisions r
                      WHERE r.checkpoint_version_id = cv.id AND r.revision_number > 1))
       )) AS editable
     FROM public.milestones m JOIN public.projects p ON p.id = m.project_id
     WHERE m.project_id = $1 AND m.id = $2
     AND ($3::integer IS NULL OR EXISTS (
       SELECT 1 FROM public.checkpoints c
       JOIN public.checkpoint_versions cv ON cv.checkpoint_id = c.id
       JOIN public.project_versions pv ON pv.id = cv.project_version_id AND pv.project_id = m.project_id
       JOIN public.checkpoint_revisions r ON r.checkpoint_version_id = cv.id
       WHERE c.milestone_id = m.id AND pv.sequence_number <= $3
     ))`,
    [projectId, id, cutoff],
  );
  if (!rows[0]) throw new ProjectError(404, 'Milestone not found.');
  return rows[0];
}

export function openMilestone(projectId: string, id: string, versionId?: string): Promise<Milestone> {
  validateId(projectId, 'project');
  validateId(id, 'milestone');
  optionalId(versionId, 'product version');
  return withDatabase(2000, async (client) => readMilestone(client, projectId, id,
    await versionCutoff(client, projectId, versionId)));
}

export function saveMilestone(projectId: string, input: unknown, id?: string): Promise<Milestone> {
  validateId(projectId, 'project');
  if (id !== undefined) validateId(id, 'milestone');
  const data = fields(input, ['number', 'title', 'description']);
  const { number, title } = itemFields(data);
  const description = markdown(data.description === undefined ? '' : data.description, 'Description');
  return write(projectId, async (client) => {
    if (id === undefined) {
      const { rows } = await client.query<Milestone>(
        `INSERT INTO public.milestones (project_id, number, title, description) VALUES ($1, $2, $3, $4)
         RETURNING id, number, title, description, true AS editable`,
        [projectId, number, title, description],
      );
      return rows[0];
    }
    const current = await readMilestone(client, projectId, id);
    if (!current.editable) throw new ProjectError(409, 'This milestone is shared with a protected definition.');
    const { rows } = await client.query<Milestone>(
      `UPDATE public.milestones SET number = $2, title = $3, description = $4, updated_at = clock_timestamp()
       WHERE project_id = $1 AND id = $5 RETURNING id, number, title, description, true AS editable`,
      [projectId, number, title, description, id],
    );
    return rows[0];
  });
}

async function revisionSummary(client: Client): Promise<string> {
  const git = await hasRevisionRestartSchema(client);
  const discarded = git ? discardedRevisionSql('r.id') : 'false';
  return `cv.id AS checkpoint_version_id, cv.status, pv.id AS project_version_id,
  pv.version, pv.released_at, r.id AS revision_id, r.revision_number, r.revision_reason, to_jsonb(r) ->> 'discard_reason' AS discard_reason,
  ${discarded} AS discarded, ${git ? setAsideRevisionSql('r.id') : 'false'} AS set_aside,
  ${git ? `(SELECT g.base_commit FROM public.git_operations g
    WHERE g.revision_id = r.id AND g.status = 'succeeded' ORDER BY g.requested_at, g.id LIMIT 1)` : 'NULL'} AS base_commit,
  r.revision_number = max(r.revision_number) OVER (PARTITION BY cv.id) AS latest_in_version`;
}

const checkpointRevisions = `FROM public.milestones m JOIN public.projects p ON p.id = m.project_id
  JOIN public.checkpoints c ON c.milestone_id = m.id
  JOIN public.checkpoint_versions cv ON cv.checkpoint_id = c.id
  JOIN public.project_versions pv ON pv.id = cv.project_version_id AND pv.project_id = m.project_id
  JOIN public.checkpoint_revisions r ON r.checkpoint_version_id = cv.id
  WHERE m.project_id = $1 AND m.id = $2 AND c.id = $3
    AND ($4::integer IS NULL OR pv.sequence_number <= $4)`;

function validateCheckpointPath(projectId: string, milestoneId: string, id: string): void {
  validateId(projectId, 'project');
  validateId(milestoneId, 'milestone');
  validateId(id, 'checkpoint');
}

async function readCheckpoint(client: Client, projectId: string, milestoneId: string, id: string,
  cutoff: number | null = null, revisionId?: string): Promise<Checkpoint> {
  const sequential = await hasReleaseSchema(client);
  // When versions are planned in advance, a later product row alone does not freeze a Concept.
  const { rows } = await client.query<Checkpoint>(
    `SELECT selected.*,
       draft_editable AND NOT discarded AS editable,
       draft_editable AND NOT discarded AND revision_count = 1 AS metadata_editable
     FROM (
       SELECT c.id, c.number, c.title, ${await revisionSummary(client)},
         ${definitionFields.map((field) => 'r.' + field).join(', ')},
         (SELECT count(*) FROM public.checkpoint_versions versions
           JOIN public.checkpoint_revisions revisions ON revisions.checkpoint_version_id = versions.id
           WHERE versions.checkpoint_id = c.id) AS revision_count,
         (NOT p.readonly AND $5::uuid IS NULL AND cv.status = 'concept' AND pv.released_at IS NULL
           ${sequential ? `AND ($4::integer IS NULL OR ($4 = pv.sequence_number AND NOT EXISTS (
               SELECT 1 FROM public.project_versions earlier WHERE earlier.project_id = m.project_id
               AND earlier.sequence_number < pv.sequence_number AND earlier.released_at IS NULL)))`
             : `AND $4::integer IS NULL AND NOT EXISTS (SELECT 1 FROM public.project_versions newer
                 WHERE newer.project_id = m.project_id AND newer.sequence_number > pv.sequence_number)`}
         ) AS draft_editable,
         pv.sequence_number
       ${checkpointRevisions}
     ) selected
     WHERE $5::uuid IS NULL OR revision_id = $5
     ORDER BY sequence_number DESC, revision_number DESC LIMIT 1`,
    [projectId, milestoneId, id, cutoff, revisionId ?? null],
  );
  if (!rows[0]) throw new ProjectError(404, 'Checkpoint or revision not found.');
  const { revision_count, sequence_number, draft_editable, ...checkpoint } = rows[0] as Checkpoint &
    { revision_count: string; sequence_number: number; draft_editable: boolean };
  return checkpoint;
}

// A planned successor can appear first in the overall view while the oldest
// unpublished assignment of the same checkpoint still needs development.
async function checkpointForChange(client: Client, project: string, milestone: string, checkpoint: string,
  expected?: string): Promise<{ current: Checkpoint; cutoff: number | null }> {
  let cutoff: number | null = null;
  if (expected && await hasReleaseSchema(client)) {
    const { rows: [scope] } = await client.query<{ sequence_number: number }>(
      `SELECT pv.sequence_number FROM public.checkpoint_revisions r
       JOIN public.checkpoint_versions cv ON cv.id = r.checkpoint_version_id AND cv.checkpoint_id = $2
       JOIN public.project_versions pv ON pv.id = cv.project_version_id AND pv.project_id = $1 AND pv.released_at IS NULL
       WHERE r.id = $3 AND (cv.status = 'in_progress' OR NOT EXISTS (
         SELECT 1 FROM public.project_versions earlier WHERE earlier.project_id = $1
         AND earlier.sequence_number < pv.sequence_number AND earlier.released_at IS NULL))`, [project, checkpoint, expected]);
    cutoff = scope?.sequence_number ?? null;
  }
  const current = await readCheckpoint(client, project, milestone, checkpoint, cutoff);
  requireCurrentRevision(current, expected);
  return { current, cutoff };
}

export function openCheckpoint(projectId: string, milestoneId: string, id: string,
  versionId?: string, revisionId?: string): Promise<Checkpoint> {
  validateCheckpointPath(projectId, milestoneId, id);
  optionalId(versionId, 'product version');
  optionalId(revisionId, 'revision');
  return withDatabase(2000, async (client) => readCheckpoint(client, projectId, milestoneId, id,
    await versionCutoff(client, projectId, versionId), revisionId));
}

// With set-aside, the latest revision is marked discarded before the version leaves In Progress.
export async function readActiveCheckpoint(client: Client, projectId: string) {
  const { rows } = await client.query<{ milestone_id: string; milestone_number: number;
    checkpoint_id: string; checkpoint_version_id: string; project_version_id: string; revision_id: string | null }>(
    `SELECT m.id AS milestone_id, m.number AS milestone_number, c.id AS checkpoint_id,
       cv.id AS checkpoint_version_id, pv.id AS project_version_id, latest.id AS revision_id
     FROM public.milestones m JOIN public.checkpoints c ON c.milestone_id = m.id
     JOIN public.checkpoint_versions cv ON cv.checkpoint_id = c.id
     JOIN public.project_versions pv ON pv.id = cv.project_version_id AND pv.project_id = m.project_id
     LEFT JOIN LATERAL (
       SELECT id FROM public.checkpoint_revisions WHERE checkpoint_version_id = cv.id ORDER BY revision_number DESC LIMIT 1
     ) latest ON true
     WHERE m.project_id = $1 AND cv.status = 'in_progress'
     ORDER BY m.number, c.number, pv.sequence_number DESC LIMIT 2`, [projectId]);
  const [active] = rows;
  if (!active || rows.length > 1) return { ambiguous: rows.length > 1, active: null, revision: null };
  return {
    ambiguous: false, active,
    revision: active.revision_id
      ? await readCheckpoint(client, projectId, active.milestone_id, active.checkpoint_id, null, active.revision_id)
      : null,
  };
}

export function listRevisionHistory(projectId: string, milestoneId: string, id: string,
  versionId?: string): Promise<RevisionSummary[]> {
  validateCheckpointPath(projectId, milestoneId, id);
  optionalId(versionId, 'product version');
  return withDatabase(2000, async (client) => {
    const cutoff = await versionCutoff(client, projectId, versionId);
    const { rows } = await client.query<RevisionSummary>(
      `SELECT ${await revisionSummary(client)} ${checkpointRevisions} ORDER BY pv.sequence_number DESC, r.revision_number DESC`,
      [projectId, milestoneId, id, cutoff],
    );
    if (!rows.length) throw new ProjectError(404, 'Checkpoint not found.');
    return rows;
  });
}

function requireCurrentRevision(current: Checkpoint, expected?: string): void {
  if (current.revision_id !== expected?.toLowerCase()) {
    throw new ProjectError(409, 'The definition has changed. Reopen the checkpoint before continuing.');
  }
}

async function draftTarget(client: Client, projectId: string, targetId?: string | null,
  createInitial = false): Promise<ProductVersion> {
  if (typeof targetId === 'string') await versionCutoff(client, projectId, targetId);
  const latest = await latestProductVersion(client, projectId);
  if (!latest && createInitial) {
    const { rows } = await client.query<ProductVersion>(
      `INSERT INTO public.project_versions (project_id, version, sequence_number) VALUES ($1, '1.0', 1)
       RETURNING ${productColumns}`, [projectId],
    );
    return rows[0];
  }
  if (!latest || latest.released_at || (targetId !== undefined && targetId?.toLowerCase() !== latest.id)) {
    throw new ProjectError(409, 'Choose the latest unpublished product version.');
  }
  return latest;
}

async function unpublishedTarget(client: Client, projectId: string, targetId: string): Promise<ProductVersion> {
  if (!await hasReleaseSchema(client)) return draftTarget(client, projectId, targetId);
  const { rows: [target] } = await client.query<ProductVersion>(
    `SELECT ${productColumns} FROM public.project_versions WHERE project_id = $1 AND id = $2`, [projectId, targetId]);
  if (!target) throw new ProjectError(404, 'Product version not found.');
  if (target.released_at) throw new ProjectError(409, 'This product version is already published.');
  return target;
}

type DevelopmentTarget = {
  projectVersionId: string;
  checkpointVersionId: string;
  revisionId: string;
  workspaceId: string;
};

function validateDevelopmentTarget(project: string, milestone: string, checkpoint: string, target: DevelopmentTarget) {
  validateCheckpointPath(project, milestone, checkpoint);
  validateId(target.projectVersionId, 'product version');
  validateId(target.checkpointVersionId, 'checkpoint version');
  validateId(target.revisionId, 'revision');
  validateId(target.workspaceId, 'workspace');
}

async function currentDevelopmentCheckpoint(client: Client, project: string, milestone: string, checkpoint: string,
  projectVersionId: string, revisionId: string): Promise<Checkpoint> {
  if (await hasReleaseSchema(client)) {
    await versionCutoff(client, project, projectVersionId);
    await requireOldestUnpublished(client, project, projectVersionId);
  } else await draftTarget(client, project, projectVersionId);
  const { current } = await checkpointForChange(client, project, milestone, checkpoint, revisionId);
  return current;
}

async function developmentFingerprint(client: Client, project: string, milestone: string, current: Checkpoint, target: DevelopmentTarget,
  workspace: DevelopmentWorkspace): Promise<string> {
  if (current.checkpoint_version_id !== target.checkpointVersionId.toLowerCase() ||
      current.project_version_id !== target.projectVersionId.toLowerCase() || current.released_at ||
      current.discarded || current.set_aside || !['concept', 'in_progress'].includes(current.status)) {
    throw new ProjectError(409, 'The authorized development target is no longer current.');
  }
  const { rows: [{ definition_stamp }] } = await client.query<{ definition_stamp: string }>(
    'SELECT extract(epoch FROM updated_at)::text AS definition_stamp FROM public.checkpoint_revisions WHERE id = $1',
    [current.revision_id]);
  // Exclude lifecycle state and Git result so that a release can be reconciled with the same fingerprint.
  return createHash('sha256').update(JSON.stringify([
    'roadmapper-development-v1', project.toLowerCase(), milestone.toLowerCase(),
    current.id, current.project_version_id, current.version, current.checkpoint_version_id, current.revision_id,
    definition_stamp, current.number, current.title, ...definitionFields.map(field => current[field]),
    workspace.id, workspace.agent_id, workspace.working_directory, workspace.repository_path, workspace.main_branch,
    workspace.configuration_stamp,
  ])).digest('hex');
}

export function previewCheckpointDevelopment(project: string, milestone: string, checkpoint: string, target: DevelopmentTarget) {
  validateDevelopmentTarget(project, milestone, checkpoint, target);
  return withDatabase(2000, async client => {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const { rows: [owner] } = await client.query<{ readonly: boolean; archived: boolean }>(
      'SELECT readonly, archived FROM public.projects WHERE id = $1', [project]);
    if (!owner) throw new ProjectError(404, 'Project not found.');
    requireWritableProject(owner);
    const current = await currentDevelopmentCheckpoint(client, project, milestone, checkpoint,
      target.projectVersionId, target.revisionId);
    const workspace = await developmentWorkspace(client, project, target.workspaceId);
    const target_fingerprint = await developmentFingerprint(client, project, milestone, current, target, workspace);
    const operation = await readDevelopmentGitOperation(client, project, current.revision_id, workspace);
    await client.query('COMMIT');
    return { definition: current, workspace, target_fingerprint, operation };
  });
}

export function beginCheckpointDevelopment(projectId: string, milestoneId: string, id: string, input: unknown): Promise<GitOperation>;
export function beginCheckpointDevelopment(projectId: string, milestoneId: string, id: string, input: unknown,
  authorizedTarget: Pick<DevelopmentTarget, 'checkpointVersionId' | 'workspaceId'> & { fingerprint: string }): Promise<DevelopmentGitOperation>;
export function beginCheckpointDevelopment(projectId: string, milestoneId: string, id: string,
  input: unknown, authorizedTarget?: Pick<DevelopmentTarget, 'checkpointVersionId' | 'workspaceId'> & { fingerprint: string }): Promise<GitOperation> {
  const data = fields(input, ['project_version_id', 'revision_id']);
  const projectVersionId = optionalId(data.project_version_id, 'product version');
  const revisionId = optionalId(data.revision_id, 'revision');
  if (!projectVersionId || !revisionId) throw new ProjectError(400, 'Choose a product version and revision.');
  validateCheckpointPath(projectId, milestoneId, id);
  const target = authorizedTarget && { ...authorizedTarget, projectVersionId, revisionId };
  if (target) validateDevelopmentTarget(projectId, milestoneId, id, target);
  return write(projectId, async (client) => {
    const current = await currentDevelopmentCheckpoint(client, projectId, milestoneId, id, projectVersionId, revisionId);
    const workspace = target ? await developmentWorkspace(client, projectId, target.workspaceId) : undefined;
    if (target && workspace) {
      const fingerprint = await developmentFingerprint(client, projectId, milestoneId, current, target, workspace);
      if (fingerprint !== target.fingerprint) {
        throw new ProjectError(409, 'The authorized definition or workspace assignment has changed. Read the current target.');
      }
      const existing = await readDevelopmentGitOperation(client, projectId, revisionId, workspace);
      if (existing) return existing;
    }
    if (current.status !== 'concept' || (!current.editable && !current.set_aside) ||
        current.released_at || current.project_version_id !== projectVersionId.toLowerCase()) {
      throw new ProjectError(409, 'Only the current unpublished concept can start development.');
    }

    requireCompleteDefinition(current);
    await requireNoRelease(client, projectId);
    await requireNoAcceptance(client, projectId);
    const active = await client.query(
      `SELECT 1 FROM public.milestones m
       JOIN public.checkpoints c ON c.milestone_id = m.id
       JOIN public.checkpoint_versions cv ON cv.checkpoint_id = c.id
       JOIN public.project_versions pv ON pv.id = cv.project_version_id AND pv.project_id = m.project_id
       WHERE m.project_id = $1 AND cv.status = 'in_progress' LIMIT 1`,
      [projectId],
    );
    if (active.rowCount) throw new ProjectError(409, 'Another checkpoint is already in progress in this project.');
    let revision = current.revision_id;
    if (current.set_aside) {
      if (current.revision_number === 2147483647) throw new ProjectError(409, 'Revision sequence is full.');
      revision = await insertNextRevision(client, current, current);
    }
    const assignment = workspace ?? await developmentWorkspace(client, projectId);
    const operation = await queueGitOperation(client, projectId, revision, assignment);
    await client.query(
      "UPDATE public.checkpoint_versions SET status = 'in_progress', updated_at = clock_timestamp() WHERE id = $1",
      [current.checkpoint_version_id],
    );
    return authorizedTarget ? { ...operation, initial_operation_id: operation.id, workspace_matches_operation: true } : operation;
  });
}

function readDefinition(data: Record<string, unknown>): Definition {
  return Object.fromEntries(definitionFields.map((key) => {
    if (key !== 'review_instructions') return [key, markdown(data[key] === undefined ? '' : data[key], key.replaceAll('_', ' '))];
    if (data[key] === undefined || data[key] === null) return [key, null];
    const review = markdown(data[key], 'Review instructions');
    return [key, review.trim() ? review : null];
  })) as Definition;
}

function requireCompleteDefinition(definition: Definition): void {
  const missing = definitionFields.filter(key => key !== 'review_instructions' && !definition[key].trim());
  if (missing.length) {
    throw new ProjectError(400, `Complete the checkpoint definition: ${missing.map(key => key.replaceAll('_', ' ')).join(', ')}.`);
  }
}

async function insertNextRevision(client: Client, current: Checkpoint, definition: Definition): Promise<string> {
  const { rows: [next] } = await client.query<{ id: string }>(
    `INSERT INTO public.checkpoint_revisions (checkpoint_version_id, revision_number, ${definitionFields.join(', ')})
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
    [current.checkpoint_version_id, current.revision_number + 1, ...definitionFields.map(key => definition[key])]);
  return next.id;
}

async function retireRevision(client: Client, projectId: string, revision: string, reason: string | null): Promise<void> {
  // Retire HELPER jobs with no launch authorization while preserving their records.
  await client.query(
    `UPDATE public.jobs SET cancel_requested_at = COALESCE(cancel_requested_at, clock_timestamp()),
       status = CASE WHEN execution_id IS NULL THEN 'cancelled' ELSE status END,
       finished_at = CASE WHEN execution_id IS NULL THEN clock_timestamp() ELSE finished_at END
     WHERE project_id = $1 AND checkpoint_revision_id = $2 AND job_type = 'HELPER' AND status = 'queued'
       AND (execution_id IS NULL OR (managed_execution AND launch_id IS NULL))`, [projectId, revision]);
  await client.query('UPDATE public.checkpoint_revisions SET discard_reason = $2 WHERE id = $1', [revision, reason]);
}

export function setAsideCheckpoint(projectId: string, milestoneId: string, id: string, input: unknown): Promise<GitOperation | null> {
  validateCheckpointPath(projectId, milestoneId, id);
  const data = fields(input, ['revision_id', 'confirm_discard', 'reason']);
  const expected = optionalId(data.revision_id, 'revision');
  if (data.confirm_discard !== true) throw new ProjectError(400, 'Confirm discarding the current implementation.');
  const reason = data.reason == null || (typeof data.reason === 'string' && !data.reason.trim())
    ? null : markdown(data.reason, 'Discard reason');
  return write(projectId, async client => {
    const { current } = await checkpointForChange(client, projectId, milestoneId, id, expected);
    if (current.status !== 'in_progress' || current.released_at || current.discarded) {
      throw new ProjectError(409, 'Only the current active, unpublished checkpoint can be set aside.');
    }
    await requireNoAcceptance(client, projectId);
    await requireIdleDevelopment(client, projectId);
    await queueRevisionRestart(client, projectId, current.revision_id, current.revision_id);
    await retireRevision(client, projectId, current.revision_id, reason);
    return readGitOperation(client, current.revision_id);
  });
}

export function discardCheckpointRevision(projectId: string, milestoneId: string, id: string,
  input: unknown): Promise<Checkpoint> {
  validateCheckpointPath(projectId, milestoneId, id);
  const data = fields(input, ['revision_id', 'reason', 'definition']);
  const expected = optionalId(data.revision_id, 'revision');
  const reason = data.reason == null || (typeof data.reason === 'string' && !data.reason.trim())
    ? null : markdown(data.reason, 'Discard reason');
  const definition = readDefinition(fields(data.definition, definitionFields));
  requireCompleteDefinition(definition);
  return write(projectId, async client => {
    const { current, cutoff } = await checkpointForChange(client, projectId, milestoneId, id, expected);
    if (current.status !== 'in_progress' || current.released_at || current.discarded ||
        current.revision_number === 2147483647) {
      throw new ProjectError(409, 'Only the current active, unpublished revision can be discarded.');
    }
    await requireNoAcceptance(client, projectId);
    await requireIdleDevelopment(client, projectId);
    const next = await insertNextRevision(client, current, definition);
    await queueRevisionRestart(client, projectId, current.revision_id, next);
    await retireRevision(client, projectId, current.revision_id, reason);
    return readCheckpoint(client, projectId, milestoneId, id, cutoff);
  });
}

export function resumeCheckpointRevision(projectId: string, milestoneId: string, id: string,
  input: unknown): Promise<GitOperation | null> {
  validateCheckpointPath(projectId, milestoneId, id);
  const data = fields(input, ['revision_id', 'attempt']);
  const expected = optionalId(data.revision_id, 'revision');
  const attempt = data.attempt;
  if (typeof attempt !== 'number' || !Number.isInteger(attempt) || attempt < 1 || attempt > 2147483647) {
    throw new ProjectError(400, 'Choose the Git attempt to recheck.');
  }
  return write(projectId, async client => {
    const { current } = await checkpointForChange(client, projectId, milestoneId, id, expected);
    if (current.status !== 'in_progress' || current.released_at) {
      throw new ProjectError(409, 'Only the current active, unpublished revision can be rechecked.');
    }
    await resumeRevisionRestart(client, projectId, current.revision_id, attempt);
    return readGitOperation(client, current.revision_id);
  });
}

export function openCheckpointGit(projectId: string, milestoneId: string, id: string,
  versionId?: string, revisionId?: string): Promise<GitOperation | null> {
  validateCheckpointPath(projectId, milestoneId, id);
  optionalId(versionId, 'product version');
  optionalId(revisionId, 'revision');
  return withDatabase(2000, async client => {
    const checkpoint = await readCheckpoint(client, projectId, milestoneId, id,
      await versionCutoff(client, projectId, versionId), revisionId);
    return readGitOperation(client, checkpoint.revision_id);
  });
}

export function openCheckpointAcceptance(project: string, milestone: string, checkpoint: string,
  version?: string, revision?: string) {
  validateCheckpointPath(project, milestone, checkpoint);
  optionalId(version, 'product version');
  optionalId(revision, 'revision');
  return withDatabase(2000, async client => {
    const current = await readCheckpoint(client, project, milestone, checkpoint, await versionCutoff(client, project, version), revision);
    return readAcceptance(client, current.revision_id);
  });
}

export function changeCheckpointAcceptance(project: string, milestone: string, checkpoint: string,
  input: unknown, action: 'prepare-acceptance' | 'accept' | 'retry-acceptance') {
  validateCheckpointPath(project, milestone, checkpoint);
  const data = fields(input, action === 'prepare-acceptance' ? ['revision_id'] :
    ['revision_id', 'id', 'attempt', 'base_commit', 'candidate_head', 'candidate_tree', 'target_tree', 'note']);
  const revision = optionalId(data.revision_id, 'revision');
  return write(project, async client => {
    if (!await hasAcceptanceSchema(client)) throw new ProjectError(409, 'Acceptance requires migration 017.');
    await requireNoRelease(client, project);
    const { current } = await checkpointForChange(client, project, milestone, checkpoint, revision);
    if (current.status !== 'in_progress' || current.released_at || current.discarded) {
      throw new ProjectError(409, 'Only the current active, unpublished revision can be accepted.');
    }
    if (await hasReleaseSchema(client)) await requireOldestUnpublished(client, project, current.project_version_id);
    if (action === 'prepare-acceptance') {
      await prepareAcceptance(client, project, current.revision_id, await acceptanceMarkdown(client, project, current));
    } else {
      const note = data.note == null ? null : markdown(data.note, 'Acceptance note').trim() || null;
      await authorizeAcceptance(client, project, current.revision_id, data, note, action === 'retry-acceptance');
    }
    return readAcceptance(client, current.revision_id);
  });
}

async function acceptanceMarkdown(client: Client, project: string, current: Checkpoint): Promise<string> {
  const cutoff = await hasReleaseSchema(client) ? await versionCutoff(client, project, current.project_version_id) : null;
  const { rows } = await client.query<{
    project: string; milestone_number: number; milestone: string; id: string | null;
    number: number | null; title: string | null; version: string | null; revision: number | null; status: string | null;
  }>(
    `SELECT p.name AS project, m.number AS milestone_number, m.title AS milestone, c.id, c.number, c.title, selected.*
     FROM public.projects p JOIN public.milestones m ON m.project_id = p.id
     LEFT JOIN public.checkpoints c ON c.milestone_id = m.id
     LEFT JOIN LATERAL (
       SELECT pv.version, r.revision_number AS revision, cv.status FROM public.checkpoint_versions cv
       JOIN public.project_versions pv ON pv.id = cv.project_version_id
       JOIN public.checkpoint_revisions r ON r.checkpoint_version_id = cv.id WHERE cv.checkpoint_id = c.id
         AND ($2::integer IS NULL OR pv.sequence_number <= $2)
       ORDER BY pv.sequence_number DESC, r.revision_number DESC LIMIT 1
     ) selected ON true WHERE p.id = $1 AND ($2::integer IS NULL OR selected.version IS NOT NULL)
     ORDER BY m.number, c.number`, [project, cutoff]);
  const { rows: contexts } = await client.query<{ name: string; content: string }>(
    `SELECT name, content FROM public.project_contexts WHERE project_id = $1 AND
       lower(regexp_replace(name, '[.]md$', '', 'i')) IN ('product', 'architecture', 'conventions')
       ORDER BY name`, [project]);
  const labels = { concept: 'Concept', in_progress: 'In Progress', accepted: 'Accepted' } as const;
  const code = (number: number) => String(number).padStart(2, '0');
  const sections = ['# ' + rows[0].project, '## Roadmap'];
  let previous: number | undefined;
  let acceptedLabel = '';
  for (const row of rows) {
    if (row.milestone_number !== previous) {
      sections.push(`### M${code(row.milestone_number)} ${row.milestone}`);
      previous = row.milestone_number;
    }
    if (row.number === null || !row.status) continue;
    const label = `M${code(row.milestone_number)}.${code(row.number)} ${row.title}`;
    const chosen = row.id === current.id;
    if (chosen) acceptedLabel = label;
    sections.push(`- ${label} · Version ${row.version} · Revision ${row.revision} · ${chosen ? 'Accepted' : labels[row.status as CheckpointStatus]}`);
  }
  sections.push(`## ${acceptedLabel}

Version ${current.version} · Revision ${current.revision_number}`);
  for (const [key, label] of [
    ['goal', 'Goal'], ['initial_situation', 'Initial situation'], ['scope', 'Scope'], ['out_of_scope', 'Out of scope'],
    ['expected_result', 'Expected result'], ['acceptance_criteria', 'Acceptance criteria'], ['practical_test', 'Practical test'],
    ['review_instructions', 'Review instructions'],
  ] as const) {
    if (current[key]?.trim()) sections.push(`### ${label}

${current[key]}`);
  }
  if (contexts.length) sections.push('## Project knowledge');
  for (const { name, content } of contexts) sections.push(`### ${name}

${content}`);
  const markdown = sections.join('\n\n') + '\n';
  if (/-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:password|passwd|secret|token|api[_-]?key)\s*[:=]\s*[^\s<[{]+|\b\w+:\/\/[^\s/@]+:[^\s/@]+@|\b(?:ghp_|github_pat_|sk-(?:proj-)?)[a-z0-9_-]{16,}/i.test(markdown)) {
    throw new ProjectError(409, 'The Markdown export contains credential-like text. Remove it from the included documentation before checking the candidate.');
  }
  if (Buffer.byteLength(markdown) > 512 * 1024) throw new ProjectError(409, 'The Markdown export exceeds 512 KiB.');
  return markdown;
}

async function insertCheckpointVersion(client: Client, checkpointId: string, targetId: string,
  definition: Definition): Promise<void> {
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO public.checkpoint_versions (checkpoint_id, project_version_id) VALUES ($1, $2) RETURNING id`,
    [checkpointId, targetId],
  );
  await client.query(
    `INSERT INTO public.checkpoint_revisions (checkpoint_version_id, revision_number, ${definitionFields.join(', ')})
     VALUES ($1, 1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [rows[0].id, ...definitionFields.map((key) => definition[key])],
  );
}

export function createCheckpointVersion(projectId: string, milestoneId: string, id: string,
  input: unknown): Promise<Checkpoint> {
  validateCheckpointPath(projectId, milestoneId, id);
  const data = fields(input, ['project_version_id', 'revision_id']);
  const targetId = optionalId(data.project_version_id, 'product version');
  if (!targetId) throw new ProjectError(400, 'Choose a product version.');
  const expected = optionalId(data.revision_id, 'revision');
  return write(projectId, async (client) => {
    const current = await readCheckpoint(client, projectId, milestoneId, id);
    requireCurrentRevision(current, expected);
    if (current.status === 'in_progress') throw new ProjectError(409, 'This checkpoint is in progress.');
    await requireNoRelease(client, projectId);
    const target = await unpublishedTarget(client, projectId, targetId);
    const sourceSequence = await versionCutoff(client, projectId, current.project_version_id);
    if (sourceSequence === null || target.sequence_number <= sourceSequence) {
      throw new ProjectError(409, 'Choose an unpublished product version after the current checkpoint version.');
    }
    await insertCheckpointVersion(client, id, target.id, current);
    return readCheckpoint(client, projectId, milestoneId, id);
  });
}

export function saveCheckpoint(projectId: string, milestoneId: string, input: unknown, id?: string): Promise<Checkpoint> {
  validateId(projectId, 'project');
  validateId(milestoneId, 'milestone');
  if (id !== undefined) validateId(id, 'checkpoint');
  const data = fields(input, ['number', 'title', ...definitionFields, id ? 'revision_id' : 'project_version_id']);
  const { number, title } = itemFields(data);
  const expected = optionalId(data.revision_id, 'revision');
  const targetId = data.project_version_id === null ? null : optionalId(data.project_version_id, 'product version');
  const definition = readDefinition(data);

  return write(projectId, async (client) => {
    await requireNoRelease(client, projectId);
    if (id !== undefined) {
      const { current, cutoff } = await checkpointForChange(client, projectId, milestoneId, id, expected);
      if (!current.editable) throw new ProjectError(409, 'Only the current unpublished concept can be edited.');
      if (number !== current.number || title !== current.title) {
        if (!current.metadata_editable) {
          throw new ProjectError(409, 'Checkpoint number and title are shared with a historical definition.');
        }
        await client.query(
          'UPDATE public.checkpoints SET number = $2, title = $3, updated_at = clock_timestamp() WHERE id = $1',
          [id, number, title],
        );
      }
      await client.query(
        `UPDATE public.checkpoint_revisions
         SET goal = $2, initial_situation = $3, scope = $4, out_of_scope = $5, expected_result = $6,
           acceptance_criteria = $7, practical_test = $8, review_instructions = $9, updated_at = clock_timestamp()
         WHERE id = $1`,
        [current.revision_id, ...definitionFields.map((key) => definition[key])],
      );
      return readCheckpoint(client, projectId, milestoneId, id, cutoff);
    }

    await readMilestone(client, projectId, milestoneId);
    const target = typeof targetId === 'string'
      ? await unpublishedTarget(client, projectId, targetId)
      : await draftTarget(client, projectId, targetId, true);
    const checkpoint = await client.query<{ id: string }>(
      'INSERT INTO public.checkpoints (milestone_id, number, title) VALUES ($1, $2, $3) RETURNING id',
      [milestoneId, number, title],
    );
    const checkpointId = checkpoint.rows[0].id;
    await insertCheckpointVersion(client, checkpointId, target.id, definition);
    return readCheckpoint(client, projectId, milestoneId, checkpointId);
  });
}
