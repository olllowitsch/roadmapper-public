import { attachJobReviewEvidence, type JobReviewEvidence } from './review.js';
import { withDatabase } from './database.js';
import { readHostHealth, worstHealth, type HealthStatus } from './health.js';

type RevisionTarget = { project_version_id: string; milestone_id: string; checkpoint_id: string; revision_id: string };
export type DashboardTarget = { project_version_id: string; milestone_id: string; checkpoint_id: string | null;
  revision_id: string | null; milestone_run_id?: string | null; job?: string };
type ActiveCheckpoint = RevisionTarget & { label: string; ready: boolean };
type DashboardJob = DashboardTarget & JobReviewEvidence & { waiting_for_input?:boolean; id: string; title: string; status: string; job_type: string;
  cancel_requested_at: string | null; agent: string; started_at: string | null; finished_at: string | null };
type ProjectCard = { id: string; name: string; readonly: boolean; accepted: number; total: number;
  active: ActiveCheckpoint[]; health: HealthStatus; jobs: DashboardJob[] };

export function readDashboard() {
  return withDatabase(3000, async client => {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const projects = await client.query<{ id: string; name: string; readonly: boolean; archived: boolean }>(
      'SELECT id, name, readonly, archived FROM public.projects ORDER BY name, id');
    const cards = new Map<string, ProjectCard>();
    const archived: { id: string; name: string }[] = [];
    for (const { id, name, readonly, archived: inactive } of projects.rows) {
      if (inactive) archived.push({ id, name });
      else cards.set(id, { id, name, readonly, accepted: 0, total: 0, active: [], health: 'Unknown', jobs: [] });
    }

    // Latest overall definition per stable checkpoint for progress. An earlier product
    // version may still own the active development revision.
    // A Git inspection can be ready before VALIDATE. Only a current decision
    // with no outstanding work allows the operator to accept the milestone.
    const milestones = (await client.query("SELECT to_regclass('public.milestone_runs') IS NOT NULL AS available")).rows[0].available;
    const ready = milestones
      ? `EXISTS (SELECT 1 FROM public.milestone_runs run
          WHERE run.milestone_id=v.milestone_id AND run.version_id=v.project_version_id
            AND run.stage='decision' AND run.candidate IS NOT NULL AND NOT run.paused AND NOT run.stopped
            AND run.plan->'checkpoints' @> jsonb_build_array(jsonb_build_object('revision',v.revision_id))
            AND NOT EXISTS (SELECT FROM public.jobs j WHERE j.milestone_run_id=run.id AND j.status IN ('queued','running')))`
      : `EXISTS (SELECT 1 FROM public.git_operations g JOIN public.checkpoint_acceptances a
          ON a.git_operation_id=g.id WHERE g.revision_id=v.revision_id AND a.state='ready')`;
    const checkpoints = await client.query<ActiveCheckpoint & { project_id: string; latest: boolean; status: string }>(`
      WITH versions AS (
        SELECT m.project_id, pv.id AS project_version_id, m.id AS milestone_id, c.id AS checkpoint_id, r.id AS revision_id, cv.status,
          m.number AS milestone_number, c.number AS checkpoint_number, pv.sequence_number,
          concat('M', m.number, '.', c.number, ' · ', c.title, ' · R', r.revision_number) AS label,
          row_number() OVER (PARTITION BY c.id ORDER BY pv.sequence_number DESC) = 1 AS latest
        FROM public.projects p JOIN public.milestones m ON m.project_id=p.id
        JOIN public.checkpoints c ON c.milestone_id=m.id
        JOIN public.checkpoint_versions cv ON cv.checkpoint_id=c.id
        JOIN public.project_versions pv ON pv.id=cv.project_version_id AND pv.project_id=p.id
        JOIN LATERAL (SELECT id, revision_number FROM public.checkpoint_revisions WHERE checkpoint_version_id=cv.id
          ORDER BY revision_number DESC LIMIT 1) r ON true WHERE NOT p.archived
      )
      SELECT project_id, project_version_id, milestone_id, checkpoint_id, revision_id, status, label, latest,
        ${ready} AS ready
      FROM versions v WHERE latest OR status='in_progress' ORDER BY milestone_number, checkpoint_number, sequence_number`);
    for (const { project_id, latest, status, ...checkpoint } of checkpoints.rows) {
      const card = cards.get(project_id)!;
      if (latest) { card.total++; if (status === 'accepted') card.accepted++; }
      if (status === 'in_progress') card.active.push(checkpoint);
    }

    const hosts = new Map((await readHostHealth(client)).map(host => [host.id, host.status]));
    const assignments = await client.query<{ project_id: string; agents: string[] }>(
      'SELECT project_id, array_agg(DISTINCT agent_id) AS agents FROM public.workspaces GROUP BY project_id');
    for (const { project_id, agents } of assignments.rows) {
      const card = cards.get(project_id);
      if (card) card.health = worstHealth(agents.map(id => hosts.get(id) ?? 'Unknown'));
    }

    const jobs = await client.query<DashboardJob & { project_id: string }>(`
      SELECT p.id AS project_id, j.id, j.title, j.status, j.job_type, j.started_at, j.finished_at, j.cancel_requested_at, a.name AS agent,
        ${milestones ? 'coalesce(mr.version_id,cv.project_version_id) AS project_version_id, coalesce(mr.milestone_id,c.milestone_id) AS milestone_id, mr.id AS milestone_run_id'
          : 'cv.project_version_id, c.milestone_id'}, c.id AS checkpoint_id, r.id AS revision_id
      FROM public.projects p CROSS JOIN LATERAL (
        (SELECT id, title, status, job_type, created_at, started_at, finished_at, assigned_agent_id, checkpoint_revision_id,
          cancel_requested_at${milestones ? ', milestone_run_id' : ''}
          FROM public.jobs source WHERE project_id=p.id AND status IN ('queued','running'))
        UNION ALL
        (SELECT id, title, status, job_type, created_at, started_at, finished_at, assigned_agent_id, checkpoint_revision_id,
          cancel_requested_at${milestones ? ', milestone_run_id' : ''}
          FROM public.jobs source WHERE project_id=p.id AND status NOT IN ('queued','running')
          ORDER BY finished_at DESC NULLS LAST, created_at DESC, id LIMIT 5)
      ) j LEFT JOIN public.checkpoint_revisions r ON r.id=j.checkpoint_revision_id
      LEFT JOIN public.checkpoint_versions cv ON cv.id=r.checkpoint_version_id LEFT JOIN public.checkpoints c ON c.id=cv.checkpoint_id
      ${milestones ? 'LEFT JOIN public.milestone_runs mr ON mr.id=j.milestone_run_id AND mr.project_id=p.id' : ''}
      JOIN public.agents a ON a.id=j.assigned_agent_id WHERE NOT p.archived
      ORDER BY (j.status IN ('queued','running')) DESC, COALESCE(j.finished_at,j.created_at) DESC, j.id`);
    await attachJobReviewEvidence(client, jobs.rows);
    for (const { project_id, ...job } of jobs.rows) {
      cards.get(project_id)!.jobs.push(job);
    }
    await client.query('COMMIT');
    return { projects: [...cards.values()], archived };
  });
}
