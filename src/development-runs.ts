import { createHash, randomUUID } from 'node:crypto';
import type { Client } from 'pg';
import { z } from 'zod';
import { milestoneUsage } from './usage.js';
import { withDatabase } from './database.js';
import { isPermitActor, requireOperatorActor, type OperatorActor } from './operator-actor.js';
import { ProjectError, requireWritableProject, validateId, withLockedProject } from './projects.js';
import { developmentWorkspace, queueGitOperation } from './checkpoint-git.js';
import { authorizeAcceptance, prepareAcceptance, requireIdleDevelopment, requireNoAcceptance } from './acceptance.js';
import { requireNoRelease, requireOldestUnpublished } from './product-releases.js';
import { acceptanceDocumentation, correctionOrder, observations, queueMilestoneJob, requireDeliverablePlan } from './milestone-agent.js';
import { currentAttempt, results, summarizeJobs, validationReport, validationSummary } from './milestone-validation.js';
export { results } from './milestone-validation.js';

type Checkpoint = { id:string; number:number; title:string; revision:string; goal:string; acceptance_criteria:string;
  practical_test:string; criteria:{id:string;text:string}[] };
export type Plan = { id:string; number:number; title:string; description:string; access:string; checkpoints:Checkpoint[];
  validation_unit?:'checkpoint'; validation_report_version?:1 };
export type Run = { id:string; project_id:string; version_id:string; milestone_id:string; operation_id:string; plan:Plan;
  stage:'preparing'|'code_ready'|'coding'|'inspecting'|'validate_ready'|'validating'|'decision'|'integrating'|'accepted';
  generation:number; paused:boolean; stopped:boolean; detail:string|null; auto:boolean; candidate:string|null };
const conflict = (message:string):never => { throw new ProjectError(409,message); };

async function draft(client:Client, project:string, milestone:string, version:string) {
  const {rows:[owner]} = await client.query(`SELECT m.number,m.title,m.description,p.auto_workflow AS auto,
      v.released_at,p.readonly OR p.archived AS protected,
      EXISTS(SELECT FROM public.project_versions earlier WHERE earlier.project_id=p.id
        AND earlier.released_at IS NULL AND earlier.sequence_number<v.sequence_number) AS earlier
    FROM public.milestones m JOIN public.projects p ON p.id=m.project_id
    JOIN public.project_versions v ON v.project_id=p.id WHERE p.id=$1 AND m.id=$2 AND v.id=$3`,
    [project,milestone,version]);
  if (!owner) throw new ProjectError(404,'Milestone or product version not found in this project.');
  const {rows} = await client.query<Checkpoint>(`SELECT c.id,c.number,c.title,r.id AS revision,r.goal,r.scope,r.initial_situation,
      r.out_of_scope,r.expected_result,r.acceptance_criteria,r.practical_test,r.review_instructions,r.advisory_visual_review,
      (SELECT coalesce(jsonb_agg(item - 'work_package_id'),'[]'::jsonb)
        FROM jsonb_array_elements(r.development_plan->'core_tests') item) AS planned_tests
    FROM public.checkpoints c JOIN public.checkpoint_versions cv ON cv.checkpoint_id=c.id AND cv.project_version_id=$2
    JOIN LATERAL (SELECT * FROM public.checkpoint_revisions WHERE checkpoint_version_id=cv.id
      ORDER BY revision_number DESC LIMIT 1) r ON true
    WHERE c.milestone_id=$1 AND cv.status='concept' ORDER BY c.number`,[milestone,version]);
  // The wire field remains "criteria". One revision now owns one result, even
  // if the original requirement contains bullets, line breaks or semicolons.
  const checkpoints = rows.map(cp=>({...cp, criteria:cp.acceptance_criteria.trim()
    ? [{id:cp.revision+'/checkpoint',text:cp.acceptance_criteria}] : []}));
  const plan:Plan = {id:'',number:owner.number,title:owner.title,description:owner.description,access:'',
    validation_unit:'checkpoint',validation_report_version:1,checkpoints};
  const generation = createHash('sha256').update(JSON.stringify(plan)).digest().readUIntBE(0,6);
  return {owner,plan,generation};
}

async function requireStart(client:Client, project:string, version:string) {
  await requireNoRelease(client,project);
  await requireOldestUnpublished(client,project,version);
  await requireIdleDevelopment(client,project);
  await requireNoAcceptance(client,project);
  if ((await client.query(`SELECT FROM public.checkpoint_versions cv JOIN public.project_versions v ON v.id=cv.project_version_id
    WHERE v.project_id=$1 AND cv.status IN ('in_progress','provisional')
    UNION ALL SELECT FROM public.development_runs WHERE project_id=$1 AND state IN ('running','paused','pausing')`,[project])).rowCount)
    conflict('Resolve the active project work before starting another milestone.');
  return developmentWorkspace(client,project);
}

async function view(client:Client, project:string, milestone:string, version:string, lock=false) {
  const {owner,plan,generation} = await draft(client,project,milestone,version);
  const {rows:[run]} = await client.query<Run>(`SELECT * FROM public.milestone_runs
    WHERE project_id=$1 AND milestone_id=$2 AND version_id=$3${lock ? ' FOR UPDATE' : ''}`,[project,milestone,version]);
  if (!run) {
    const incomplete = plan.checkpoints.find(cp=>!cp.goal.trim() || !cp.criteria.length);
    let detail = owner.earlier ? 'Select the oldest unpublished product version first.' : !plan.checkpoints.length ? 'No open checkpoints in this version.' :
      incomplete ? 'Complete the goal and acceptance criteria for '+incomplete.title+'.' : null;
    if (!lock && !detail && !owner.protected && !owner.released_at) {
      try { await requireStart(client,project,version); }
      catch (error) {
        if (!(error instanceof ProjectError)) throw error;
        detail=error.message;
      }
    }
    const checkpoints = results(plan);
    return {id:null,generation,auto:owner.auto,stage:'plan',paused:false,stopped:false,detail,access:'',description:plan.description,
      actions:detail || owner.protected || owner.released_at ? [] : ['start'], candidate:null,target_commit:null,
      checkpoints,validation_job:null,validation_report:null,validation_summary:validationSummary(checkpoints),attempts:[],jobs:[],usage:null};
  }
  const {rows:jobs} = await client.query(`SELECT id,milestone_run_id,checkpoint_revision_id AS revision,job_type,status,title,result,failure,observed_candidate,
    started_at,finished_at,session_id,resume_session_id,
    cancel_requested_at IS NOT NULL AS cancelling FROM public.jobs WHERE milestone_run_id=$1 ORDER BY created_at,id`,[run.id]);
  const {rows:attempts} = await client.query(`SELECT job_id,candidate,observations,created_at FROM public.milestone_attempts
    WHERE run_id=$1 ORDER BY created_at,job_id`,[run.id]);
  const {rows:[git]} = await client.query(`SELECT g.status,g.base_commit,a.target_commit,a.state,
      'roadmapper/'||coalesce(g.milestone_run_id,g.revision_id) AS branch,
      g.workspace_directory||'/roadmapper-'||coalesce(g.milestone_run_id,g.revision_id) AS worktree,
      coalesce(a.detail,g.detail) AS detail,a.id,a.attempt,a.candidate_head,a.candidate_tree,a.target_tree,
      ag.enabled,ag.last_seen_at>clock_timestamp()-interval '30 seconds' AS online
    FROM public.git_operations g JOIN public.agents ag ON ag.id=g.agent_id
    LEFT JOIN public.checkpoint_acceptances a ON a.git_operation_id=g.id WHERE g.id=$1`,[run.operation_id]);
  const active = jobs.find(j=>['queued','running'].includes(j.status));
  const actions:string[] = [];
  if (!owner.protected && run.stage!=='accepted') {
    if (run.stage==='integrating') {
      if (git.state==='blocked') actions.push('accept');
    } else {
      if (!run.stopped) actions.push('auto','stop');
      if (!run.stopped && !run.paused && run.stage!=='decision') actions.push('pause');
      if (run.paused || run.stopped) {
        if (!active?.cancelling) actions.push('start');
      } else if (!active) {
        if (['code_ready','validate_ready'].includes(run.stage)) actions.push('start');
        if (run.candidate && ['decision','validate_ready'].includes(run.stage)) {
          actions.push('correct');
          if (jobs.findLast(j=>j.job_type==='CODE')?.observed_candidate===run.candidate) actions.push('review');
        }
        if (run.stage==='decision' && run.candidate) actions.push('accept');
      }
    }
  }
  const current = currentAttempt(run,attempts.at(-1));
  const rawResults = new Map(jobs.map(j=>[j.id,j.result]));
  const reports = attempts.map(a=>validationReport(run.plan,a,rawResults.get(a.job_id)));
  const report = current ? reports.at(-1)! : null;
  const checkpoints = report?.checkpoints ?? results(run.plan);
  summarizeJobs(jobs,new Map(reports.map(r=>[r.job_id,r.checkpoints])),current?.job_id,run.plan);
  return {id:run.id,operation_id:run.operation_id,branch:git.branch,worktree:git.worktree,usage:await milestoneUsage(client,project,run.id),
    generation:run.generation,stage:run.stage,paused:run.paused,stopped:run.stopped,auto:run.auto,
    detail:run.detail ?? git.detail ?? (run.stage!=='accepted' && !git.online ? 'Assigned agent offline. Check its service and connection.' : null),
    access:run.plan.access,description:run.plan.description,actions,candidate:run.candidate,target_commit:git.target_commit,base_commit:git.base_commit,
    checkpoints,validation_job:current?.job_id ?? null,validation_report:report,validation_summary:validationSummary(checkpoints),
    attempts:reports.map((r,i)=>({...r,created_at:attempts[i].created_at,validation_summary:validationSummary(r.checkpoints)})),jobs};
}

const command = z.strictObject({
  id:z.uuid().nullable(),generation:z.int().nonnegative(),
  action:z.enum(['start','pause','stop','correct','review','accept','auto']),
  auto:z.boolean().optional(),access:z.string().trim().max(8000).optional(),
  instruction:z.string().trim().min(1).max(32000).optional(),candidate:z.string().optional(),confirmed:z.literal(true).optional()
});

// The UI labels its shared Start button according to the current step. Delegated
// calls must name that step, so a resume can never silently start a new run.
export function startStep(run:{id:string|null; paused:boolean; stopped:boolean; stage:string}) {
  if (!run.id) return 'start_milestone';
  if (run.paused || run.stopped) return 'resume_milestone';
  return run.stage==='code_ready' ? 'start_code' : 'validate_milestone';
}

type Delegation = { action:string; requireMcpCredential:()=>Promise<void>; session:OperatorActor };
export function milestoneDevelopment(project:string,milestone:string,version:string,input?:unknown,actor?:string|Delegation) {
  validateId(project,'project'); validateId(milestone,'milestone'); validateId(version,'product version');
  if (input===undefined) return withDatabase(5000,async client=>{
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const data = await view(client,project,milestone,version);
    await client.query('COMMIT');
    return data;
  });
  const op = command.safeParse(input).data;
  if (!op) throw new ProjectError(400,'Choose an available action and the displayed milestone generation.');
  return withLockedProject(project,async(client,state)=>{
    requireWritableProject(state);
    const delegation = typeof actor==='object' ? actor : undefined;
    const session = typeof actor==='string' ? actor : delegation?.session;
    if (delegation) {
      await delegation.requireMcpCredential();
      if ((delegation.action==='accept_milestone') !== (op.action==='accept'))
        throw new ProjectError(403,'The delegated action does not match the requested milestone decision.');
    }
    // Only ordinary delegated writes use the dispatcher's empty session marker.
    if (!delegation || op.action==='accept' || session!=='') await requireOperatorActor(client, session);
    const current = await view(client,project,milestone,version,true);
    if (current.id!==op.id || current.generation!==op.generation || !current.actions.includes(op.action) ||
        (op.action==='start' && delegation && delegation.action!==startStep(current)))
      conflict('This action is no longer available. Refresh the milestone.');
    if (!op.id) {
      const workspace = await requireStart(client,project,version);
      const {plan} = await draft(client,project,milestone,version);
      plan.id=randomUUID(); plan.access=op.access ?? '';
      requireDeliverablePlan(plan);
      const git = await queueGitOperation(client,project,plan.id,workspace);
      await client.query(`INSERT INTO public.milestone_runs(id,project_id,milestone_id,version_id,operation_id,plan,stage,auto)
        VALUES ($1,$2,$3,$4,$5,$6,'preparing',$7)`,[plan.id,project,milestone,version,git.id,plan,op.auto ?? current.auto]);
      await changeVersions(client,plan,'concept','in_progress');
    } else {
      const {rows:[run]} = await client.query<Run>('SELECT * FROM public.milestone_runs WHERE id=$1 FOR UPDATE',[op.id]);
      if (op.action==='stop') {
        run.stopped=true; run.paused=false;
        const cancelled = await cancelRunJobs(client,run.id);
        if (cancelled==='CODE') run.stage='code_ready';
        if (cancelled==='VALIDATE') run.stage='validate_ready';
        run.detail='Stopped. No further work starts until you resume.';
      } else if (op.action==='pause') {
        run.paused=true; run.detail='Paused. The current step may finish.';
      } else if (op.action==='auto') {
        if (op.auto===undefined || op.auto===run.auto) conflict('Choose a different Auto setting.');
        run.auto=op.auto!;
        if (run.auto && !run.paused) await advance(client,run);
      } else if (op.action==='correct' || op.action==='review') {
        if (op.action==='correct' && !op.instruction) conflict('Describe the correction.');
        const correction = op.action==='correct' ? correctionOrder(op.instruction!,current.validation_report) : undefined;
        await queueMilestoneJob(client,run,op.action==='review'?'REVIEW':'CODE',correction);
        if (op.action==='correct') {run.stage='coding';run.candidate=null;}
        run.detail=null;
      } else if (op.action==='accept') {
        if (!op.confirmed || !run.candidate || run.candidate!==op.candidate)
          conflict('Confirm the displayed Git candidate.');
        const {rows:[receipt]}=await client.query('SELECT * FROM public.checkpoint_acceptances WHERE git_operation_id=$1',[run.operation_id]);
        if (!receipt || receipt.candidate_head+':'+receipt.candidate_tree!==run.candidate) conflict('Git candidate changed.');
        await authorizeAcceptance(client,project,run.operation_id,receipt,null,receipt.state==='blocked');
        if (Object.hasOwn(run,'accepted_mcp')) {
          await client.query('UPDATE public.milestone_runs SET accepted_by=$2,accepted_mcp=$3 WHERE id=$1',
            [run.id,typeof session==='string' ? session : null,isPermitActor(session) ? session.principal : null]);
        } else {
          if (typeof session!=='string') throw new ProjectError(409,'MCP Permit requires migration 075.');
          await client.query('UPDATE public.milestone_runs SET accepted_by=$2 WHERE id=$1',[run.id,session]);
        }
        run.stage='integrating'; run.detail=null;
      } else {
        run.paused=false;run.stopped=false;run.detail=null;
        if (run.stage==='preparing') await client.query(`UPDATE public.git_operations SET status='queued',attempt=attempt+1,
          detail=NULL,finished_at=NULL,dispatched_at=NULL WHERE id=$1 AND status IN ('failed','unclear')`,[run.operation_id]);
        if (run.stage==='inspecting') {
          const {rows:[a]}=await client.query('SELECT state FROM public.checkpoint_acceptances WHERE git_operation_id=$1',[run.operation_id]);
          if (!a || ['inspect_failed','stale','ready'].includes(a.state)) await inspect(client,run);
        }
        await advance(client,run);
      }
      await save(client,run);
    }
    return view(client,project,milestone,version);
  });
}

async function changeVersions(client:Client, plan:Plan, from:string, to:string) {
  const {rowCount}=await client.query(`UPDATE public.checkpoint_versions cv SET status=$3,updated_at=clock_timestamp()
    FROM public.checkpoint_revisions r WHERE r.checkpoint_version_id=cv.id AND r.id=ANY($1::uuid[]) AND cv.status=$2
      AND NOT EXISTS (SELECT FROM public.checkpoint_revisions newer WHERE newer.checkpoint_version_id=cv.id
      AND newer.revision_number>r.revision_number)`,[plan.checkpoints.map(cp=>cp.revision),from,to]);
  if (rowCount!==plan.checkpoints.length) conflict('The released checkpoint revisions changed.');
}
async function save(client:Client,run:Run) {
  await client.query(`UPDATE public.milestone_runs SET stage=$2,auto=$3,paused=$4,stopped=$5,detail=$6,
    candidate=$7,generation=generation+1 WHERE id=$1`,[run.id,run.stage,run.auto,run.paused,run.stopped,run.detail,run.candidate]);
}

async function advance(client:Client,run:Run) {
  if (run.paused || run.stopped) return;
  if (run.stage==='code_ready' || run.stage==='validate_ready') {
    const code = run.stage==='code_ready';
    await requireIdleDevelopment(client,run.project_id);
    await queueMilestoneJob(client,run,code?'CODE':'VALIDATE');
    run.stage=code?'coding':'validating';
  }
}

// A missing executor or changed profile must not roll back an already received Git result.
async function autoAdvance(client:Client,run:Run) {
  if (!run.auto || run.stopped || run.paused) return;
  await client.query('SAVEPOINT next_step');
  try { await advance(client,run); }
  catch (error) {
    await client.query('ROLLBACK TO next_step');
    if (!(error instanceof ProjectError)) throw error;
    run.paused=true; run.detail=error.message;
  }
  await client.query('RELEASE next_step');
}

async function inspect(client:Client,run:Run) {
  await prepareAcceptance(client,run.project_id,run.operation_id,acceptanceDocumentation(run.plan));
  run.stage='inspecting';
}

export async function gitOutcome(client:Client,operation:string,status:string,detail:string|null) {
  const {rows:[run]} = await client.query<Run>('SELECT * FROM public.milestone_runs WHERE operation_id=$1 FOR UPDATE',[operation]);
  if (!run) conflict('Unknown milestone Git operation.');
  if (status==='succeeded') {
    run.stage='code_ready';
    await autoAdvance(client,run);
  } else if (status==='ready') {
    const {rows:[candidate]}=await client.query(`SELECT a.candidate_head||':'||a.candidate_tree AS actual,
      (SELECT observed_candidate FROM public.jobs WHERE milestone_run_id=$2 AND job_type='CODE' ORDER BY created_at DESC LIMIT 1) AS reported
      FROM public.checkpoint_acceptances a WHERE a.git_operation_id=$1`,[operation,run.id]);
    run.candidate=candidate.actual;
    run.stage='validate_ready';
    if (candidate.reported && candidate.reported!==run.candidate) {
      run.paused=true;run.detail='Git differs from CODE output. Check the inspected candidate before starting VALIDATE.';
    }
    await autoAdvance(client,run);
  } else if (status==='completed') {
    if (run.stage!=='integrating') conflict('Personal acceptance is required.');
    await changeVersions(client,run.plan,'in_progress','accepted');
    run.stage='accepted';run.detail=null;
  } else {
    run.detail=detail;
    if (status!=='blocked') {
      run.paused=true;
      if (status==='stale') {run.stage='inspecting';run.candidate=null;}
    }
  }
  await save(client,run);
}

export async function finishMilestoneJob(client:Client,job:string,reason?:string) {
  const {rows:[record]} = await client.query(`SELECT j.job_type,j.status,j.result,j.failure,j.cancel_requested_at,j.observed_candidate,
      j.definition_snapshot AS definition,r.* FROM public.jobs j JOIN public.milestone_runs r ON r.id=j.milestone_run_id
    WHERE j.id=$1 FOR UPDATE OF r`,[job]);
  if (!record) return;
  const run:Run=record;
  const interrupted = record.status!=='completed' || record.cancel_requested_at || run.stopped;
  if (interrupted) {
    if (!run.stopped && record.job_type!=='REVIEW') run.paused=true;
    run.detail=reason ?? (record.cancel_requested_at?'Job cancelled.':record.failure ?? 'Execution interrupted.');
  }
  if (record.job_type==='CODE') {
    // Never inspect or validate incomplete work automatically. Resume repeats
    // the interrupted assignment explicitly as a child of the original CODE.
    run.stage=interrupted?'code_ready':'inspecting';
    if (!interrupted && !run.paused) await inspect(client,run);
  } else if (record.job_type==='VALIDATE') {
    const evidence = !interrupted && run.candidate && record.observed_candidate===run.candidate &&
      observations(run.plan,run.candidate,record.definition.session_binding.ref,record.result);
    if (evidence) {
      await client.query(`INSERT INTO public.milestone_attempts(job_id,run_id,candidate,observations)
        VALUES ($1,$2,$3,$4)`,[job,run.id,run.candidate,JSON.stringify(evidence)]);
      run.stage='decision';
    } else {
      run.stage='validate_ready';
      if (!interrupted) {run.detail='Incomplete or mismatched VALIDATE report. Check job output and start a fresh validation.';run.paused=true;}
    }
  }
  await save(client,run);
}

async function cancelRunJobs(client:Client,id:string) {
  const {rows}=await client.query(`UPDATE public.jobs SET cancel_requested_at=coalesce(cancel_requested_at,clock_timestamp()),
    status=CASE WHEN execution_id IS NULL THEN 'cancelled' ELSE status END,
    finished_at=CASE WHEN execution_id IS NULL THEN clock_timestamp() ELSE finished_at END
    WHERE milestone_run_id=$1 AND status IN ('queued','running') RETURNING status,job_type`,[id]);
  return rows.find(j=>j.status==='cancelled')?.job_type;
}

export async function lockedMilestone(client:Client,project:string,milestone:string, version?:string) {
  return !!(await client.query(`SELECT 1 FROM public.milestone_runs WHERE project_id=$1 AND milestone_id=$2
    AND (stage<>'accepted' OR version_id=$3)`,[project,milestone,version??null])).rowCount;
}
export async function requireEditableMilestone(client:Client,project:string,milestone:string,version?:string) {
  if (await lockedMilestone(client,project,milestone,version)) conflict('This milestone has a frozen development plan.');
}
export async function holdForQuota(client:Client,project:string,reason:string) {
  return !!(await client.query(`UPDATE public.milestone_runs SET paused=true,detail=$2,generation=generation+1
    WHERE project_id=$1 AND NOT paused AND NOT stopped AND stage NOT IN ('accepted','integrating')`,[project,reason])).rowCount;
}
export async function stopRunsForDisabledAgent(client:Client,agent:string,revoked:boolean) {
  await client.query(`UPDATE public.milestone_runs r SET paused=true,detail=$2,generation=generation+1,
      stage=CASE WHEN $3 AND r.stage='coding' THEN 'code_ready'
                 WHEN $3 AND r.stage='validating' THEN 'validate_ready' ELSE r.stage END
    FROM public.git_operations g WHERE g.id=r.operation_id AND g.agent_id=$1 AND r.stage NOT IN ('integrating','accepted')
      AND (NOT $3 OR EXISTS (SELECT FROM public.jobs j WHERE j.milestone_run_id=r.id AND
        (j.status='running' OR (j.status='queued' AND j.launch_id IS NOT NULL))))`,
    [agent,revoked?'Assigned agent access revoked.':'Assigned agent disabled.',revoked]);
}
