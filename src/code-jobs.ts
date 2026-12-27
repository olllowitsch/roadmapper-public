import { activeFixesBasis } from './fixes-consolidation.js';
import { isDeepStrictEqual } from 'node:util';
import { hasReleaseSchema } from './product-releases.js';
import type { Client } from 'pg';
import { ProjectError } from './projects.js';

// Shared by the release decision and the eventual job assignment.
export const definitionSnapshotSql = `(to_jsonb(r) - ARRAY['created_at', 'updated_at', 'discard_reason', 'development_plan', 'plan_release']
       - CASE WHEN to_jsonb(r)->>'advisory_visual_review' IS NULL THEN ARRAY['advisory_visual_review'] ELSE ARRAY[]::text[] END) ||
       jsonb_build_object('checkpoint_id', c.id, 'title', c.title, 'checkpoint_number', c.number,
         'milestone_number', m.number, 'version', pv.version) ||
       CASE WHEN to_jsonb(r)->>'plan_release' IS NULL THEN '{}'::jsonb
         ELSE jsonb_build_object('development_plan', to_jsonb(r)->'development_plan', 'plan_release', to_jsonb(r)->'plan_release') END`;

// Include only the two effective role profiles, never settings for other revisions.
export const roleProfilesSql = `(SELECT jsonb_build_array(
  coalesce(to_jsonb(p)->'ai_profiles'->'checkpoints'->r.id::text->'CODE', to_jsonb(p)->'ai_profiles'->'CODE'),
  coalesce(to_jsonb(p)->'ai_profiles'->'checkpoints'->r.id::text->'REVIEW', to_jsonb(p)->'ai_profiles'->'REVIEW'),
  to_jsonb(p)->'ai_profiles'->'provider_policy'->>'id')
  FROM public.projects p WHERE p.id=pv.project_id)`;

// Scheduling callers hold the project lock. The latest operation must be a successful
// release proof with an unchanged primary workspace assignment.
export async function codeWorktree(client: Client, project: string, revision: string, workspace: string, assigning = false, provisional = false) {
  const { rows: [proof] } = await client.query<{
    role_profiles: unknown[]; id: string; revision_id: string; workspace_directory: string; repository_path: string; base_commit: string; milestone_id: string; product_version_id: string; main_branch: string;
    agent_id: string; code_profile: string | null; review_profile: string | null; worktree: string; definition_snapshot: Record<string, unknown>;
  }>(
    `SELECT ${roleProfilesSql} AS role_profiles, m.id AS milestone_id, pv.id AS product_version_id, g.main_branch, g.id, g.revision_id, g.workspace_directory, g.repository_path, g.base_commit, g.agent_id,
       to_jsonb(w) ->> 'code_profile' AS code_profile, to_jsonb(w) ->> 'review_profile' AS review_profile,
       g.workspace_directory || '/roadmapper-' || r.id AS worktree,
       ${definitionSnapshotSql} AS definition_snapshot
     FROM public.checkpoint_revisions r
     JOIN public.checkpoint_versions cv ON cv.id = r.checkpoint_version_id AND (cv.status = 'in_progress' OR ($4 AND cv.status='provisional'))
     JOIN public.project_versions pv ON pv.id = cv.project_version_id AND pv.project_id = $1 AND pv.released_at IS NULL
     JOIN public.checkpoints c ON c.id = cv.checkpoint_id
     JOIN public.milestones m ON m.id = c.milestone_id AND m.project_id = $1
     JOIN LATERAL (
       SELECT * FROM public.git_operations WHERE project_id = $1 AND revision_id = r.id
       ORDER BY requested_at DESC, id LIMIT 1 ${assigning ? 'FOR SHARE' : ''}
     ) g ON g.status = 'succeeded' AND g.workspace_id = $3
       AND (to_jsonb(r)->>'plan_release' IS NULL OR g.base_commit = to_jsonb(r)->'plan_release'->>'base_commit')
     JOIN public.workspaces w ON w.id = g.workspace_id AND w.project_id = g.project_id AND w.primary_workspace
       AND w.agent_id = g.agent_id AND w.working_directory = g.workspace_directory
       AND w.repository_path = g.repository_path AND w.main_branch = g.main_branch
     JOIN public.agents a ON a.id = g.agent_id AND a.enabled
     WHERE r.id = $2
     AND (to_jsonb(r)->>'plan_release' IS NULL OR (
       w.id::text = to_jsonb(r)->'plan_release'->>'workspace_id'
       AND w.agent_id::text = to_jsonb(r)->'plan_release'->'workspace'->>'agent_id'
       AND w.working_directory = to_jsonb(r)->'plan_release'->'workspace'->>'working_directory'
       AND w.repository_path = to_jsonb(r)->'plan_release'->'workspace'->>'repository_path'
       AND w.main_branch = to_jsonb(r)->'plan_release'->'workspace'->>'main_branch'
     )) AND NOT EXISTS (
       SELECT 1 FROM public.checkpoint_revisions newer WHERE newer.checkpoint_version_id = cv.id
         AND newer.revision_number > r.revision_number
     ) AND NOT EXISTS (
       ${await hasReleaseSchema(client)
         ? `SELECT 1 FROM public.project_versions earlier WHERE earlier.project_id = $1
             AND earlier.sequence_number < pv.sequence_number AND earlier.released_at IS NULL`
         : `SELECT 1 FROM public.checkpoint_versions newer
            JOIN public.project_versions npv ON npv.id = newer.project_version_id AND npv.project_id = $1
            WHERE newer.checkpoint_id = c.id AND npv.sequence_number > pv.sequence_number`}
     ) ${assigning ? 'FOR SHARE OF a' : ''}`, [project, revision, workspace, provisional]);
  return proof;
}

export async function requireCodeParent(client: Client, project: string, revision: string, proof: string, parent: string | null, base: string) {
  const { rows: [root] } = await client.query<{ id: string; git_operation_id: string; ended: boolean; base: string }>(
    `SELECT id, git_operation_id, definition_snapshot->> 'code_base' AS base, finished_at IS NOT NULL AND status IN ('completed', 'failed', 'cancelled') AS ended
     FROM public.jobs
     WHERE project_id = $1 AND checkpoint_revision_id = $2 AND job_type = 'CODE'
       AND git_operation_id IS NOT NULL AND parent_job_id IS NULL`, [project, revision]);
  if (parent === null) {
    if (root) throw new ProjectError(409, 'This revision already has a CODE parent.');
  } else {
    if (root?.id !== parent || root.git_operation_id !== proof) {
      throw new ProjectError(409, 'Select the CODE parent of this revision and worktree.');
    }
    if (root.base !== base) throw new ProjectError(409, 'CODE parent base missing or changed.');
    if (!root.ended) throw new ProjectError(409, 'Wait for the CODE parent to finish.');
  }
}

export async function selectCodeSession(client: Client, project: string, revision: string,
  proof: string, agent: string, base: string, requested: string | null): Promise<string> {
  const { rows: [source] } = await client.query<{ session_id: string }>(
    `SELECT session_id FROM public.jobs j
     WHERE project_id = $1 AND checkpoint_revision_id = $2 AND git_operation_id = $3
       AND assigned_agent_id = $4 AND job_type = 'CODE' AND executor = 'codex'
       AND NOT COALESCE((to_jsonb(j)->>'imported_history')::boolean,false)
       AND finished_at IS NOT NULL AND failure IS NULL AND session_id IS NOT NULL
       AND COALESCE(to_jsonb(j) ->> 'codex_profile', '') NOT IN ('development', 'development-db')
       AND ($5::uuid IS NULL OR session_id = $5) AND definition_snapshot->>'code_base'=$6
     ORDER BY finished_at DESC, id DESC LIMIT 1`, [project, revision, proof, agent, requested, base]);
  if (!source) throw new ProjectError(409, 'No eligible CODE session for this revision and agent. Select New session to start independently.');
  return source.session_id;
}

// A resumed REVIEW can supply evidence only through its own verified lineage.
export const ownReviewSession = (alias: 'j' | 'r' | 'review') => `(${alias}.resume_session_id IS NULL OR EXISTS (
  SELECT 1 FROM public.jobs previous WHERE previous.id=(${alias}.definition_snapshot->'session_binding'->>'source_job')::uuid
    AND previous.executor=${alias}.executor AND (to_jsonb(previous)->'ai_profile'->>'provider')
      IS NOT DISTINCT FROM (to_jsonb(${alias})->'ai_profile'->>'provider')
    AND previous.job_type='REVIEW' AND previous.status='completed'
    AND previous.session_id=${alias}.resume_session_id AND previous.session_id=${alias}.session_id
    AND previous.definition_snapshot->'session_binding'->>'key'=${alias}.definition_snapshot->'session_binding'->>'key'
    AND ((previous.checkpoint_revision_id,previous.git_operation_id)=(${alias}.checkpoint_revision_id,${alias}.git_operation_id)
      OR (${alias}.definition_snapshot->'session_binding'->>'mode' IN ('milestone','product_version','project')
        AND EXISTS (SELECT 1 FROM public.checkpoint_acceptances accepted WHERE accepted.git_operation_id=previous.git_operation_id
          AND previous.checkpoint_revision_id::text=${alias}.definition_snapshot->'session_binding'->>'source_revision'
          AND previous.review_binding->>'candidate'=${alias}.definition_snapshot->'session_binding'->>'accepted_candidate'
          AND accepted.state='completed' AND previous.review_binding->>'candidate'=accepted.candidate_head || ':' || accepted.candidate_tree)))
    AND (previous.project_id,previous.workspace_id,previous.assigned_agent_id)
      = (${alias}.project_id,${alias}.workspace_id,${alias}.assigned_agent_id)))`;

// Callers serialize workflow changes through the project/job lock. Lock the
// operation itself too, since its ID alone says nothing about a changed base.
export async function validDevelopmentBinding(client: Client, job: string, lock = true, provisional = false) {
  const { rows: [j] } = await client.query(
    `SELECT j.executor, to_jsonb(j)->'ai_profile'->>'provider' AS provider, j.job_type, j.parent_job_id, j.project_id, j.workspace_id, j.working_directory, j.model, j.reasoning_effort, j.resume_session_id,
       to_jsonb(j)->'ai_profile'->>'strategy' AS strategy, j.definition_snapshot AS snapshot, g.base_commit, g.revision_id,
       g.id AS operation, j.status='queued' AND j.launch_id IS NULL AS pending, to_jsonb(p)->'session_modes'->(j.job_type) AS preference,
       CASE WHEN j.job_type='CODE' THEN to_jsonb(w)->>'code_profile' ELSE to_jsonb(w)->>'review_profile' END AS current_profile,
       to_jsonb(j)->>'codex_profile' AS profile, to_jsonb(j)->'auto_review' AS receipt,
       (j.definition_snapshot->'plan_release' = to_jsonb(r)->'plan_release'
        AND j.definition_snapshot->'development_plan' = to_jsonb(r)->'development_plan') AS matches_plan,
       to_jsonb(r)->>'plan_release' IS NOT NULL AS planned
     FROM public.jobs j JOIN public.git_operations g ON g.id=j.git_operation_id
       AND (g.project_id,g.revision_id,g.workspace_id,g.agent_id) =
           (j.project_id,j.checkpoint_revision_id,j.workspace_id,j.assigned_agent_id)
     JOIN public.projects p ON p.id=j.project_id JOIN public.workspaces w ON w.id=j.workspace_id
     JOIN public.checkpoint_revisions r ON r.id=g.revision_id
     WHERE j.id=$1 AND g.status='succeeded' ${lock ? 'FOR SHARE OF g' : ''}`, [job]);
  if (!j?.snapshot || typeof j.snapshot !== 'object' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(j.base_commit)) return false;
  const s = j.snapshot;
  if (j.planned && (!j.matches_plan ||
      (j.pending && j.job_type === 'CODE' && !j.parent_job_id && j.current_profile !== s.plan_release.code_profile))) return false;
  if (j.pending && ['development-review', 'administrative-review', 'development-db'].includes(j.profile ?? '') && j.current_profile !== j.profile) return false;
  if (j.pending && s.session_binding?.key && (j.preference?.mode !== s.session_binding.mode ||
      j.preference.generation !== s.session_binding.generation || j.current_profile !== j.profile)) return false;
  if (j.pending && s.session_binding?.scope) {
    const current = await codeWorktree(client, j.project_id, j.revision_id, j.workspace_id);
    if (!current || current.id !== j.operation || current.worktree !== j.working_directory ||
        current.product_version_id !== s.session_binding.product_version_id || current.milestone_id !== s.session_binding.milestone_id ||
        sessionScope(s.session_binding.mode, j.project_id, current) !== s.session_binding.scope) return false;
  }
  if (j.job_type === 'REVIEW') {
    if (s.plan_release?.fixes) return false;
    if (!('review_environment' in s || 'review_snapshot' in s || 'review_base' in s))
      return !(await client.query('SELECT 1 FROM public.schema_migrations WHERE version=28')).rowCount;
    return s.review_environment === 1 && s.review_base === j.base_commit && s.review_snapshot?.revision === j.revision_id;
  }
  if (s.code_base !== j.base_commit || s.code_revision !== j.revision_id ||
      (j.receipt && j.receipt.base !== j.base_commit)) return false;
  const correction = 'expected_candidate' in s || 'source_review' in s;
  if (s.plan_release?.package_execution === 1) {
    const pkg = s.package_execution;
    if (!j.matches_plan || !pkg || correction || j.resume_session_id || s.session_binding?.mode !== 'job' ||
        j.profile !== s.plan_release.code_profile || j.current_profile !== j.profile ||
        pkg.plan_hash !== s.plan_release.plan_hash || !Number.isSafeInteger(pkg.order)) return false;
    const profile = s.plan_release.package_profiles[pkg.order - 1];
    if (j.executor !== (profile?.executor ?? 'codex') || j.provider !== (profile?.provider ?? null) || profile?.id !== pkg.id || profile.model !== j.model || profile.reasoning_effort !== j.reasoning_effort ||
        profile.strategy !== j.strategy || s.development_plan.work_packages[pkg.order - 1]?.id !== pkg.id) return false;
    const testIds = s.development_plan.core_tests.filter((test: { work_package_id?: string }) =>
      test.work_package_id === undefined || test.work_package_id === pkg.id).map((test: { id: string }) => test.id);
    if (JSON.stringify(testIds) !== JSON.stringify(pkg.core_test_ids)) return false;
    const current = await codeWorktree(client, j.project_id, j.revision_id, j.workspace_id, false, provisional);
    if (!current || current.id !== j.operation || current.worktree !== j.working_directory) return false;
    if (s.plan_release.fixes && (await activeFixesBasis(client, j.project_id, s.checkpoint_id, j.revision_id,
      s.plan_release.fixes, provisional))?.approval?.released !== j.operation) return false;
    if (j.receipt?.invalidated_by) return false;
    const regressionIds = s.package_regression_tests?.map((test: { id: string }) => test.id);
    if (!isDeepStrictEqual(regressionIds, pkg.regression_ids)) return false;
    if (!j.parent_job_id && pkg.order === 1 && !pkg.correction && !pkg.recheck_job) {
      const review = s.plan_release.fixes?.review;
      return pkg.source_job === (review?.job ?? null) && pkg.input_candidate === (review?.candidate ?? null);
    }
    if (!pkg.source_job) return false;
    const related = async (id: string) => (await client.query(
      `SELECT id, parent_job_id, status, to_jsonb(j)->'auto_review' AS receipt,
        definition_snapshot->'package_execution' AS binding FROM public.jobs j
       WHERE id=$1 AND id<>$2 AND git_operation_id=$3 AND project_id=$4 AND checkpoint_revision_id=$5 AND workspace_id=$6
         AND assigned_agent_id=$7 AND working_directory=$8 AND job_type='CODE' AND finished_at IS NOT NULL
         AND definition_snapshot->'package_execution'->>'plan_hash'=$9`,
      [id, job, j.operation, j.project_id, j.revision_id, j.workspace_id, current.agent_id, j.working_directory, pkg.plan_hash])).rows[0];
    const source = await related(pkg.source_job);
    if (!source) return false;
    const predecessor = (row: typeof source) => row?.status === 'completed' && row.receipt?.verified === true &&
      !row.receipt.invalidated_by && row.binding.order === pkg.order - 1;
    const samePackageParent = (row: typeof source) => row?.binding.id === pkg.id && row.binding.order === pkg.order &&
      j.parent_job_id === (row.parent_job_id ?? row.id);
    if (pkg.correction) {
      const { request, tip_job, predecessor_job } = pkg.correction;
      if (pkg.recheck_job || request.source_job !== source.id || !samePackageParent(source) ||
          source.receipt?.invalidated_by !== job || (pkg.order === 1
            ? predecessor_job !== null : !predecessor_job || !predecessor(await related(predecessor_job)))) return false;
      const tip = tip_job === source.id ? source : await related(tip_job);
      if (!tip || tip.receipt?.invalidated_by !== job || tip.binding.order < pkg.order) return false;
      const observed = tip.receipt?.output_candidate ?? tip.binding.input_candidate;
      return pkg.input_candidate === (request.recovery_candidate ?? observed) &&
        (pkg.order === 1 || pkg.input_candidate === observed);
    }
    if (pkg.recheck_job) {
      const stale = await related(pkg.recheck_job);
      if (!stale?.receipt?.invalidated_by || !samePackageParent(stale)) return false;
    } else if (j.parent_job_id) {
      // Preserve direct children already queued by the sequential package release.
      return samePackageParent(source) && !source.receipt?.invalidated_by &&
        pkg.input_candidate === (source.receipt?.output_candidate ?? source.binding.input_candidate) &&
        (source.status === 'failed' || source.status === 'cancelled' || source.receipt?.state === 'blocked');
    }
    return predecessor(source) && pkg.input_candidate === source.receipt.output_candidate;

  }
  if ('package_execution' in s) return false;
  if (!j.parent_job_id) return !correction;
  const parent = await client.query(
    `SELECT 1 FROM public.jobs WHERE id=$1 AND git_operation_id=$2 AND job_type='CODE'
       AND parent_job_id IS NULL AND finished_at IS NOT NULL AND definition_snapshot->>'code_base'=$3
       AND definition_snapshot->>'code_revision'=$4 ${lock ? 'FOR SHARE' : ''}`,
    [j.parent_job_id, j.operation, j.base_commit, j.revision_id]);
  if (!parent.rowCount) return false;
  if (!(await client.query('SELECT 1 FROM public.schema_migrations WHERE version=35')).rowCount) return !correction;
  // Look up the unique reverse link even when both correction fields are missing.
  const { rows: [source] } = await client.query(
    `SELECT r.id, r.definition_snapshot AS snapshot, r.review_binding AS observation, r.retry_decision AS decision,
       r.status='completed' AND r.job_type='REVIEW' AND ${ownReviewSession('r')} AND r.result IS NOT NULL
       AND EXISTS (SELECT 1 FROM public.checkpoint_acceptances a WHERE a.git_operation_id=c.git_operation_id
         AND a.id::text=r.review_binding->>'id' AND a.base_commit=r.definition_snapshot->>'review_base')
       AND (r.git_operation_id,r.project_id,r.checkpoint_revision_id,r.workspace_id,r.assigned_agent_id,r.working_directory)
         = (c.git_operation_id,c.project_id,c.checkpoint_revision_id,c.workspace_id,c.assigned_agent_id,c.working_directory)
       AS matches
     FROM public.jobs r JOIN public.jobs c ON c.id=$1
     WHERE r.retry_decision ? 'child' AND r.retry_decision->>'child'=c.id::text ${lock ? 'FOR SHARE OF r' : ''}`, [job]);
  if (!source) return !correction;
  const candidate = s.expected_candidate;
  return source.matches && source.id === s.source_review && source.snapshot?.review_environment === 1 &&
    source.snapshot.review_snapshot?.revision === j.revision_id && source.snapshot.review_base === j.base_commit &&
    source.decision.base === j.base_commit && source.decision.state === 'queued' &&
    Number.isSafeInteger(source.observation?.attempt) && source.observation.attempt > 0 &&
    source.decision.check === source.observation?.id && source.decision.review_attempt === source.observation?.attempt &&
    j.receipt?.capture === true && source.decision.binding === j.receipt.binding && source.decision.candidate === candidate &&
    source.observation?.candidate === candidate && (source.snapshot.expected_candidate ?? candidate) === candidate &&
    typeof candidate === 'string' && candidate.length === j.base_commit.length * 2 + 1 &&
    /^(?:[a-f0-9]{40}:[a-f0-9]{40}|[a-f0-9]{64}:[a-f0-9]{64})$/.test(candidate);
}

export function sessionScope(mode: string, project: string, proof: NonNullable<Awaited<ReturnType<typeof codeWorktree>>>) {
  switch (mode) {
    case 'project': return project;
    case 'product_version': return proof.product_version_id;
    case 'milestone': return proof.milestone_id;
    default: return proof.revision_id;
  }
}

// A reset, failed run or intervening assignment ends the chain. Never search
// past the last same-role job for an older matching thread.
export async function checkpointSession(client: Client, project: string, role: string,
  proof: NonNullable<Awaited<ReturnType<typeof codeWorktree>>>, binding: { mode: string; scope: string; key: string },
  freshReason: string | null, requested: string | null) {
  const { mode, scope, key } = binding;
  const { revision_id: revision, product_version_id: version } = proof;
  const { rows: [last] } = await client.query<{
    id: string; revision: string; operation: string; accepted: string | null; status: string; session_id: string | null; key: string | null; observed: boolean; exclusive: boolean;
  }>(
    `SELECT j.id, j.checkpoint_revision_id AS revision, j.git_operation_id AS operation,
       (SELECT a.candidate_head || ':' || a.candidate_tree FROM public.checkpoint_acceptances a
        WHERE a.git_operation_id=j.git_operation_id AND a.state='completed'
          AND (j.job_type='CODE' OR j.review_binding->>'candidate'=a.candidate_head || ':' || a.candidate_tree)) AS accepted,
       j.status, j.session_id, j.definition_snapshot->'session_binding'->>'key' AS key,
       (j.job_type='CODE' OR j.review_binding->>'candidate' IS NOT NULL) AS observed,
       NOT EXISTS (SELECT 1 FROM public.jobs other WHERE other.assigned_agent_id=j.assigned_agent_id
         AND other.session_id=j.session_id AND NOT COALESCE((to_jsonb(other)->>'imported_history')::boolean,false) AND (other.project_id<>j.project_id OR
           other.job_type<>j.job_type
           OR other.definition_snapshot->'session_binding'->>'key' IS DISTINCT FROM $4)) AS exclusive
     FROM public.jobs j JOIN public.checkpoint_revisions r ON r.id=j.checkpoint_revision_id
       JOIN public.checkpoint_versions cv ON cv.id=r.checkpoint_version_id JOIN public.checkpoints c ON c.id=cv.checkpoint_id
     WHERE j.project_id=$1 AND j.job_type=$3 AND NOT COALESCE((to_jsonb(j)->>'imported_history')::boolean,false) AND CASE $5
       WHEN 'project' THEN true WHEN 'product_version' THEN cv.project_version_id=$6::uuid
       WHEN 'milestone' THEN c.milestone_id=$6::uuid AND cv.project_version_id=$7::uuid
       ELSE j.checkpoint_revision_id=$2::uuid END
     ORDER BY j.created_at DESC,j.id DESC LIMIT 1`, [project, revision, role, key, mode, scope, version]);
  let reason: string | null = null;
  if (freshReason) reason = freshReason;
  else if (!last) reason = 'First job for this role and lifetime';
  else if (last.key !== key) reason = 'Session settings or assignment changed';
  else if (last.revision !== revision && !last.accepted) reason = 'Previous revision has no accepted candidate for handoff';
  else if (last.revision === revision && last.operation !== proof.id) reason = 'Revision worktree assignment changed';
  else if (last.status !== 'completed' || !last.session_id || !last.observed || !last.exclusive)
    reason = 'Previous job has no eligible session';
  const resume = reason ? null : last.session_id;
  if (requested && requested !== resume) throw new ProjectError(409, 'Selected session does not match the current role binding.');
  return { resume, binding: { mode, key, ...(mode !== 'checkpoint' && { scope, product_version_id: version, milestone_id: proof.milestone_id }),
    ...(resume && last.revision !== revision && { source_revision: last.revision, accepted_candidate: last.accepted }), source_job: reason ? null : last.id, reason } };
}
