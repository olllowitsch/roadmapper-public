import type { Client } from 'pg';
import { readValidationReport } from './milestone-validation.js';
import { requireBrowserSession } from './operator-actor.js';
import { requireEditableMilestone } from './development-runs.js';
import { z } from 'zod';
import { insertConcept, itemFields, readDefinition, writeRoadmap } from './roadmap.js';
import { requireNoRelease } from './product-releases.js';
import { withDatabase } from './database.js';
import { ProjectError, requireWritableProject, validateId, withLockedProject } from './projects.js';
import { maxRoadmapNumber } from './roadmap-number.js';

export type BacklogEntry = {
  id: string; revision: number; category: string; title: string; description: string; origin: string;
  priority: 'low' | 'normal' | 'high'; status: 'open' | 'deferred' | 'done';
  milestone_id: string | null; checkpoint_id: string | null; assignment: string; recorded_at: string; transferred: boolean;
};
type Summary = Omit<BacklogEntry, 'description' | 'origin' | 'milestone_id' | 'checkpoint_id' | 'transferred'> &
  { transfer_source_revision: number | null };
type Target = { id: string; kind: 'milestone' | 'checkpoint'; label: string };
export type BacklogList = { entries: Summary[]; targets: Target[] };

const summary = `'BL-' || lpad(number::text, greatest(3,length(number::text)), '0') AS id,
  revision, category, title, priority, status, assignment, recorded_at`;
const detail = summary + ', description, origin, milestone_id, checkpoint_id, transferred';
const targets = `SELECT id, kind, label FROM (
    SELECT m.id, 'milestone' AS kind, concat('M',m.number,' · ',m.title) AS label, m.number AS milestone, 0 AS checkpoint
    FROM public.milestones m WHERE m.project_id=$1
    UNION ALL SELECT c.id, 'checkpoint', concat('M',m.number,'.',c.number,' · ',c.title), m.number, c.number
    FROM public.checkpoints c JOIN public.milestones m ON m.id=c.milestone_id WHERE m.project_id=$1
  ) target ORDER BY milestone, checkpoint`;

function itemNumber(id: unknown) {
  if (typeof id !== 'string' || !/^BL-(?:\d{3}|[1-9]\d{3,8})$/.test(id) || id === 'BL-000')
    throw new ProjectError(400, 'Use a backlog ID such as BL-010.');
  return Number(id.slice(3));
}

export function listBacklog(project: string): Promise<BacklogList> {
  validateId(project, 'project');
  return withDatabase(2000, async client => {
    if (!(await client.query('SELECT 1 FROM public.projects WHERE id=$1', [project])).rowCount)
      throw new ProjectError(404, 'Project not found.');
    const entries = await client.query<Summary>(`SELECT DISTINCT ON (number) ${summary},
      max(revision-1) FILTER (WHERE transferred) OVER (PARTITION BY number) AS transfer_source_revision
      FROM public.backlog_revisions WHERE project_id=$1 ORDER BY number,revision DESC`, [project]);
    return { entries: entries.rows, targets: (await client.query<Target>(targets, [project])).rows };
  });
}

export function backlogHistory(project: string, id: string) {
  validateId(project, 'project');
  const number = itemNumber(id);
  return withDatabase(2000, async client => {
    const { rows } = await client.query<BacklogEntry>(`SELECT ${detail} FROM public.backlog_revisions
      WHERE project_id=$1 AND number=$2 ORDER BY revision DESC`, [project, number]);
    if (!rows.length) throw new ProjectError(404, 'Backlog entry not found.');
    return rows;
  });
}

function backlogFields(input: unknown, id?: string) {
  const allowed = ['category','title','description','origin','priority','status','milestone_id','checkpoint_id',id ? 'revision' : 'id'];
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(k => !allowed.includes(k)))
    throw new ProjectError(400, 'Invalid backlog fields.');
  const fields = input as Record<string, unknown>;
  function text(key: string, limit: number, required = false) {
    const value = fields[key];
    if (typeof value !== 'string' || !value.isWellFormed() || value.includes('\0') || Buffer.byteLength(value) > limit ||
        (required && (!value.trim() || /[\r\n]/.test(value)))) throw new ProjectError(400, 'Invalid ' + key + '.');
    return required ? value.trim() : value;
  }
  const category = text('category', 200, true), title = text('title', 400, true);
  const description = text('description', 65536), origin = text('origin', 4096);
  const { status, priority, milestone_id, checkpoint_id, revision } = fields;
  if (typeof status !== 'string' || !['open','deferred','done'].includes(status) ||
      typeof priority !== 'string' || !['normal','low','high'].includes(priority))
    throw new ProjectError(400, 'Invalid backlog priority or status.');
  if (id && (!Number.isSafeInteger(revision) || Number(revision) < 1)) throw new ProjectError(400, 'Entry revision required.');
  if ((milestone_id != null && typeof milestone_id !== 'string') || (checkpoint_id != null && typeof checkpoint_id !== 'string'))
    throw new ProjectError(400, 'Invalid assignment ID.');
  if (milestone_id != null) validateId(milestone_id, 'milestone');
  if (checkpoint_id != null) validateId(checkpoint_id, 'checkpoint');
  if (milestone_id && checkpoint_id) throw new ProjectError(400, 'Choose one assignment.');
  const requested = id ? itemNumber(id) : fields.id === undefined ? undefined : itemNumber(fields.id);
  return { id, requested, revision, category, title, description, origin, priority, status, milestone_id, checkpoint_id };
}

async function appendRevision(client: Client, project: string, fields: ReturnType<typeof backlogFields>) {
  const { id, requested, revision, category, title, description, origin, priority, status, milestone_id, checkpoint_id } = fields;
  const number = requested ?? (await client.query<{ next: number }>(
    'SELECT COALESCE(max(number),0)+1 AS next FROM public.backlog_revisions WHERE project_id=$1', [project])).rows[0].next;
  if (number > 999999999) throw new ProjectError(409, 'Choose an unused backlog ID.');
  const latest = (await client.query<{ revision: number }>(`SELECT revision FROM public.backlog_revisions
    WHERE project_id=$1 AND number=$2 ORDER BY revision DESC LIMIT 1`, [project, number])).rows[0];
  if (id && !latest) throw new ProjectError(404, 'Backlog entry not found.');
  if (id && latest.revision !== revision) throw new ProjectError(409, 'Entry changed. Reload the backlog before saving.');
  if (!id && latest) throw new ProjectError(409, 'Backlog ID already exists.');
  let assignment = '';
  if (milestone_id || checkpoint_id) {
    const match = await client.query<Target>(`SELECT * FROM (${targets}) t WHERE id=$2 AND kind=$3`,
      [project, milestone_id ?? checkpoint_id, milestone_id ? 'milestone' : 'checkpoint']);
    if (!match.rows.length) throw new ProjectError(400, 'Assignment must belong to this project.');
    assignment = match.rows[0].label;
  }
  const result = await client.query<BacklogEntry>(`INSERT INTO public.backlog_revisions
    (project_id,number,revision,category,title,description,origin,priority,status,milestone_id,checkpoint_id,assignment)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING ${detail}`,
    [project,number,(latest?.revision ?? 0)+1,category,title,description,origin,priority,status,milestone_id,checkpoint_id,assignment]);
  return result.rows[0];
}

const suggestionOrigin = 'VALIDATE suggestion · project ';

export function saveBacklog(project: string, input: unknown, id?: string) {
  validateId(project, 'project');
  const fields = backlogFields(input, id);
  if (!id && fields.origin.startsWith(suggestionOrigin))
    throw new ProjectError(400, 'Add a VALIDATE suggestion from its report.');
  return withLockedProject(project, async (client, state) => {
    requireWritableProject(state);
    return appendRevision(client, project, fields);
  });
}

export function addValidationSuggestion(project: string, run: string, job: string, index: string,
  authorization: string | (() => Promise<void>)) {
  validateId(project, 'project');
  validateId(run, 'milestone run');
  validateId(job, 'job');
  if (!/^(?:0|[1-9]\d*)$/.test(index) || !Number.isSafeInteger(Number(index)))
    throw new ProjectError(400, 'Invalid suggestion index.');
  return withLockedProject(project, async (client, state) => {
    requireWritableProject(state);
    if (typeof authorization === 'string') await requireBrowserSession(client, authorization);
    else await authorization();
    const report = await readValidationReport(client, state.id, run.toLowerCase(), job.toLowerCase());
    const suggestion = report?.suggestions[Number(index)];
    if (!report || !suggestion) throw new ProjectError(404, 'Validation suggestion not found.');
    const origin = suggestionOrigin + state.id + ' · milestone ' + report.milestone_id + ' · run ' + run.toLowerCase() +
      ' · job ' + report.job_id + ' · candidate ' + report.candidate + ' · index ' + index;

    // Revision one retains the source even if the operator edits or transfers the entry.
    // The project lock serializes retries with all other backlog writes.
    const { rows: [existing] } = await client.query<BacklogEntry>(`SELECT ${detail} FROM public.backlog_revisions
      WHERE project_id=$1 AND number=(SELECT number FROM public.backlog_revisions
        WHERE project_id=$1 AND revision=1 AND origin=$2) ORDER BY revision DESC LIMIT 1`, [state.id, origin]);
    if (existing) return existing;
    return appendRevision(client, state.id, backlogFields({
      category: 'VALIDATE', title: suggestion.title, description: suggestion.description,
      origin, priority: 'normal', status: 'open', milestone_id: report.milestone_id,
    }));
  });
}

export const transferFields = {
  milestone_id: z.guid(),
  number: z.int().describe(`Checkpoint number from 1 to ${maxRoadmapNumber}. Intermediate numbers are permitted.`),
  title: z.string(),
  entries: z.array(z.strictObject({ id: z.string(), revision: z.int().positive() })).min(1).max(50),
};
const transferInput = z.strictObject(transferFields);

export function transferBacklog(project: string, input: unknown) {
  validateId(project, 'project');
  const parsed = transferInput.safeParse(input);
  if (!parsed.success) throw new ProjectError(400, 'Choose a milestone and 1–50 backlog entries with their revisions.');
  const { entries, milestone_id } = parsed.data;
  const { number, title } = itemFields(parsed.data);
  const versions = new Map(entries.map(entry => [itemNumber(entry.id), entry.revision]));
  if (versions.size !== entries.length) throw new ProjectError(400, 'Each backlog ID may be selected only once.');
  const numbers = [...versions.keys()];
  const checkpointLabel = number + ' · ' + title;
  return writeRoadmap(project, async client => {
    const prior = await client.query<{ checkpoint_id: string; milestone_id: string; number: number; source_revision: number; assignment: string }>(
      `SELECT b.checkpoint_id, c.milestone_id, b.number, b.revision-1 AS source_revision, b.assignment
       FROM public.backlog_revisions b JOIN public.checkpoints c ON c.id=b.checkpoint_id
       WHERE b.project_id=$1 AND b.number=ANY($2) AND b.transferred`, [project, numbers]);
    if (prior.rows.length) {
      const first = prior.rows[0];
      // The immutable assignment keeps the original checkpoint label after either roadmap item is renamed or renumbered.
      const matches = prior.rows.every(row => row.checkpoint_id === first.checkpoint_id
        && versions.get(row.number) === row.source_revision && row.assignment.replace(/^M\d+\./, '') === checkpointLabel);
      if (prior.rows.length !== numbers.length || first.milestone_id !== milestone_id.toLowerCase() || !matches)
        throw new ProjectError(409, 'A selected entry has already been transferred. Check its revision history.');
      return { checkpoint_id: first.checkpoint_id };
    }

    await requireNoRelease(client, project);
    const latest = await client.query<BacklogEntry & { number: number }>(
      `SELECT DISTINCT ON (number) number, ${detail} FROM public.backlog_revisions
       WHERE project_id=$1 AND number=ANY($2) ORDER BY number,revision DESC`, [project, numbers]);
    if (latest.rows.length !== numbers.length) throw new ProjectError(404, 'Backlog entry not found.');
    if (latest.rows.some(row => row.revision !== versions.get(row.number)))
      throw new ProjectError(409, 'Entry changed. Reload the backlog before transferring.');
    const sources = latest.rows.map(row => row.id + ' (revision ' + row.revision + ') · ' + row.title);
    const definition = readDefinition({ goal: title, initial_situation: 'Project backlog\n' + sources.join('\n') });
    await requireEditableMilestone(client,project,milestone_id);
    const checkpoint = await insertConcept(client, project, milestone_id, number, title, definition);
    await client.query(`INSERT INTO public.backlog_revisions
      (project_id,number,revision,category,title,description,origin,priority,status,checkpoint_id,assignment,transferred)
      SELECT b.project_id,b.number,b.revision+1,b.category,b.title,b.description,b.origin,b.priority,b.status,
        $3,concat('M',m.number,'.',$4::text),true
      FROM (SELECT DISTINCT ON (number) * FROM public.backlog_revisions
        WHERE project_id=$1 AND number=ANY($2) ORDER BY number,revision DESC) b
      JOIN public.milestones m ON m.project_id=b.project_id AND m.id=$5`,
      [project, numbers, checkpoint.id, checkpointLabel, milestone_id]);
    return { checkpoint_id: checkpoint.id };
  });
}
