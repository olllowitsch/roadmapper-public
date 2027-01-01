import { contextSnapshotBytes, documentIssue } from './prompt-limits.js';
import { aiExecutor, hasExecutorContract, jobProfile, provider, requireCapability } from './executors.js';
import { performance } from 'node:perf_hooks';
import type { Client } from 'pg';
import { z } from 'zod';
import { assignedModelIssue, resolveProfile } from './ai-profiles.js';
import { codexEffort, codexModel } from './codex-identity.js';
import { withDatabase } from './database.js';
import { requireOperatorActor, type OperatorActor } from './operator-actor.js';
import { inspectPlanning, modelProposals, planningPrompt, prioritized, testRecommendation, type PlanningProposal, type PlanningTest } from './planning-proposals.js';
import { comparePlanningSnapshots, planningSelection, planningText, readPlanningSnapshot, snapshotHash, type PlanningSelection, type PlanningSnapshot } from './planning-snapshot.js';
import { ProjectError, requireWritableProject, validateId, type Project } from './projects.js';
import { storeCheckpointPlan } from './roadmap.js';
import { jobTokens } from './usage.js';

type Decision = { proposal_id: string; decision: 'adopted' | 'applied' | 'rejected'; decided_at: string;
  details: { recommendation: string } | { checkpoint_id: string; revision_id: string; plan_hash: string | null;
    test: PlanningTest & { id: string } } | null };
type Run = {
  id: string | null; created_at: string; selection: PlanningSelection; basis: PlanningSnapshot; basis_hash: string;
  proposals: PlanningProposal[]; rules_ms: number;
  model_job_id?: string; model_status?: string; result?: string; ai_profile?: ReturnType<typeof resolveProfile>;
  model_ms?: number; token_usage?: Parameters<typeof jobTokens>[0];
};

export const reviewRequest = z.strictObject({
  selection: planningSelection,
  previous_review_id: z.uuid().optional(),
  profile: z.strictObject({ executor: aiExecutor.optional(), provider: provider.optional(), model: codexModel.optional(), reasoning_effort: codexEffort.optional() }).optional(),
});
export const decisionRequest = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('reject') }),
  z.strictObject({ action: z.literal('adopt'), recommendation: planningText.optional() }),
  z.strictObject({ action: z.literal('apply'), test: testRecommendation.optional() }),
]);

async function plannerTransaction<T>(project: string, write: { actor: OperatorActor } | undefined,
  run: (client: Client, state: Project) => Promise<T>) {
  validateId(project, 'project');
  return withDatabase(3500, async client => {
    await client.query(write ? 'BEGIN' : 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    try {
      if (!(await client.query('SELECT 1 FROM public.schema_migrations WHERE version=56')).rowCount)
        throw new ProjectError(409, 'Roadmap planning review requires migration 056.');
      // Use the ordinary roadmap lock without the development reconciliation hook.
      const { rows: [state] } = await client.query<Project>(
        'SELECT id,readonly,archived FROM public.projects WHERE id=$1' + (write ? ' FOR UPDATE' : ''), [project]);
      if (!state) throw new ProjectError(404, 'Project not found.');
      if (write) await requireOperatorActor(client, write.actor);
      const result = await run(client, state);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    }
  });
}

async function startPlanningModel(client: Client, project: string, basis: PlanningSnapshot,
  profile: NonNullable<z.output<typeof reviewRequest>['profile']>) {
  const ai = resolveProfile(undefined, 'HELPER', profile);
  const anchor = basis.checkpoints.find(row => row.relation === 'selected' && !row.definition.discarded);
  if (!anchor) throw new ProjectError(409, 'The optional model review requires a checkpoint in the selected scope.');

  const { rows: [workspace] } = await client.query<{ id: string; agent_id: string; working_directory: string }>(
    `SELECT w.id,w.agent_id,w.working_directory
     FROM public.workspaces w JOIN public.agents a ON a.id=w.agent_id AND a.enabled
     WHERE w.project_id=$1 AND w.primary_workspace`, [project]);
  if (!workspace) throw new ProjectError(409, 'The optional model review requires a primary workspace with an enabled agent.');
  const modern = await hasExecutorContract(client);
  const storedProfile = jobProfile(ai, modern);
  if (modern) {
    await requireCapability(client, workspace.agent_id, ai, { job_type: 'HELPER', planner: true });
  }
  const issue = await assignedModelIssue(client, workspace.agent_id, ai, profile.model !== undefined);
  if (issue) throw new ProjectError(409, issue);
  const context = [{ id: project, name: 'Roadmap planning snapshot', updated_at: new Date().toISOString(),
    content: JSON.stringify(basis), roadmap_planning: 1 }];
  const encoded = JSON.stringify(context);
  const size = documentIssue('planning.context_snapshot', encoded, contextSnapshotBytes);
  if (size) throw new ProjectError(400, size + ' Choose a narrower scope.');
  const { rows: [job] } = await client.query<{ id: string }>(
    `INSERT INTO public.jobs (project_id,workspace_id,assigned_agent_id,working_directory,job_type,executor,checkpoint_revision_id,
       title,prompt,context_snapshot,model,reasoning_effort,ai_profile${modern ? ',executor_contract_version' : ''})
     VALUES ($1,$2,$3,$4,'HELPER',$11,$10,'PLANNER · Roadmap review',$5,$6,$7,$8,$9${modern ? ',1' : ''}) RETURNING id`,
    [project, workspace.id, workspace.agent_id, workspace.working_directory, planningPrompt, encoded,
      ai.model, ai.reasoning_effort, storedProfile, anchor.revision_id, ai.executor]);
  return { id: job.id, ai };
}

export function startRoadmapPlanning(project: string, input: unknown, actor: OperatorActor) {
  const request = reviewRequest.safeParse(input);
  if (!request.success) throw new ProjectError(400, 'Choose a valid planning scope, version and optional model profile.');
  const { selection, profile, previous_review_id } = request.data;
  return plannerTransaction(project, { actor }, async (client, state) => {
    const writable = !state.readonly && !state.archived;
    if (profile) requireWritableProject(state);
    const started = performance.now();
    const current = await readPlanningSnapshot(client, project, selection);
    const basis_hash = snapshotHash(current);
    const basis: PlanningSnapshot = { ...current };
    if (previous_review_id) {
      const previous = await readRun(client, project, previous_review_id);
      const oldSelection = planningSelection.parse(previous.selection);
      if (JSON.stringify(oldSelection) !== JSON.stringify(selection))
        throw new ProjectError(400, 'Re-evaluation requires the same scope and product version view.');
      basis.comparison = comparePlanningSnapshots({ id: previous.id!, basis: previous.basis }, current);
    }
    const size = documentIssue('planning.basis', JSON.stringify(basis), contextSnapshotBytes);
    if (size) throw new ProjectError(400, size + ' Choose a narrower scope.');
    const proposals = inspectPlanning(basis);
    const rules_ms = Math.round(performance.now() - started);
    const created_at = new Date().toISOString();
    if (!writable)
      return present({ id: null, created_at, selection, basis, basis_hash, proposals, rules_ms }, false, false, []);
    if (profile && (await client.query(
      `SELECT 1 FROM public.roadmap_planning_reviews r JOIN public.jobs j ON j.id=r.model_job_id
       WHERE r.project_id=$1 AND j.status IN ('queued','running') LIMIT 1`, [project])).rowCount)
      throw new ProjectError(409, 'A model review is already active. Its status is available in Planning review and Jobs.');
    const model = profile && await startPlanningModel(client, project, basis, profile);
    const { rows: [row] } = await client.query<{ id: string }>(
      `INSERT INTO public.roadmap_planning_reviews (project_id,selection,basis,basis_hash,proposals,rules_ms,model_job_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [project, selection, basis, basis_hash, JSON.stringify(proposals), rules_ms, model?.id ?? null]);
    return present({ ...row, created_at, selection, basis, basis_hash, proposals, rules_ms,
      ...(model && { model_job_id: model.id, ai_profile: model.ai, model_status: 'queued' }) }, false, writable, []);
  });
}

async function readRun(client: Client, project: string, review: string) {
  const { rows: [row] } = await client.query<Run>(
    `SELECT r.id,r.created_at::text,r.selection,r.basis,r.basis_hash,r.proposals,r.rules_ms,
            r.model_job_id,j.status AS model_status,j.ai_profile,j.token_usage,j.result,
            round(extract(epoch FROM (j.finished_at-j.started_at))*1000)::float8 AS model_ms
     FROM public.roadmap_planning_reviews r LEFT JOIN public.jobs j
       ON j.id=r.model_job_id AND j.project_id=r.project_id AND NOT j.imported_history
     WHERE r.project_id=$1 AND r.id=$2`, [project, review]);
  if (!row) throw new ProjectError(404, 'Planning review not found.');
  return row;
}

async function stale(client: Client, project: string, run: Run) {
  try {
    return snapshotHash(await readPlanningSnapshot(client, project, run.selection)) !== run.basis_hash;
  } catch (error) {
    if (error instanceof ProjectError && [400, 404].includes(error.status)) return true;
    throw error;
  }
}

function proposalsFor(run: Run) {
  const model = run.model_status === 'completed' && run.result ? modelProposals(run.result, run.basis) : undefined;
  return { proposals: prioritized([...run.proposals, ...model?.proposals ?? []]), model_error: model?.error };
}

function present(run: Run, stale: boolean, writable: boolean, decisions: Decision[]) {
  const { proposals, model_error } = proposalsFor(run);
  const { documents, findings, notes, checkpoints, milestones, versions, limits } = run.basis;
  return {
    id: run.id, created_at: run.created_at, selection: run.selection, basis_hash: run.basis_hash, stale, writable, decisions,
    basis: {
      checkpoints: checkpoints.map(({ definition, ...row }) => ({
        ...row, plan_release_hash: definition.plan_release?.plan_hash ?? null,
        base_commit: definition.git?.base_commit ?? null,
        editable_plan: row.status === 'concept' && !row.released_at &&
          !definition.discarded && !definition.plan_release && !definition.git,
      })),
      milestones: milestones.map(({ id, number, title }) => ({ id, number, title })),
      versions: versions.map(({ id, version, released_at }) => ({ id, version, released_at })),
      documents: documents.map(({ id, name, updated_at, truncated }) => ({ id, name, updated_at, truncated })),
      findings: findings.map(({ finding, ...source }) => ({ ...source, cause: finding.cause })),
      notes: notes.map(({ id, source, revision_id, truncated, imported_history }) => ({ id, source, revision_id, truncated, imported_history })),
      limits, comparison: run.basis.comparison,
    },
    proposals, rules_ms: run.rules_ms,
    model: run.model_job_id ? { id: run.model_job_id, status: run.model_status, profile: run.ai_profile,
      runtime_ms: run.model_ms ?? null, tokens: run.token_usage ? jobTokens(run.token_usage) : null, error: model_error } : null,
  };
}

export type PlanningReview = ReturnType<typeof present>;

export function listRoadmapPlanning(project: string) {
  return plannerTransaction(project, undefined, async client => (await client.query<Pick<Run, 'id' | 'created_at' | 'selection' | 'model_status'>>(
    `SELECT r.id,r.created_at::text,r.selection,j.status AS model_status FROM public.roadmap_planning_reviews r
     LEFT JOIN public.jobs j ON j.id=r.model_job_id AND j.project_id=r.project_id
     WHERE r.project_id=$1 ORDER BY r.created_at DESC,r.id DESC LIMIT 30`, [project])).rows);
}

export function openRoadmapPlanning(project: string, review: string) {
  if (!z.uuid().safeParse(review).success) throw new ProjectError(400, 'Invalid planning review ID.');
  return plannerTransaction(project, undefined, async (client, state) => {
    const run = await readRun(client, project, review);
    const { rows } = await client.query<Decision>(
      `SELECT proposal_id,decision,details,decided_at::text FROM public.roadmap_planning_decisions
       WHERE review_id=$1 ORDER BY decided_at,proposal_id`, [review]);
    return present(run, await stale(client, project, run), !state.readonly && !state.archived, rows);
  });
}

export function decideRoadmapPlanning(project: string, review: string, proposalId: string, input: unknown, actor: OperatorActor) {
  if (!z.uuid().safeParse(review).success) throw new ProjectError(400, 'Invalid planning review ID.');
  const decision = decisionRequest.safeParse(input);
  if (!decision.success) throw new ProjectError(400, 'Choose a valid planning decision.');
  return plannerTransaction(project, { actor }, async (client, state) => {
    requireWritableProject(state);
    const run = await readRun(client, project, review);
    const { proposals } = proposalsFor(run);
    const proposal = proposals.find(item => item.id === proposalId);
    if (!proposal) throw new ProjectError(404, 'Planning proposal not found.');
    if ((await client.query('SELECT 1 FROM public.roadmap_planning_decisions WHERE review_id=$1 AND proposal_id=$2',
      [run.id, proposal.id])).rowCount) throw new ProjectError(409, 'A decision is already recorded for this proposal.');
    const { action } = decision.data;
    const rejected = action === 'reject';
    if (!rejected && await stale(client, project, run))
      throw new ProjectError(409, 'The planning basis changed. Re-run the selected scope before adopting or applying a proposal.');
    let details: Decision['details'] = action === 'adopt'
      ? { recommendation: decision.data.recommendation ?? proposal.recommendation } : null;
    if (action === 'apply') {
      const row = run.basis.checkpoints.find(item => item.id === proposal.target);
      if (!row || row.relation === 'prerequisite' || !proposal.test)
        throw new ProjectError(400, 'Only a concrete test recommendation can be added to a draft plan here.');
      const test = decision.data.test ?? proposal.test;
      if (test.criterion_id !== proposal.test.criterion_id)
        throw new ProjectError(400, 'Adapt the test without changing its acceptance-criterion binding.');
      if (row.status !== 'concept' || row.released_at || row.definition.plan_release || row.definition.discarded)
        throw new ProjectError(409, 'Only an unreleased Concept plan can receive a new test.');
      const plan = row.definition.plan ?? { work_packages: [], core_tests: [] };
      if (plan.core_tests.some(item => item.criterion_id === test.criterion_id && item.action === test.action &&
          item.expected_result === test.expected_result))
        throw new ProjectError(409, 'This test is already in the draft plan.');
      const id = `T-${run.id}-${proposal.id}`;
      const saved = await storeCheckpointPlan(client, project, row.milestone_id, row.id, row.revision_id, {
        expected_plan_hash: row.plan_hash,
        plan: { ...plan, core_tests: [...plan.core_tests, { ...test, id }] },
      });
      details = { checkpoint_id: row.id, revision_id: row.revision_id, plan_hash: saved.hash, test: { ...test, id } };
    }
    const { rows: [record] } = await client.query<Decision>(
      `INSERT INTO public.roadmap_planning_decisions (review_id,proposal_id,decision,details)
       VALUES ($1,$2,$3,$4) RETURNING proposal_id,decision,details,decided_at::text`,
      [run.id, proposal.id, action === 'apply' ? 'applied' : rejected ? 'rejected' : 'adopted', details]);
    return record;
  });
}
