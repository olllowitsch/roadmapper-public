import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Client } from 'pg';
import { z } from 'zod';
import { discardedRevisionSql, setAsideRevisionSql } from './checkpoint-git.js';
import { planHash, type CheckpointPlan } from './checkpoint-plans.js';
import { ProjectError } from './projects.js';
import { reviewSnapshot, validateReview } from './review.js';
import type { PackageReviewPlan } from './package-regressions.js';
import { checkpointVersionSql } from './roadmap-version.js';

export function planningExcerpt(value: string, limit: number) {
  return value.length <= limit ? value : value.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '') + '… [excerpt]';
}

export const planningText = z.string().min(1)
  .refine(text => !!text.trim() && text.isWellFormed() && !text.includes('\0'));
export const planningItemId = z.string().regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i)
  .transform(value => value.toLowerCase());
export const planningSelection = z.discriminatedUnion('scope', [
  z.strictObject({ scope: z.literal('project'), version_id: planningItemId.optional() }),
  z.strictObject({ scope: z.literal('milestone'), milestone_id: planningItemId, version_id: planningItemId.optional() }),
  z.strictObject({ scope: z.literal('checkpoint'), checkpoint_id: planningItemId, version_id: planningItemId.optional() }),
]);
export type PlanningSelection = z.output<typeof planningSelection>;

type CheckpointReference = {
  id: string; milestone_id: string; number: number; milestone_number: number; title: string;
  revision_id: string; revision_number: number; checkpoint_version_id: string; project_version_id: string;
  sequence_number: number; version: string; status: string; released_at: string | null;
  references: string[];
};
type CheckpointDetail = {
  revision_id: string; goal: string; initial_situation: string; scope: string; out_of_scope: string;
  expected_result: string; acceptance_criteria: string; practical_test: string; review_instructions: string | null;
  advisory_visual_review: string | null; revision_reason: string | null; updated_at: string;
  plan: CheckpointPlan | null; plan_release: { plan_hash: string; target_fingerprint: string } | null;
  auto_release: boolean; checkpoint_review: string; discarded: boolean; set_aside: boolean;
  git: { id: string; status: string; base_commit: string | null } | null;
};
type Note = {
  id: string; checkpoint_id: string; revision_id: string; source: string;
  text: string; truncated: boolean; digest: string; imported_history: boolean;
  regressions?: ReviewRegression[];
};
type ReviewRegression = {
  criterion_id: string; action: string; expected_result: string; evidence: string; preconditions?: string;
};
type ReviewSource = {
  report: string | null;
  definition: { id?: string; acceptance_criteria?: string; advisory_visual_review?: string;
    review_snapshot?: unknown; package_review?: PackageReviewPlan | null } | null;
};

function documentedReplay(criterion_id: string, text: string): ReviewRegression | undefined {
  if (text.length > 12_500) return;
  const match = /(?:^|\s)(?:reproduction|steps to reproduce|repro|action|reproduktion|aktion):\s*(.+?)\s(?:expected(?: result)?|soll(?:-ergebnis)?):\s*(.+?)\s(?:observed(?: result)?|actual(?: result)?|ist(?:-ergebnis)?):\s*(.+)$/isu.exec(text);
  if (!match) return;
  const fields = match.slice(1).map(value => value.trim());
  if (fields.some(value => !value) || fields[1] === fields[2]) return;
  const [action, expected_result, evidence] = fields;
  return { criterion_id, action, expected_result, evidence };
}

function reviewRegressions(note: Note, { report, definition }: ReviewSource): ReviewRegression[] {
  if (!report || definition?.id !== note.revision_id || typeof definition.acceptance_criteria !== 'string') return [];
  const expected = reviewSnapshot(note.revision_id, definition.acceptance_criteria, definition.advisory_visual_review);
  if (!isDeepStrictEqual(expected, definition.review_snapshot)) return [];
  const { data } = validateReview(report, note.id, expected, definition.package_review);
  if (!data) return [];
  const failed = data.criteria.filter(item => item.verdict === 'FAIL');
  const regressions: ReviewRegression[] = [];
  for (const { regression } of data.findings) {
    if (regression) {
      const { criterion_id, action, expected_result, evidence } = regression;
      regressions.push({ criterion_id, action, expected_result, evidence });
    }
  }
  for (const { criterion_id, preconditions, action, expected_result, evidence, status } of data.additional_tests ?? []) {
    if (status === 'fail') regressions.push({ criterion_id, preconditions, action, expected_result, evidence });
  }
  // Regular reports without a package can still document a complete replay in criterion evidence or findings.
  for (const item of failed) {
    const replay = documentedReplay(item.id, item.evidence);
    if (replay) regressions.push(replay);
  }
  for (const finding of data.findings) {
    if (finding.regression || !finding.repairable) continue;
    const named = new Set(finding.cause.match(/\bAC-[a-f0-9]{12}(?:-[0-9]+)?\b/gu));
    const criterion = named.size === 1 ? failed.find(item => named.has(item.id))
      : named.size === 0 && data.criteria.length === 1 ? failed[0] : undefined;
    const replay = criterion && documentedReplay(criterion.id, finding.cause);
    if (replay) regressions.push(replay);
  }
  return regressions;
}
type Finding = {
  id: string; checkpoint_id: string; revision_id: string; review_job_id: string; criterion_id: string;
  candidate: string; critical_confirmed: boolean;
  finding: { severity: string; cause: string; regression?: { action: string; expected_result: string; evidence: string } };
};
export const roadmapLabel = (row: CheckpointReference) => `M${row.milestone_number}.${row.number}`;

export async function readPlanningSnapshot(client: Client, project: string, selection: PlanningSelection) {
  const { rows: [info] } = await client.query<{ id: string; name: string; description: string; readonly: boolean;
    archived: boolean; ai_profiles: unknown; review_policy: string }>(
    "SELECT id,name,description,readonly,archived,ai_profiles - 'provider_policy' AS ai_profiles,review_policy FROM public.projects WHERE id=$1", [project]);
  if (!info) throw new ProjectError(404, 'Project not found.');
  const { rows: versions } = await client.query<{ id: string; version: string; description: string; sequence_number: number; released_at: string | null }>(
    'SELECT id,version,description,sequence_number,released_at::text FROM public.project_versions WHERE project_id=$1 ORDER BY sequence_number LIMIT 401',
    [project]);
  if (versions.length > 400) throw new ProjectError(400, 'Planning supports up to 400 product versions.');
  const cutoff = selection.version_id && versions.find(version => version.id === selection.version_id);
  if (selection.version_id && !cutoff) throw new ProjectError(404, 'Product version not found.');
  const { rows: milestones } = await client.query<{ id: string; number: number; title: string; description: string; review_policy: string | null }>(
    'SELECT id,number,title,description,review_policy FROM public.milestones WHERE project_id=$1 ORDER BY number LIMIT 1001', [project]);
  if (milestones.length > 1000) throw new ProjectError(400, 'Planning supports up to 1,000 milestones.');
  if (selection.scope === 'milestone' && !milestones.some(item => item.id === selection.milestone_id))
    throw new ProjectError(404, 'Milestone not found.');

  // The chosen product version uses the same as-of view as the roadmap. Resolve human roadmap references before loading full definitions.
  const { rows: index } = await client.query<CheckpointReference>(
    `SELECT c.id,c.milestone_id,c.number,m.number AS milestone_number,c.title,
        current.revision_id,current.revision_number,current.checkpoint_version_id,current.project_version_id,
        current.sequence_number,current.version,current.status,current.released_at,
        ARRAY(SELECT DISTINCT upper(match[1]) FROM regexp_matches(
          concat_ws(E'\\n', current.goal, current.initial_situation, current.scope, current.development_plan->'work_packages'),
          '\\m(M[0-9]+[.][0-9]+)\\M','gi') AS matches(match) ORDER BY 1) AS references
     FROM public.milestones m JOIN public.checkpoints c ON c.milestone_id=m.id
     JOIN LATERAL (
       SELECT r.id AS revision_id,r.revision_number,cv.id AS checkpoint_version_id,pv.id AS project_version_id,
         pv.sequence_number,pv.version,cv.status,pv.released_at::text,r.goal,r.initial_situation,r.scope,r.development_plan
       FROM public.checkpoint_versions cv JOIN public.project_versions pv ON pv.id=cv.project_version_id AND pv.project_id=m.project_id
       JOIN public.checkpoint_revisions r ON r.checkpoint_version_id=cv.id
       WHERE cv.checkpoint_id=c.id AND ${checkpointVersionSql('$2')}
       ORDER BY pv.sequence_number DESC,r.revision_number DESC LIMIT 1
     ) current ON true
     WHERE m.project_id=$1 ORDER BY m.number,c.number LIMIT 2001`, [project, cutoff ? cutoff.sequence_number : null]);
  if (index.length > 2000) throw new ProjectError(400, 'Planning supports up to 2,000 checkpoints in the selected version view.');
  const primary = index.filter(row => selection.scope === 'project' ||
    (selection.scope === 'milestone' ? row.milestone_id === selection.milestone_id : row.id === selection.checkpoint_id));
  if (selection.scope === 'checkpoint' && !primary.length) throw new ProjectError(404, 'Checkpoint not found in this version view.');

  const labels = new Map(index.map(row => [roadmapLabel(row), row]));
  const successors = new Map<string, CheckpointReference[]>();
  for (const row of index) {
    if (row.status !== 'concept' || row.released_at) continue;
    for (const name of row.references) {
      const current = successors.get(name) ?? [];
      current.push(row);
      successors.set(name, current);
    }
  }
  const inScope = new Set(primary.map(row => row.id));
  const affected = new Set(inScope);
  const related = [...primary];
  // Find open successors transitively from the selection, then resolve prerequisites of that group.
  for (const row of related) {
    for (const next of successors.get(roadmapLabel(row)) ?? []) {
      if (affected.has(next.id)) continue;
      affected.add(next.id);
      related.push(next);
    }
  }
  const included = new Set(affected);
  for (const row of related) {
    for (const name of row.references) {
      const next = labels.get(name);
      if (!next || included.has(next.id)) continue;
      included.add(next.id);
      related.push(next);
    }
  }
  if (related.length > 200) throw new ProjectError(400, 'Planning input includes more than 200 checkpoints. Choose a narrower scope.');
  const { rows: details } = await client.query<CheckpointDetail>(
    `SELECT r.id AS revision_id,r.goal,r.initial_situation,r.scope,r.out_of_scope,r.expected_result,r.acceptance_criteria,
      r.practical_test,r.review_instructions,r.advisory_visual_review,r.revision_reason,r.updated_at::text,
      r.development_plan AS plan,r.plan_release,cv.auto_release,c.checkpoint_review,
      ${discardedRevisionSql('r.id')} AS discarded,${setAsideRevisionSql('r.id')} AS set_aside,
      (SELECT jsonb_build_object('id',g.id,'status',g.status,'base_commit',g.base_commit)
       FROM public.git_operations g WHERE g.revision_id=r.id ORDER BY g.requested_at DESC,g.id LIMIT 1) AS git
     FROM public.checkpoint_revisions r JOIN public.checkpoint_versions cv ON cv.id=r.checkpoint_version_id
     JOIN public.checkpoints c ON c.id=cv.checkpoint_id WHERE r.id=ANY($1::uuid[])`,
    [related.map(row => row.revision_id)]);
  const definitions = new Map(details.map(row => [row.revision_id, row]));
  const checkpoints = index.filter(row => included.has(row.id)).map(row => {
    const { plan_release, ...definition } = definitions.get(row.revision_id)!;
    return {
      ...row, label: roadmapLabel(row),
      relation: inScope.has(row.id) ? 'selected' : affected.has(row.id) ? 'successor' : 'prerequisite',
      definition: { ...definition, plan_release: plan_release && {
        plan_hash: plan_release.plan_hash, target_fingerprint: plan_release.target_fingerprint,
      } },
      plan_hash: definition.plan ? planHash(definition.plan, row.revision_id) : null,
      criteria: reviewSnapshot(row.revision_id, definition.acceptance_criteria, definition.advisory_visual_review).criteria,
    };
  });

  const relatedMilestones = new Set(checkpoints.map(row => row.milestone_id));
  const documents = (await client.query<{ id: string; name: string; updated_at: string; content: string; truncated: boolean; digest: string }>(
    `SELECT id,name,updated_at::text,left(content,6000) AS content,char_length(content)>6000 AS truncated,
      encode(sha256(convert_to(content,'UTF8')),'hex') AS digest
     FROM public.project_contexts WHERE project_id=$1 ORDER BY name,id LIMIT 21`, [project])).rows;
  const findings = (await client.query<Finding>(
    `SELECT f.id,f.checkpoint_id,f.revision_id,f.review_job_id,f.criterion_id,f.candidate,f.critical_confirmed,f.finding
     FROM public.milestone_review_findings f
     JOIN public.checkpoint_revisions r ON r.id=f.revision_id
     JOIN public.checkpoint_versions cv ON cv.id=r.checkpoint_version_id
     JOIN public.checkpoints c ON c.id=cv.checkpoint_id
     JOIN public.project_versions pv ON pv.id=cv.project_version_id AND pv.project_id=$1
     WHERE f.project_id=$1 AND ${checkpointVersionSql('$4')} AND ($2 OR f.milestone_id=ANY($3::uuid[]))
     ORDER BY f.created_at DESC,f.id DESC LIMIT 31`, [project, selection.scope === 'project', [...relatedMilestones],
       cutoff ? cutoff.sequence_number : null])).rows;
  const notes = (await client.query<Note & ReviewSource>(
    `SELECT j.id,cv.checkpoint_id,j.checkpoint_revision_id AS revision_id,j.job_type AS source,
       left(j.result,4000) AS text,char_length(j.result)>4000 AS truncated,j.imported_history,
       encode(sha256(convert_to(j.result,'UTF8')),'hex') AS digest,
       CASE WHEN j.job_type='REVIEW' AND NOT j.imported_history
         AND NOT coalesce(j.definition_snapshot ? 'milestone_review_order',false)
         AND octet_length(j.result)<=262144 THEN j.result END AS report,
       CASE WHEN j.job_type='REVIEW' AND NOT j.imported_history THEN
         jsonb_build_object('id',j.definition_snapshot->'id',
           'acceptance_criteria',j.definition_snapshot->'acceptance_criteria',
           'advisory_visual_review',j.definition_snapshot->'advisory_visual_review',
           'review_snapshot',j.definition_snapshot->'review_snapshot',
           'package_review',j.definition_snapshot->'package_review') END AS definition
     FROM public.jobs j JOIN public.checkpoint_revisions r ON r.id=j.checkpoint_revision_id
     JOIN public.checkpoint_versions cv ON cv.id=r.checkpoint_version_id
     JOIN public.checkpoints c ON c.id=cv.checkpoint_id
     JOIN public.project_versions pv ON pv.id=cv.project_version_id AND pv.project_id=$1
     WHERE j.project_id=$1 AND j.job_type IN ('CODE','REVIEW') AND j.status='completed' AND j.result IS NOT NULL
       AND ${checkpointVersionSql('$4')} AND ($2 OR cv.checkpoint_id=ANY($3::uuid[]))
     ORDER BY j.finished_at DESC NULLS LAST,j.id DESC LIMIT 31`, [project, selection.scope === 'project', [...included],
       cutoff ? cutoff.sequence_number : null])).rows;

  return {
    selection, project: info,
    versions: versions.filter(row => !cutoff || row.sequence_number <= cutoff.sequence_number),
    milestones: milestones.filter(row => selection.scope === 'project' || relatedMilestones.has(row.id) ||
      selection.scope === 'milestone' && row.id === selection.milestone_id),
    checkpoints, documents: documents.slice(0, 20), findings: findings.slice(0, 30),
    notes: notes.slice(0, 30).map(({ report, definition, ...note }): Note => {
      const regressions = reviewRegressions(note, { report, definition });
      return regressions.length ? { ...note, regressions } : note;
    }),
    limits: { more_documents: documents.length > 20, more_findings: findings.length > 30, more_notes: notes.length > 30 },
  };
}

type Snapshot = Awaited<ReturnType<typeof readPlanningSnapshot>>;
export type PlanningSnapshot = Snapshot & { comparison?: ReturnType<typeof comparePlanningSnapshots> };

export function comparePlanningSnapshots(previous: { id: string; basis: Snapshot }, current: Snapshot) {
  const prior = new Map(previous.basis.checkpoints.map(row => [row.id, row]));
  type Change = { id: string; changed: string[]; before: {
    revision_id: string; plan_hash: string | null; definition: Record<string, string | null>;
  } | null };
  const changes = current.checkpoints.flatMap<Change>(row => {
    const before = prior.get(row.id);
    prior.delete(row.id);
    if (!before) return [{ id: row.id, changed: ['added to scope'], before: null }];
    const fields = ['goal', 'initial_situation', 'scope', 'out_of_scope', 'expected_result', 'acceptance_criteria',
      'practical_test', 'review_instructions', 'advisory_visual_review'] as const;
    const edits = fields.filter(key => before.definition[key] !== row.definition[key]);
    const changed: string[] = [...edits];
    if (before.title !== row.title || before.label !== row.label) changed.push('roadmap title or position');
    if (before.revision_id !== row.revision_id) changed.push('revision');
    if (before.project_version_id !== row.project_version_id) changed.push('product version');
    if (before.status !== row.status || before.released_at !== row.released_at ||
        before.definition.plan_release?.plan_hash !== row.definition.plan_release?.plan_hash) changed.push('status or approval');
    if (before.plan_hash !== row.plan_hash) changed.push('plan');
    return changed.length ? [{ id: row.id, changed, before: {
      revision_id: before.revision_id, plan_hash: before.plan_hash,
      definition: Object.fromEntries(edits.map(key => [key, before.definition[key] == null ? null : planningExcerpt(before.definition[key], 1000)])),
    } }] : [];
  });
  return { review_id: previous.id, changes, removed: [...prior.keys()] };
}

export function snapshotHash(snapshot: Snapshot) {
  return createHash('sha256').update(JSON.stringify(snapshot, (_, value: unknown) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b, 'en'))) : value)).digest('hex');
}
