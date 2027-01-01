import { lockedMilestone, requireEditableMilestone } from './development-runs.js';
import { roadmapVerdicts } from './milestone-validation.js';
import type { Observation } from './milestone-agent.js';
import { documentIssue, promptBytes } from './prompt-limits.js';
import { checkpointVersionSql, fixesVersionSql } from './roadmap-version.js';
import { hasReleaseSchema, requireNoRelease, type ProductRelease } from './product-releases.js';
import { planHash, planProfiles, readPlanProposal, validatePlan, type CheckpointPlan, type PlanMode, type PlanProposalRequest, type PlanRelease } from './checkpoint-plans.js';
import { attachJobReviewEvidence, reviewSnapshot, type JobReviewEvidence } from './review.js';
import { enforceReserve, readReserve, lockQuotaSource, pendingQuotaStop } from './quota.js';
import { developmentWorkspace } from './checkpoint-git.js';
import { readAcceptance } from './acceptance.js';
import { createHash } from 'node:crypto';
import { DatabaseError, type Client } from 'pg';
import {
  discardedRevisionSql, hasRevisionRestartSchema, readGitOperation, setAsideRevisionSql, type GitOperation,
} from './checkpoint-git.js';
import { withDatabase } from './database.js';
import { ProjectError, requireWritableProject, validateId, withLockedProject } from './projects.js';
import { isRoadmapNumber, maxRoadmapNumber } from './roadmap-number.js';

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
export type CheckpointStatus = 'concept' | 'in_progress' | 'provisional' | 'accepted';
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
export type CodeTreeJob = JobReviewEvidence & {
  milestone_run_id?: string;
  project_version_id?: string;
  waiting_for_input?: boolean;
  id: string;
  title: string;
  status: string;
  job_type: string;
  parent_job_id?: string | null;
  cancel_requested_at: string | null;
};
type RoadmapCheckpoint = RoadmapItem & {
  validation_status?: Observation['status'];
  validation_version_id?: string;
  helper?: 'queued' | 'running';
  plan_state?: 'Proposal' | 'Stale proposal' | 'Plan error' | 'Plan validated' | 'Plan released' | 'Plan cancelled';
  kind?: 'fixes';
  auto_release?: boolean;
  status: CheckpointStatus;
  code_jobs?: CodeTreeJob[];
};
export type Progress = { accepted: number; total: number };
export type RoadmapBranch = RoadmapItem & {
  milestone_run_id?: string;
  project_version_id?: string;
  code_jobs?: CodeTreeJob[];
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
  { review_instructions: string | null; advisory_visual_review?: string | null };
const editableDefinitionFields = [...definitionFields, 'advisory_visual_review'] as const;
const compactDefinitionFields = ['requirement', 'test_instruction'] as const;

// Keep the stored revision and its plan hash unchanged. Only use the shorter
// editor when every field of the revision can be represented there.
export function checkpointDefinitionView(definition: Definition) {
  const { goal, practical_test } = definition;
  const extended_definition = !goal.trim() || !practical_test.trim() || goal !== definition.acceptance_criteria ||
    !!(definition.initial_situation || definition.scope || definition.out_of_scope || definition.expected_result ||
      definition.review_instructions || definition.advisory_visual_review);
  return { requirement: goal, test_instruction: practical_test, extended_definition };
}

type CheckpointRevision = RoadmapItem & Definition & RevisionSummary & {
  kind?: 'fixes';
  editable: boolean;
  metadata_editable: boolean;
  backlog_sources?: { id: string; revision: number }[];
  auto_release?: boolean;
  planning?: {
    plan: CheckpointPlan | null; hash: string | null; release: PlanRelease | null;
    criteria: ReturnType<typeof reviewSnapshot>['criteria'];
    definition_hash: string;
    proposal?: { id: string; status: string; stale: boolean; mode?: PlanMode; schema_version?: string; adoptable?: boolean; diagnostics?: string[] };
  };
};
export type Checkpoint = CheckpointRevision & ReturnType<typeof checkpointDefinitionView>;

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

export function itemFields({ number, title }: Record<string, unknown>): Omit<RoadmapItem, 'id'> {
  if (!isRoadmapNumber(number)) {
    throw new ProjectError(400, `Enter a whole number from 1 to ${maxRoadmapNumber}.`);
  }
  return { number, title: line(title, 'title') };
}

function markdown(value: unknown, label: string, limit = promptBytes): string {
  if (typeof value !== 'string' || value.includes('\0') || !value.isWellFormed()) {
    throw new ProjectError(400, `Enter valid text for ${label}.`);
  }
  const size = documentIssue(label, value, limit);
  if (size) throw new ProjectError(400, size);
  return value;
}

export { write as writeRoadmap };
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

function optionalId(value: unknown, label: 'product version' | 'revision' | 'workspace' | 'checkpoint version' | 'job' | 'execution'): string | undefined {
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

// HTTP and MCP expose the same compact index keyed by the tree node.
export function roadmapJobIndex(branches: RoadmapBranch[]) {
  return Object.fromEntries(branches.flatMap(branch => [
    ...(branch.code_jobs ? [[branch.id, branch.code_jobs]] : []),
    ...branch.checkpoints.map(checkpoint => [checkpoint.id, checkpoint.code_jobs]),
  ]));
}

export function listRoadmap(projectId: string, versionId?: string, includeCodeJobs = false,
  changesOnly = false): Promise<RoadmapBranch[]> {
  validateId(projectId, 'project');
  optionalId(versionId, 'product version');
  if (changesOnly && versionId === undefined) throw new ProjectError(400, 'Choose a product version to view its changes.');
  return withDatabase(2000, async client => {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    try {
      return await readRoadmap(client, projectId, versionId, includeCodeJobs, changesOnly);
    } finally { await client.query('ROLLBACK'); }
  });
}

export function suggestRoadmapNumber(projectId: string, milestoneId?: string) {
  validateId(projectId, 'project');
  if (milestoneId !== undefined) validateId(milestoneId, 'milestone');
  return withDatabase(2000, async client => {
    const { rows: [scope] } = milestoneId === undefined
      ? await client.query<{ highest: number | null }>(`
          SELECT (SELECT max(m.number) FROM public.milestones m WHERE m.project_id=p.id) AS highest
          FROM public.projects p WHERE p.id=$1`, [projectId])
      : await client.query<{ highest: number | null }>(`
          SELECT (SELECT max(c.number) FROM public.checkpoints c WHERE c.milestone_id=m.id) AS highest
          FROM public.milestones m WHERE m.project_id=$1 AND m.id=$2`, [projectId, milestoneId]);
    if (!scope) throw new ProjectError(404, milestoneId === undefined ? 'Project not found.' : 'Milestone not found.');
    const next = (Math.floor((scope.highest ?? 0) / 10) + 1) * 10;
    return { number: next <= maxRoadmapNumber ? next : null };
  });
}

// Limit the tree preview to a single run per branch. The version
// selector must never show a job from a different product version.
async function roadmapRuns(client: Client, project: string, version: string | undefined, includeJobs: boolean) {
  type RunItem = { milestone_id: string; milestone_run_id: string; project_version_id: string;
    code_jobs?: (CodeTreeJob & {revision_id: string | null})[] };
  const runs = new Map<string, Omit<RunItem, 'milestone_id'>>();
  const { rows } = await client.query<RunItem>(`WITH selected AS (
      SELECT DISTINCT ON (r.milestone_id) r.milestone_id, r.id AS milestone_run_id, r.version_id AS project_version_id
      FROM public.milestone_runs r JOIN public.project_versions pv ON pv.id=r.version_id AND pv.project_id=r.project_id
      WHERE r.project_id=$1 AND ($2::uuid IS NULL OR r.version_id=$2)
      ORDER BY r.milestone_id, pv.sequence_number DESC
    )
    SELECT s.*${includeJobs ? `, (SELECT coalesce(json_agg(j ORDER BY j.created_at,j.id), '[]'::json)
      FROM (SELECT id, title, status, job_type, cancel_requested_at, parent_job_id, created_at,
        checkpoint_revision_id AS revision_id, milestone_run_id, s.project_version_id
        FROM public.jobs WHERE project_id=$1 AND milestone_run_id=s.milestone_run_id
        ORDER BY status='running' DESC, (job_type='CODE' AND parent_job_id IS NULL) DESC, created_at DESC, id DESC
        LIMIT 5) j) AS code_jobs` : ''} FROM selected s`, [project, version]);
  for (const {milestone_id, ...run} of rows) runs.set(milestone_id, run);
  return runs;
}

export async function readRoadmap(client: Client, projectId: string, versionId?: string,
  includeCodeJobs = false, changesOnly = false): Promise<RoadmapBranch[]> {
  const cutoff = await versionCutoff(client, projectId, versionId);
  const workflow = await hasWorkflow(client);
  const runJobs = !!(await client.query('SELECT 1 FROM public.schema_migrations WHERE version=76')).rowCount;
  const planning = includeCodeJobs && !!(await client.query('SELECT 1 FROM public.schema_migrations WHERE version=53')).rowCount;
  type SelectedCheckpoint = Omit<RoadmapCheckpoint, 'code_jobs'> & {
    selected_revision: string;
    validation_version_id: string;
    planning?: {
      status: string;
      result: string | null;
      request: PlanProposalRequest & { definition_hash: string; plan_hash?: string };
      definition: Definition & { revision_id: string; title: string };
    };
    code_jobs?: (CodeTreeJob & { revision_id: string })[];
  };
  const { rows } = await client.query<(RoadmapItem & { checkpoints: SelectedCheckpoint[] }) | { id: null }>(
    `SELECT m.id, m.number, m.title,
       COALESCE(json_agg(jsonb_build_object('id', c.id, 'number', c.number, 'title', c.title, 'status', selected.status
         , 'selected_revision', selected.revision_id, 'validation_version_id', selected.project_version_id
         ${workflow ? `, 'auto_release', selected.auto_release` : ''}
         ${includeCodeJobs ? `, 'code_jobs', code.jobs` : ''})
         ${includeCodeJobs ? `|| jsonb_strip_nulls(jsonb_build_object('helper', helper.status))` : ''}
         ${planning ? `|| jsonb_strip_nulls(jsonb_build_object(
           'plan_state', CASE WHEN selected.released THEN 'Plan released' WHEN selected.saved THEN 'Plan validated' END,
           'planning', CASE WHEN NOT selected.saved AND proposal.status IS NOT NULL THEN jsonb_build_object(
             'definition', CASE WHEN proposal.status='completed' THEN jsonb_build_object(
               'revision_id', selected.revision_id, 'title', c.title,
               ${editableDefinitionFields.map(key => `'${key}', selected.${key}`).join(', ')}) END,
             'status', proposal.status,
             'result', proposal.result, 'request', proposal.request) END))` : ''}
         || CASE WHEN ${fixesVersionSql} IS NOT NULL THEN '{"kind":"fixes"}'::jsonb ELSE '{}'::jsonb END
         ORDER BY ${fixesVersionSql} IS NOT NULL, c.number) FILTER (WHERE selected.status IS NOT NULL), '[]'::json) AS checkpoints
     FROM public.projects p LEFT JOIN public.milestones m ON m.project_id = p.id
     LEFT JOIN public.checkpoints c ON c.milestone_id = m.id
     LEFT JOIN LATERAL (
       SELECT cv.status, cv.project_version_id, ${workflow ? 'cv.auto_release,' : ''} r.id AS revision_id
         ${planning ? ', r.development_plan IS NOT NULL AS saved, r.plan_release IS NOT NULL AS released, ' + editableDefinitionFields.map(key => 'r.' + key).join(', ') : ''}
       FROM public.checkpoint_versions cv
       JOIN public.project_versions pv ON pv.id = cv.project_version_id AND pv.project_id = p.id
       JOIN public.checkpoint_revisions r ON r.checkpoint_version_id = cv.id
       WHERE cv.checkpoint_id = c.id AND ${checkpointVersionSql('$2')}
         AND (NOT $3::boolean OR pv.sequence_number = $2)
       ORDER BY pv.sequence_number DESC, r.revision_number DESC LIMIT 1
     ) selected ON true
     ${includeCodeJobs ? `LEFT JOIN LATERAL (
       SELECT COALESCE(json_agg(json_build_object('id', j.id, 'title', j.title, 'status', j.status,
         'job_type', j.job_type, 'cancel_requested_at', j.cancel_requested_at,
         'parent_job_id', j.parent_job_id, 'revision_id', j.revision_id) ORDER BY j.created_at, j.id), '[]'::json) jobs
       FROM (
         SELECT id, title, status, job_type, cancel_requested_at, parent_job_id, created_at,
           checkpoint_revision_id AS revision_id FROM public.jobs source
         WHERE project_id = p.id AND checkpoint_revision_id = selected.revision_id
           ${runJobs ? 'AND source.milestone_run_id IS NULL' : ''}
           AND job_type IN ('CODE', 'REVIEW', 'VALIDATE') AND git_operation_id IS NOT NULL
         ORDER BY (status = 'running') DESC, (id = (
           SELECT primary_code.id FROM public.jobs primary_code
           WHERE primary_code.project_id = p.id AND primary_code.checkpoint_revision_id = selected.revision_id
             ${runJobs ? 'AND primary_code.milestone_run_id IS NULL' : ''}
             AND primary_code.job_type = 'CODE' AND primary_code.parent_job_id IS NULL AND primary_code.git_operation_id IS NOT NULL
           ORDER BY primary_code.created_at DESC, primary_code.id DESC LIMIT 1
         )) DESC NULLS LAST, created_at DESC, id DESC LIMIT 5
       ) j
     ) code ON true
     LEFT JOIN LATERAL (
       SELECT status FROM public.jobs WHERE project_id=p.id AND checkpoint_revision_id=selected.revision_id
         AND job_type='HELPER' AND status IN ('queued','running')
       ORDER BY status='running' DESC LIMIT 1
     ) helper ON true` : ''}
     ${planning ? `LEFT JOIN LATERAL (
       SELECT status, CASE WHEN status='completed' AND octet_length(result)<=163840 THEN result END AS result,
         context_snapshot->0->'planning_request' AS request
       FROM public.jobs WHERE project_id=p.id AND checkpoint_revision_id=selected.revision_id
         AND NOT selected.saved AND job_type='HELPER' AND executor<>'shell'
         AND context_snapshot->0 ? 'planning_request' AND NOT imported_history
       ORDER BY created_at DESC,id DESC LIMIT 1
     ) proposal ON true` : ''}
     WHERE p.id = $1 GROUP BY m.id ORDER BY m.number`,
    [projectId, cutoff, changesOnly],
  );
  if (!rows.length) throw new ProjectError(404, 'Project not found.');
  const versions = new Set(rows.flatMap(row => row.id === null ? [] : row.checkpoints.map(cp => cp.validation_version_id)));
  const verdicts = await roadmapVerdicts(client, projectId, [...versions]);
  const runs = runJobs ? await roadmapRuns(client, projectId, versionId, includeCodeJobs) : undefined;
  if (includeCodeJobs) {
    const jobs: (CodeTreeJob & {revision_id: string | null})[] = rows.flatMap(row =>
      row.id === null ? [] : row.checkpoints.flatMap(checkpoint => checkpoint.code_jobs ?? []));
    if (runs) for (const run of runs.values()) jobs.push(...(run.code_jobs ?? []));
    await attachJobReviewEvidence(client, jobs);
  }
  return rows.flatMap(row => {
    if (row.id === null || (cutoff !== null && !row.checkpoints.length)) return [];
    const checkpoints = row.checkpoints.map(({ code_jobs, planning, selected_revision, ...checkpoint }) => {
      checkpoint.validation_status = verdicts.get(selected_revision) ?? 'OPEN';
      // Validate in the same snapshot as the tree. Never expose the HELPER result or request here.
      if (planning?.status === 'completed') {
        const { definition, request, result } = planning;
        const stale = request.plan_hash != null || request.definition_hash !== planningDefinitionHash(definition);
        checkpoint.plan_state = stale ? 'Stale proposal' :
          readPlanProposal(result, request, definition.revision_id, definition.acceptance_criteria).plan ? 'Proposal' : 'Plan error';
      }
      if (planning?.status === 'failed') checkpoint.plan_state = 'Plan error';
      if (planning?.status === 'cancelled') checkpoint.plan_state = 'Plan cancelled';
      return code_jobs ? { ...checkpoint, code_jobs: code_jobs.map(({ revision_id, ...job }) => job) } : checkpoint;
    });
    return [{ ...summarizeBranch({ ...row, checkpoints }), ...runs?.get(row.id) }];
  });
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
                      WHERE r.checkpoint_version_id = cv.id
                        AND (r.revision_number > 1 OR to_jsonb(r)->>'plan_release' IS NOT NULL)))
       )) AS editable
     FROM public.milestones m JOIN public.projects p ON p.id = m.project_id
     WHERE m.project_id = $1 AND m.id = $2
     AND ($3::integer IS NULL OR EXISTS (
       SELECT 1 FROM public.checkpoints c
       JOIN public.checkpoint_versions cv ON cv.checkpoint_id = c.id
       JOIN public.project_versions pv ON pv.id = cv.project_version_id AND pv.project_id = m.project_id
       JOIN public.checkpoint_revisions r ON r.checkpoint_version_id = cv.id
       WHERE c.milestone_id = m.id AND ${checkpointVersionSql('$3')}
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
    await requireEditableMilestone(client,projectId,id);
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
    AND ${checkpointVersionSql('$4')}`;

function validateCheckpointPath(projectId: string, milestoneId: string, id: string): void {
  validateId(projectId, 'project');
  validateId(milestoneId, 'milestone');
  validateId(id, 'checkpoint');
}

async function readCheckpoint(client: Client, projectId: string, milestoneId: string, id: string,
  cutoff: number | null = null, revisionId?: string): Promise<Checkpoint> {
  const sequential = await hasReleaseSchema(client);
  // When versions are planned in advance, a later product row alone does not freeze a Concept.
  const { rows } = await client.query<CheckpointRevision>(
    `SELECT selected.*,
       fixes_version IS NULL AND draft_editable AND NOT discarded AND (plan_release IS NULL OR plan_release = 'null'::jsonb) AS editable,
       fixes_version IS NULL AND draft_editable AND NOT discarded AND (plan_release IS NULL OR plan_release = 'null'::jsonb) AND revision_count = 1 AS metadata_editable
     FROM (
       SELECT c.id, c.number, c.title, ${fixesVersionSql} AS fixes_version, ${await revisionSummary(client)},
         ${await hasWorkflow(client) ? 'cv.auto_release,' : ''}
         ${definitionFields.map((field) => 'r.' + field).join(', ')},
         to_jsonb(r)->>'advisory_visual_review' AS advisory_visual_review,
         to_jsonb(r)->'development_plan' AS development_plan,
         to_jsonb(r)->'plan_release' AS plan_release,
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
  const { revision_count, sequence_number, draft_editable, development_plan, plan_release, fixes_version, ...revision } = rows[0] as CheckpointRevision &
    { revision_count: string; sequence_number: number; draft_editable: boolean; fixes_version: string | null;
      development_plan: CheckpointPlan | null; plan_release: PlanRelease | null };
  const checkpoint = { ...revision, ...checkpointDefinitionView(revision) };
  if (fixes_version) {
    checkpoint.kind = 'fixes';
    if (!plan_release?.fixes) return checkpoint;
  }
  if ((await client.query('SELECT 1 FROM public.schema_migrations WHERE version=53')).rowCount) {
    checkpoint.planning = {
      plan: development_plan, hash: development_plan ? planHash(development_plan, checkpoint.revision_id) : null,
      release: plan_release, criteria: reviewSnapshot(checkpoint.revision_id, checkpoint.acceptance_criteria).criteria,
      definition_hash: planningDefinitionHash(checkpoint),
    };
  }
  if ((await client.query('SELECT 1 FROM public.schema_migrations WHERE version=43')).rowCount) {
    const sources = await client.query<{ id: string; revision: number }>(
      `SELECT 'BL-' || lpad(number::text, greatest(3,length(number::text)), '0') AS id, revision-1 AS revision
       FROM public.backlog_revisions WHERE project_id=$1 AND checkpoint_id=$2 AND transferred ORDER BY number`,
      [projectId, id]);
    if (sources.rows.length) checkpoint.backlog_sources = sources.rows;
  }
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
  return withDatabase(2000, async client => {
    const cp = await readCheckpoint(client,projectId,milestoneId,id,await versionCutoff(client,projectId,versionId),revisionId);
    if (cp.editable && await lockedMilestone(client,projectId,milestoneId)) cp.editable = cp.metadata_editable = false;
    return cp;
  });
}

async function editablePlan(client: Client, project: string, milestone: string, checkpoint: string,
  revision: string, data: Record<string, unknown>) {
  await requireEditableMilestone(client,project,milestone);
  const { current, cutoff } = await checkpointForChange(client, project, milestone, checkpoint, revision);
  if (!current.planning) throw new ProjectError(409, 'Checkpoint planning requires migration 053.');
  if (!current.editable || current.planning.release) throw new ProjectError(409, 'Only the current unpublished concept plan can be edited.');
  if (current.planning.hash !== data.expected_plan_hash) throw new ProjectError(409, 'The plan changed. Reload before continuing.');
  if (data.expected_definition_hash !== undefined && current.planning.definition_hash !== data.expected_definition_hash)
    throw new ProjectError(409, 'The checkpoint definition changed. Reopen the plan before continuing.');
  await requireNoRelease(client, project);
  if (await readGitOperation(client, revision))
    throw new ProjectError(409, 'Choose an unreleased revision to start planning.');
  return { current, cutoff, planning: current.planning };
}

// The caller holds the writable project lock through validation and persistence.
export async function storeCheckpointPlan(client: Client, project: string, milestone: string, checkpoint: string,
  revision: string, data: Record<string, unknown>) {
  const { current, cutoff } = await editablePlan(client, project, milestone, checkpoint, revision, data);
  const plan = data.plan === null ? null : validatePlan(data.plan, revision, current.acceptance_criteria,
    'compatible');
  if (plan?.execution_context || plan?.work_packages.some(item => item.model !== undefined || item.reasoning_effort !== undefined))
    await planProfiles(client, project, await developmentWorkspace(client, project), plan, revision);
  await client.query('UPDATE public.checkpoint_revisions SET development_plan=$2 WHERE id=$1', [revision, plan]);
  return (await readCheckpoint(client, project, milestone, checkpoint, cutoff)).planning!;
}

function planningDefinition(checkpoint: Definition & { title: string }) {
  return { title: checkpoint.title, ...Object.fromEntries(editableDefinitionFields.map(key => [key, checkpoint[key] ?? null])) };
}

function planningDefinitionHash(checkpoint: Definition & { title: string; revision_id: string }) {
  return createHash('sha256').update(JSON.stringify([checkpoint.revision_id, planningDefinition(checkpoint)])).digest('hex');
}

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
  if (!active) return { ambiguous: false, active: null, revision: null };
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

export function readDefinition(data: Record<string, unknown>, current?: Definition): Definition {
  if (compactDefinitionFields.some(key => Object.hasOwn(data, key))) {
    if (editableDefinitionFields.some(key => Object.hasOwn(data, key))) {
      throw new ProjectError(400, 'Use requirement and test_instruction together or supply the extended definition separately.');
    }
    const requirement = markdown(data.requirement, 'requirement');
    const instruction = markdown(data.test_instruction, 'test instruction');
    if (!requirement.trim() || !instruction.trim()) {
      throw new ProjectError(400, 'Enter a requirement and a test instruction.');
    }
    // A compact update cannot discard an extended revision's additional text
    // or overwrite its independently authored acceptance criteria.
    const criteria = current?.acceptance_criteria;
    data = { ...current, goal: requirement, practical_test: instruction,
      acceptance_criteria: criteria && criteria !== current?.goal ? criteria : requirement };
  }
  const definition = Object.fromEntries(editableDefinitionFields.map((key) => {
    if (key !== 'review_instructions' && key !== 'advisory_visual_review') {
      return [key, markdown(data[key] === undefined ? '' : data[key], key.replaceAll('_', ' '))];
    }
    if (data[key] === undefined || data[key] === null) return [key, null];
    const value = markdown(data[key], key, key === 'advisory_visual_review' ? 32 * 1024 : promptBytes);
    return [key, value.trim() ? value : null];
  })) as Definition;
  const size = documentIssue('definition', definitionFields.map(key => definition[key]).join(''), promptBytes);
  if (size) throw new ProjectError(400, size);
  return definition;
}

async function advisoryVisualReviewAvailable(client: Client, value: string | null) {
  const available = !!(await client.query('SELECT 1 FROM public.schema_migrations WHERE version=50')).rowCount;
  if (!available && value) throw new ProjectError(409, 'Advisory visual review requires migration 050.');
  return available;
}

async function milestoneOperation(client:Client, project:string, revision:string) {
  const {rows:[row]} = await client.query<{operation_id:string}>(`SELECT m.operation_id FROM public.milestone_runs m
    WHERE m.project_id=$1 AND m.plan->'checkpoints' @> jsonb_build_array(jsonb_build_object('revision',$2::uuid))`,
    [project,revision]);
  return row?.operation_id;
}

export function openCheckpointGit(projectId: string, milestoneId: string, id: string,
  versionId?: string, revisionId?: string): Promise<GitOperation | null> {
  validateCheckpointPath(projectId, milestoneId, id);
  optionalId(versionId, 'product version');
  optionalId(revisionId, 'revision');
  return withDatabase(2000, async client => {
    const checkpoint = await readCheckpoint(client, projectId, milestoneId, id,
      await versionCutoff(client, projectId, versionId), revisionId);
    return readGitOperation(client, checkpoint.revision_id, await milestoneOperation(client,projectId,checkpoint.revision_id));
  });
}

export function openCheckpointAcceptance(project: string, milestone: string, checkpoint: string,
  version?: string, revision?: string) {
  validateCheckpointPath(project, milestone, checkpoint);
  optionalId(version, 'product version');
  optionalId(revision, 'revision');
  return withDatabase(2000, async client => {
    const current = await readCheckpoint(client, project, milestone, checkpoint, await versionCutoff(client, project, version), revision);
    return readAcceptance(client,current.revision_id,await milestoneOperation(client,project,current.revision_id));
  });
}

async function insertCheckpointVersion(client: Client, checkpointId: string, targetId: string,
  definition: Definition): Promise<void> {
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO public.checkpoint_versions (checkpoint_id, project_version_id) VALUES ($1, $2) RETURNING id`,
    [checkpointId, targetId],
  );
  const visual = definition.advisory_visual_review;
  if (visual) await advisoryVisualReviewAvailable(client, visual);
  await client.query(
    `INSERT INTO public.checkpoint_revisions (checkpoint_version_id, revision_number, ${definitionFields.join(', ')}
       ${visual ? ', advisory_visual_review' : ''})
     VALUES ($1, 1, $2, $3, $4, $5, $6, $7, $8, $9 ${visual ? ', $10' : ''})`,
    [rows[0].id, ...definitionFields.map((key) => definition[key]), ...(visual ? [visual] : [])],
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
    await requireEditableMilestone(client,projectId,milestoneId);
    const current = await readCheckpoint(client, projectId, milestoneId, id);
    requireCurrentRevision(current, expected);
    if (current.kind === 'fixes') throw new ProjectError(409, 'The Fixes collection belongs to its original product version.');
    if (current.status === 'in_progress') throw new ProjectError(409, 'This checkpoint is in progress.');
    await requireNoRelease(client, projectId);
    const target = await unpublishedTarget(client, projectId, targetId);
    const sourceSequence = await versionCutoff(client, projectId, current.project_version_id);
    if (sourceSequence === null || target.sequence_number <= sourceSequence) {
      throw new ProjectError(409, 'Choose an unpublished product version after the current checkpoint version.');
    }
    await requireEditableMilestone(client,projectId,milestoneId,target.id);
    await insertCheckpointVersion(client, id, target.id, current);
    return readCheckpoint(client, projectId, milestoneId, id);
  });
}

export function saveCheckpoint(projectId: string, milestoneId: string, input: unknown, id?: string): Promise<Checkpoint> {
  validateId(projectId, 'project');
  validateId(milestoneId, 'milestone');
  if (id !== undefined) validateId(id, 'checkpoint');
  const data = fields(input, ['number', 'title', 'auto_release', ...compactDefinitionFields, ...editableDefinitionFields,
    id ? 'revision_id' : 'project_version_id']);
  const { number, title } = itemFields(data);
  const expected = optionalId(data.revision_id, 'revision');
  const targetId = data.project_version_id === null ? null : optionalId(data.project_version_id, 'product version');
  // Preserve validation before any database access. Only a compact edit
  // needs the current revision to validate its complete, merged definition.
  const submitted = id !== undefined && compactDefinitionFields.some(key => Object.hasOwn(data, key))
    ? undefined : readDefinition(data);
  const flag = data.auto_release;
  if (flag !== undefined && typeof flag !== 'boolean') throw new ProjectError(400, 'Choose AutoRelease on or off.');
  return write(projectId, async (client) => {
    await requireEditableMilestone(client,projectId,milestoneId);
    await requireNoRelease(client, projectId);
    if (flag !== undefined && !await hasWorkflow(client)) throw new ProjectError(409, 'AutoRelease requires migration 033.');
    if (id !== undefined) {
      const { current, cutoff } = await checkpointForChange(client, projectId, milestoneId, id, expected);
      if (!current.editable) throw new ProjectError(409, 'Only the current unpublished concept can be edited.');
      const definition = submitted ?? readDefinition(data, current);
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
      if (Object.hasOwn(data, 'advisory_visual_review') &&
          await advisoryVisualReviewAvailable(client, definition.advisory_visual_review ?? null)) {
        await client.query('UPDATE public.checkpoint_revisions SET advisory_visual_review=$2 WHERE id=$1',
          [current.revision_id, definition.advisory_visual_review]);
      }
      if (flag !== undefined) await client.query('UPDATE public.checkpoint_versions SET auto_release=$2 WHERE id=$1',
        [current.checkpoint_version_id, flag]);
      return readCheckpoint(client, projectId, milestoneId, id, cutoff);
    }

    return insertConcept(client, projectId, milestoneId, number, title, submitted!, targetId, flag);
  });
}

// The caller holds the writable project lock for the entire creation.
export async function insertConcept(client: Client, projectId: string, milestoneId: string, number: number,
  title: string, definition: Definition, targetId?: string | null, flag?: boolean) {
  await readMilestone(client, projectId, milestoneId);
  const target = typeof targetId === 'string'
    ? await unpublishedTarget(client, projectId, targetId)
    : await draftTarget(client, projectId, targetId, true);
  await requireEditableMilestone(client,projectId,milestoneId,target.id);
  const checkpoint = await client.query<{ id: string }>(
    'INSERT INTO public.checkpoints (milestone_id, number, title) VALUES ($1, $2, $3) RETURNING id',
    [milestoneId, number, title],
  );
  const checkpointId = checkpoint.rows[0].id;
  await insertCheckpointVersion(client, checkpointId, target.id, definition);
  if (flag) await client.query('UPDATE public.checkpoint_versions SET auto_release=true WHERE checkpoint_id=$1 AND project_version_id=$2',
    [checkpointId, target.id]);
  return readCheckpoint(client, projectId, milestoneId, checkpointId);
}

async function hasWorkflow(client: Client) {
  return Boolean((await client.query('SELECT 1 FROM public.schema_migrations WHERE version=33')).rowCount);
}

export function projectWorkflow(project: string, input?: unknown, stream = false) {
  validateId(project, 'project');
  if (input === undefined) return withDatabase(2000, async client => {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const { rows: [row] } = await client.query<{
      enabled: boolean | null; retries: string | null; readonly: boolean; archived: boolean;
      available: boolean; routing: boolean; source: string | null; pause: string | null;
    }>(
      // A concurrent off/on pair can leave the same value between two SSE
      // snapshots while a client has already read the intermediate state.
      // Compare opaque project row versions, never order transaction IDs.
      `SELECT ${stream ? "encode(sha256(convert_to(p.id::text || ':' || p.xmin::text,'UTF8')),'hex') AS workflow_version," : ''}
        p.readonly, p.archived, to_jsonb(p)->>'automatic_code_retries' AS retries, to_jsonb(p)->'auto_workflow' AS enabled, to_jsonb(p) ? 'token_limit' AS metering,
        to_jsonb(p)->'ai_profiles' ? 'provider_policy' AS routing, to_jsonb(p) ? 'quota_source' AS available, to_jsonb(p)->>'quota_source' AS source, to_jsonb(p)->>'quota_pause' AS pause,
        to_jsonb(p)->'budget_history'->-1 AS latest_budget_event FROM public.projects p WHERE id=$1`, [project]);
    if (!row) throw new ProjectError(404, 'Project not found.');
    const { retries, readonly, archived, available, routing, source, pause, ...status } = row;
    const stop = pause || (source && !readonly && !archived && await pendingQuotaStop(client, project)) || null;
    if (stop) status.enabled = false;
    const quota = available ? { source, pause: stop, ...(routing && { routing }),
      measurement: source ? await readReserve(client, source) : null,
      sources: (await client.query('SELECT id,name,hostname FROM public.agents WHERE enabled ORDER BY name,hostname,id')).rows } : undefined;
    const result = status;
    await client.query('COMMIT');
    return { ...result, quota };
  });
  const {enabled,quota_source} = fields(input,['enabled','quota_source']);
  if (quota_source !== undefined) {
    if (Object.keys(input as object).length !== 1 || (quota_source !== null && typeof quota_source !== 'string'))
      throw new ProjectError(400, 'Choose one weekly quota source or disable protection.');
    if (quota_source !== null) validateId(quota_source, 'agent');
    return withLockedProject(project, async (client, state) => {
      requireWritableProject(state);
      if (!('quota_source' in state)) throw new ProjectError(409, 'Weekly quota protection requires migration 037.');
      if (state.ai_profiles?.provider_policy && state.quota_source !== quota_source)
        throw new ProjectError(409, 'Disable the provider policy before changing the weekly quota source.');
      if (quota_source && !(await client.query('SELECT 1 FROM public.agents WHERE id=$1 AND enabled', [quota_source])).rowCount)
        throw new ProjectError(400, 'Choose an enabled quota source.');
      if (quota_source) await lockQuotaSource(client, quota_source);
      await enforceReserve(client, state);
      const { rows: [updated] } = await client.query(`UPDATE public.projects SET quota_source=$2,
        quota_acknowledged_stop=CASE WHEN quota_source IS DISTINCT FROM $2 THEN
          (SELECT stop_id FROM public.quota_source_stops WHERE agent_id=$2) ELSE quota_acknowledged_stop END
        WHERE id=$1 RETURNING *`, [project, quota_source]);
      await enforceReserve(client, updated);
      return { enabled: updated.auto_workflow, quota_source };
    });
  }

  if (Object.keys(input as object).length !== 1) throw new ProjectError(400, 'Choose one workflow action.');
  if (typeof enabled !== 'boolean') throw new ProjectError(400, 'Choose Enabled or Disabled.');
  return write(project, async client => {
    if (!await hasWorkflow(client)) throw new ProjectError(409, 'Auto-Workflow requires migration 033.');
    if (enabled) {
      const { rows: [state] } = await client.query('SELECT * FROM public.projects WHERE id=$1', [project]);
      if ('quota_pause' in state) {
        if (state.quota_source) {
          await lockQuotaSource(client, state.quota_source);
          await enforceReserve(client, state);
          await client.query(`UPDATE public.projects SET quota_acknowledged_stop=
            (SELECT stop_id FROM public.quota_source_stops WHERE agent_id=$2) WHERE id=$1`, [project, state.quota_source]);
        }
        const reason = await enforceReserve(client, { ...state, auto_workflow: true });
        if (reason) return { enabled: false, detail: reason };
        await client.query('UPDATE public.projects SET quota_pause=NULL WHERE id=$1', [project]);
      }
    }
    await client.query('UPDATE public.projects SET auto_workflow=$2 WHERE id=$1', [project, enabled]);
    return { enabled };
  });
}
