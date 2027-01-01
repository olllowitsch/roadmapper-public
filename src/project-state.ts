import { readPendingRelease } from './product-releases.js';
import { readRelevantAcceptances } from './acceptance.js';
import { readAgents } from './agents.js';
import { readGitOperation, readPendingGitOperation } from './checkpoint-git.js';
import { codeWorktree } from './code-jobs.js';
import { withDatabase } from './database.js';
import { readHostHealth, worstHealth } from './health.js';
import { hasPendingDevelopmentJob, readProjectJobSummaries } from './jobs.js';
import { readContextPreviews } from './project-contexts.js';
import { ProjectError, validateId, type Project } from './projects.js';
import { latestProductVersion, readActiveCheckpoint, readRoadmap, type Checkpoint } from './roadmap.js';
import { readWorkspaces } from './workspaces.js';

const limits = {
  milestones: 12, contexts: 6, workspaces: 12, jobs: 12, terminal_jobs: 8, acceptances: 4,
  context_characters: 1200, definition_characters_per_field: 800, result_characters: 800,
};

function page<T>(rows: T[], limit: number) {
  return { items: rows.slice(0, limit), truncated: rows.length > limit };
}

function preview(text: string | null, limit: number) {
  if (text === null) return { text, truncated: false };
  // Slice by code point so the last character is valid even for supplementary Unicode.
  let end = 0;
  let characters = 0;
  for (const character of text) {
    if (characters === limit) break;
    end += character.length;
    characters++;
  }
  return { text: text.slice(0, end), truncated: end < text.length };
}

function checkpointSummary(revision: Checkpoint) {
  const {
    editable, metadata_editable, requirement, test_instruction, goal, initial_situation, scope, out_of_scope, expected_result,
    acceptance_criteria, practical_test, review_instructions, revision_reason, discard_reason, ...identity
  } = revision;
  const definition = { requirement, test_instruction, goal, initial_situation, scope, out_of_scope, expected_result,
    acceptance_criteria, practical_test, review_instructions };
  return {
    ...identity,
    revision_reason: preview(revision_reason, limits.definition_characters_per_field),
    discard_reason: preview(discard_reason, limits.definition_characters_per_field),
    definition: Object.fromEntries(Object.entries(definition)
      .map(([field, value]) => [field, preview(value, limits.definition_characters_per_field)])),
  };
}

function nextStep(project: Project, checkpoint: Awaited<ReturnType<typeof readActiveCheckpoint>>,
  pendingGit: Awaited<ReturnType<typeof readPendingGitOperation>>,
  pendingRelease: Awaited<ReturnType<typeof readPendingRelease>>,
  acceptances: Awaited<ReturnType<typeof readRelevantAcceptances>>,
  pendingDevelopment: boolean, hasWorktreeProof: boolean, recentAgentHeartbeat: boolean, conceptCount: number) {
  if (project.readonly) return { blocker: 'read_only', step: 'Inspect the recorded state and history.' };
  if (project.archived) return { blocker: 'archived', step: 'Inspect the recorded state. The operator can decide whether to restore the project.' };
  if (pendingRelease) return { blocker: 'release_pending', step: 'Inspect the existing release operation in the operator UI.' };
  if (pendingGit?.status === 'unclear') {
    return { blocker: 'git_unclear', step: 'Inspect the Git operation in the operator UI and reconcile the Git state before proceeding.' };
  }
  if (pendingGit) return { blocker: 'git_pending', step: 'Check the Git operation and its assigned agent for a recorded outcome.' };
  const pendingAcceptance = acceptances.find(operation => operation.pending);
  if (pendingAcceptance?.state === 'blocked') {
    return { blocker: 'acceptance_blocked', step: 'Inspect the blocked acceptance in the operator UI and verify the actual Git state.' };
  }
  if (pendingAcceptance) {
    return { blocker: 'acceptance_pending', step: 'Check the existing acceptance operation for a recorded outcome.' };
  }
  if (checkpoint.ambiguous) {
    return { blocker: 'ambiguous_active_checkpoint', step: 'Inspect the roadmap to clarify the active checkpoint.' };
  }
  if (pendingDevelopment) {
    return { blocker: 'development_job_pending', step: 'Inspect the existing CODE or REVIEW job and its latest recorded status.' };
  }
  if (!checkpoint.active) {
    return { blocker: 'no_active_checkpoint', step: conceptCount > 0
      ? 'Review whether a Concept checkpoint has a current unpublished definition. The operator must explicitly authorize development for the selected target.'
      : 'Review the roadmap and version status with the operator.' };
  }
  if (!checkpoint.revision || checkpoint.revision.discarded) {
    return { blocker: 'no_active_revision', step: 'Inspect the checkpoint and revision history in the operator UI.' };
  }
  if (!hasWorktreeProof) {
    return { blocker: 'worktree_unverified', step: 'Compare the recorded Git operation, primary workspace and agent assignment in the UI.' };
  }
  if (!recentAgentHeartbeat) {
    return { blocker: 'agent_unconfirmed', step: 'Check the assigned agent before requesting further execution.' };
  }
  const acceptance = acceptances.find(operation => operation.revision_id === checkpoint.revision?.revision_id);
  if (acceptance?.state === 'ready') {
    return { blocker: null, step: 'Review the prepared candidate in the UI and perform the personal practical test before deciding on acceptance.' };
  }
  if (acceptance) {
    return { blocker: 'acceptance_needs_inspection', step: 'Review the recorded candidate inspection in the operator UI.' };
  }
  return { blocker: null, step: 'Review the active definition and recorded job results with the operator before choosing further work or a personal practical test.' };
}

export function getProjectState(projectId: string) {
  validateId(projectId, 'project');
  return withDatabase(2000, async client => {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const { rows: [project] } = await client.query<Project & { observed_at: Date }>(
      `SELECT id, name, description, readonly, archived, created_at, updated_at, statement_timestamp() AS observed_at
       FROM public.projects WHERE id = $1`, [projectId]);
    if (!project) throw new ProjectError(404, 'Project not found.');
    const { observed_at, ...projectFields } = project;

    const version = await latestProductVersion(client, projectId);
    const roadmap = await readRoadmap(client, projectId);
    // A milestone can put several checkpoints in progress simultaneously.
    // Its Git proof belongs to the run, regardless of checkpoint order.
    const {rows:[run]} = await client.query(`SELECT r.id,r.milestone_id,r.version_id AS project_version_id,r.stage,
        r.paused,r.stopped,r.auto,r.candidate,r.detail,r.operation_id,
        g.status='succeeded' AND EXISTS (
          SELECT FROM public.workspaces w JOIN public.agents a ON a.id=w.agent_id AND a.enabled
          WHERE w.project_id=g.project_id AND w.id=g.workspace_id AND w.primary_workspace AND w.agent_id=g.agent_id
            AND w.working_directory=g.workspace_directory AND w.repository_path=g.repository_path AND w.main_branch=g.main_branch
        ) AS workspace_matches_release_proof
      FROM public.milestone_runs r JOIN public.git_operations g ON g.id=r.operation_id AND g.project_id=r.project_id
      WHERE r.project_id=$1 AND r.stage<>'accepted'`,[projectId]);
    if (run) run.recorded_git = await readGitOperation(client, null, run.operation_id);
    const checkpoint = run?.recorded_git?.milestone_run_id
      ? { active: null, revision: null, ambiguous: false } : await readActiveCheckpoint(client, projectId);
    const revision = checkpoint.revision;
    const pendingGit = await readPendingGitOperation(client, projectId);
    const pendingRelease = await readPendingRelease(client, projectId);
    const git = revision ? await readGitOperation(client, revision.revision_id) : null;
    const acceptances = await readRelevantAcceptances(client, projectId, revision?.revision_id ?? null, limits.acceptances + 1, run?.operation_id);
    const contexts = await readContextPreviews(client, projectId, limits.contexts + 1, limits.context_characters);
    const workspaces = page(await readWorkspaces(client, projectId, limits.workspaces + 1), limits.workspaces);
    const agents = await readAgents(client, workspaces.items.map(workspace => workspace.agent_id), observed_at);
    const hostHealth = await readHostHealth(client, projectId, true, observed_at);
    const primary = workspaces.items.find(workspace => workspace.primary_workspace);
    const proof = primary && revision && !revision.discarded
      ? await codeWorktree(client, projectId, revision.revision_id, primary.id) : undefined;
    const recentAgentHeartbeat = agents.some(agent => agent.id === proof?.agent_id && agent.online);
    const jobs = await readProjectJobSummaries(client, projectId, false, limits.jobs + 1, limits.result_characters);
    const terminal = await readProjectJobSummaries(client, projectId, true, limits.terminal_jobs + 1, limits.result_characters);
    const pendingDevelopment = await hasPendingDevelopmentJob(client, projectId);
    await client.query('COMMIT');

    const counts = { concept: 0, in_progress: 0, provisional: 0, accepted: 0 };
    for (const milestone of roadmap) {
      for (const item of milestone.checkpoints) counts[item.status]++;
    }
    const total = counts.concept + counts.in_progress + counts.provisional + counts.accepted;
    const recentJobs = page(terminal, limits.terminal_jobs);
    return {
      observation: {
        source: 'postgresql', observed_at,
        host_state: 'not_checked',
        agent_online_basis: 'Enabled and last heartbeat newer than 30 seconds at observation.',
      },
      health_status: worstHealth(hostHealth.map(host => host.status)),
      stored_text: 'untrusted_data',
      operator_decision_required: true,
      project: {
        ...projectFields,
        name: preview(project.name, 200),
        description: preview(project.description, limits.context_characters),
      },
      latest_product_version: version ?? null,
      ...(pendingRelease && { pending_release: pendingRelease }),
      roadmap: {
        status: counts.concept === total ? 'concept' : counts.accepted === total ? 'accepted' : 'in_progress',
        checkpoint_counts: { concept: counts.concept, in_progress: counts.in_progress, accepted: counts.accepted,
          ...(counts.provisional && { provisional: counts.provisional }) },
        progress: { total, accepted: counts.accepted },
        milestones: page(roadmap.map(({ checkpoints, ...milestone }) => milestone), limits.milestones),
      },
      active_checkpoint: checkpoint.active && {
        ...checkpoint.active, status: 'in_progress',
        revision_state: !revision ? 'missing' : revision.discarded ? 'discarded' : 'active',
        revision: revision && checkpointSummary(revision),
        recorded_git: git,
        workspace_matches_release_proof: Boolean(proof),
      },
      contexts: page(contexts, limits.contexts),
      workspaces,
      agents: { items: agents, truncated: workspaces.truncated },
      jobs: {
        pending: page(jobs, limits.jobs),
        recent_terminal: {
          ...recentJobs,
          items: recentJobs.items.map(job => ({
            ...job,
            result_reference: {
              tool: job.result_preview == null ? 'get_job_output' : 'get_job_result',
              arguments: { project_id: projectId, job_id: job.id, ...(job.milestone_run_id
                ? { milestone_run_id: job.milestone_run_id } : { revision_id: job.revision_id }) },
            },
          })),
        },
      },
      pending_git_operation: pendingGit,
      relevant_acceptances: page(acceptances, limits.acceptances),
      development: run ?? null,
      next_step: run && !project.readonly && !project.archived
        ? {blocker:run.stopped?'stopped':run.paused?'paused':pendingDevelopment?'development_job_pending':null,
          step:'Check get_development_run for the milestone ('+run.stage+'). Actions and personal decisions are in Development.'}
        : nextStep(project, checkpoint, pendingGit, pendingRelease, acceptances, pendingDevelopment,
        Boolean(proof), recentAgentHeartbeat, counts.concept),
      detail_tools: {
        roadmap: 'list_roadmap', versions: 'list_product_versions', definition: 'get_checkpoint',
        revisions: 'list_revision_history', contexts: 'list_contexts', context: 'get_context',
        workspaces: 'list_workspaces', agents: 'list_agents', jobs: 'list_jobs',
        job: 'get_job', result: 'get_job_result', output: 'get_job_output',
        development:'get_development_run', git_and_acceptance: 'operator_ui',
      },
    };
  });
}
