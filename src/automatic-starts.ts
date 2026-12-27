import { packageReleaseEnabled } from './code-packages.js';
import { checkRunOperation, recordRunFailure, pauseForProvider } from './development-runs.js';
import { ProviderPause } from './provider-policy.js';
import { enforceReserve } from './quota.js';
import type { Client } from 'pg';
import { createHash, randomUUID } from 'node:crypto';
import { codeWorktree, definitionSnapshotSql, roleProfilesSql, validDevelopmentBinding } from './code-jobs.js';
import { jobAction } from './jobs.js';
import { ProjectError, requireWritableProject, type Project } from './projects.js';
import { checkReviewCandidate } from './roadmap.js';
import { readAcceptance } from './acceptance.js';
import { requireNoRelease } from './product-releases.js';

// An explicit release includes CODE. AutoRelease and REVIEW follow the project switch.
export async function automaticStarts(client: Client, _project: string) {
  return hasAutomaticSchema(client);
}

export async function hasAutomaticSchema(client: Client) {
  return Boolean((await client.query('SELECT 1 FROM public.schema_migrations WHERE version=32')).rowCount);
}

type Assignment = {
  role_profiles?: unknown[]; definition_snapshot: Record<string, unknown>; code_profile: string | null; review_profile: string | null;
};

export function startBinding(proof: Assignment, review: boolean) {
  // PostgreSQL returns the definition as canonical jsonb in both reads.
  // Preserve the digest of historical orders without explicit routing.
  const approval = proof.role_profiles?.[2];
  const roles = proof.role_profiles?.slice(review ? 1 : 0, approval ? 3 : 2) ?? [];
  const bound = approval || roles.some(value => value && typeof value === 'object' && 'executor' in value);
  return createHash('sha256').update(JSON.stringify([
    proof.definition_snapshot, review ? null : proof.code_profile, proof.review_profile, ...(bound ? [roles] : []),
  ])).digest('hex');
}

export async function releaseDecision(client: Client, project: string, revision: string, workspace: string) {
  const { rows: [proof] } = await client.query<Assignment>(
    `SELECT ${roleProfilesSql} AS role_profiles, ${definitionSnapshotSql} AS definition_snapshot, w.code_profile, w.review_profile
     FROM public.checkpoint_revisions r
     JOIN public.checkpoint_versions cv ON cv.id=r.checkpoint_version_id
     JOIN public.project_versions pv ON pv.id=cv.project_version_id AND pv.project_id=$1
     JOIN public.checkpoints c ON c.id=cv.checkpoint_id
     JOIN public.milestones m ON m.id=c.milestone_id AND m.project_id=$1
     JOIN public.workspaces w ON w.project_id=$1 AND w.id=$3 AND w.primary_workspace
     WHERE r.id=$2`, [project, revision, workspace]);
  if (!proof) throw new ProjectError(409, 'Release assignment changed.');
  return { state: 'armed', binding: startBinding(proof, false) };
}

type Source = {
  binding: string; output?: string;
  project_id: string; revision_id: string; workspace_id: string; agent_id: string; git_id: string;
};

// All callers hold the project lock. Keep a valid upstream receipt even when
// creating the successor fails. Connection loss rolls back the entire report.
async function transition(client: Client, source: Source, code: string | null,
  run: (project: Project) => Promise<object>) {
  const { rows: [project] } = await client.query('SELECT * FROM public.projects WHERE id=$1 FOR UPDATE', [source.project_id]);
  const quotaStop = !project.readonly && !project.archived && await enforceReserve(client, project);
  const bounded = await checkRunOperation(client, source.git_id);
  await client.query('SAVEPOINT automatic_start');
  let result;
  try {
    requireWritableProject(project);
    if (bounded?.problem) throw new ProjectError(409, bounded.problem);
    const capture = code !== null && 'automatic_code_retries' in project;
    const packages = !code && await packageReleaseEnabled(client, source.revision_id);
    if (!code && quotaStop && !packages) throw new ProjectError(409, quotaStop);
    if (code && !await validDevelopmentBinding(client, code)) {
      result = { state: 'blocked', detail: 'Missing or changed Git base or source REVIEW. Check the original assignment.' };
    } else if (capture && !source.output) {
      result = { state: 'blocked', detail: 'Missing CODE candidate evidence. Check files and review manually.' };
    } else if (code && project.auto_workflow === false) {
      const row = await readAcceptance(client, source.revision_id, source.git_id);
      result = { state: 'blocked', detail: quotaStop || 'Auto-Workflow disabled after CODE.',
        ...(capture && { resume: randomUUID(), paused_attempt: row?.attempt ?? null,
          paused_check: row?.id ?? null, paused_state: row?.state ?? null, candidate: source.output }) };
    } else {
      if (!code && project.auto_workflow === false) {
        // Automation may have been disabled while Git prepared the successor.
        const automatic = await client.query(
          `SELECT 1 FROM public.checkpoint_acceptances a
           JOIN public.git_operations g ON g.id=a.git_operation_id
           WHERE g.project_id=$1 AND a.release_result->>'operation'=$2`, [source.project_id, source.git_id]);
        if (automatic.rowCount) throw new ProjectError(409, 'Auto-Workflow disabled. Start CODE manually.');
      }
      await requireNoRelease(client, source.project_id);
      const proof = await codeWorktree(client, source.project_id, source.revision_id, source.workspace_id, true);
      if (!proof || proof.id !== source.git_id || proof.agent_id !== source.agent_id) {
        throw new ProjectError(409, 'Check the active revision, primary workspace and enabled agent.');
      }
      if (source.binding !== startBinding(proof, Boolean(code && !capture))) {
        throw new ProjectError(409, 'Definition or execution profile changed. Verify the assignment before starting manually.');
      }
      result = await run(project);
    }
  } catch (error) {
    await client.query('ROLLBACK TO SAVEPOINT automatic_start');
    const waiting = error instanceof ProviderPause && bounded && !bounded.problem &&
      await pauseForProvider(client, bounded.run, error.message);
    result = { state: 'blocked', ...(waiting && { provider_wait: bounded.run.id }),
      detail: error instanceof ProjectError ? error.message :
      'Automatic start failed. Check the service and job history before starting manually.' };
  }
  await client.query('RELEASE SAVEPOINT automatic_start');
  // Preserve the original binding and inspection attempt in the receipt.
  await client.query(code ? 'UPDATE public.jobs SET auto_review=auto_review || $2::jsonb WHERE id=$1'
    : 'UPDATE public.git_operations SET auto_code=auto_code || $2::jsonb WHERE id=$1', [code ?? source.git_id, result]);
  if ('state' in result && result.state === 'blocked' && !('provider_wait' in result))
    await recordRunFailure(client, source.git_id);
}

// Resume only the transition that failed before insertion. Keep its original
// binding, re-inspect any CODE candidate and never redeliver an existing job.
export async function resumeProviderWait(client: Client, operation: string, run: string) {
  const code = await client.query(`UPDATE public.git_operations g SET auto_code=
      (auto_code - 'provider_wait' - 'detail') || jsonb_build_object('state','armed','previous_wait',auto_code->'detail')
    WHERE id=$1 AND status='succeeded' AND auto_code->>'provider_wait'=$2 AND auto_code->>'state'='blocked'
      AND NOT EXISTS (SELECT 1 FROM public.jobs WHERE git_operation_id=g.id AND job_type IN ('CODE','REVIEW'))`,
    [operation, run]);
  if (code.rowCount) return afterPreparation(client, operation);
  const review = await client.query(`UPDATE public.jobs j SET auto_review=
      (auto_review - 'provider_wait' - 'detail') || jsonb_build_object('state','armed','previous_wait',auto_review->'detail')
    FROM public.checkpoint_acceptances a
    WHERE j.git_operation_id=$1 AND j.status='completed' AND j.auto_review->>'provider_wait'=$2
      AND j.auto_review->>'state'='blocked' AND j.auto_review->>'check'=a.id::text
      AND a.git_operation_id=j.git_operation_id AND a.state='ready' AND j.auto_review->>'attempt'=a.attempt::text
      AND j.auto_review->>'output_candidate'=a.candidate_head || ':' || a.candidate_tree
      AND NOT EXISTS (SELECT 1 FROM public.jobs newer WHERE newer.git_operation_id=j.git_operation_id
        AND newer.job_type IN ('CODE','REVIEW') AND (newer.created_at,newer.id)>(j.created_at,j.id))
    RETURNING j.id`, [operation, run]);
  if (review.rowCount !== 1) throw new ProjectError(409, 'Provider wait no longer matches the original assignment.');
  await afterCode(client, review.rows[0].id);
}

async function start(client: Client, source: Source, code: string | null,
  expectedReview?: { id: string; attempt: number; candidate: string }) {
  await transition(client, source, code, async project => {
    const job = await jobAction(project.id, source.revision_id, {
      job_type: code ? 'REVIEW' : 'CODE', workspace_id: source.workspace_id,
      agent_id: source.agent_id, title: code ? 'Independent candidate review' : 'Implement released checkpoint',
      context_ids: [],
    }, false, true, undefined, expectedReview)(client, project);
    return { state: 'queued', job_id: job.id };
  });
}

export async function afterPreparation(client: Client, operation: string) {
  const { rows: [source] } = await client.query<Source>(
    `SELECT project_id, revision_id, workspace_id, agent_id, id AS git_id,
       to_jsonb(g)->'auto_code'->>'binding' AS binding FROM public.git_operations g
     WHERE id=$1 AND status='succeeded' AND to_jsonb(g)->'auto_code'->>'state'='armed'`, [operation]);
  if (source) await start(client, source, null);
}

export async function afterCode(client: Client, code: string) {
  const { rows: [source] } = await client.query<Source>(
    `SELECT project_id, checkpoint_revision_id AS revision_id, workspace_id, assigned_agent_id AS agent_id,
       git_operation_id AS git_id, auto_review->>'binding' AS binding, auto_review->>'output_candidate' AS output FROM public.jobs
     WHERE id=$1 AND status='completed' AND auto_review->>'state'='armed'`, [code]);
  if (!source) return;
  await transition(client, source, code, async () => {
    await checkReviewCandidate(client, source.project_id, source.revision_id, 'before_review');
    const check = await readAcceptance(client, source.revision_id, source.git_id);
    if (check?.state !== 'inspect_queued') throw new ProjectError(409, 'Candidate inspection unavailable.');
    return { state: 'checking', check: check.id, attempt: check.attempt };
  });
}

export async function afterInspection(client: Client, check: string, attempt: number, ready: boolean) {
  if (!await hasAutomaticSchema(client)) return false;
  const { rows: [source] } = await client.query<Source & { id: string; capture: string | null; actual: string }>(
    `SELECT j.id, j.project_id, j.checkpoint_revision_id AS revision_id, j.workspace_id,
       j.assigned_agent_id AS agent_id, j.git_operation_id AS git_id, j.auto_review->>'binding' AS binding,
       j.auto_review->>'output_candidate' AS output, j.auto_review->>'capture' AS capture, a.candidate_head || ':' || a.candidate_tree AS actual
     FROM public.jobs j JOIN public.checkpoint_acceptances a ON a.git_operation_id=j.git_operation_id
     WHERE a.id=$1 AND a.attempt=$2 AND j.status='completed'
       AND j.auto_review->>'state'='checking' AND j.auto_review->>'check'=a.id::text
       AND j.auto_review->>'attempt'=a.attempt::text`,
    [check, attempt]);
  if (!source) return false;
  if (ready && source.actual && (!source.capture || source.output === source.actual)) {
    await start(client, source, source.id, { id: check, attempt, candidate: source.actual });
  } else {
    await client.query('UPDATE public.jobs SET auto_review=auto_review || $2::jsonb WHERE id=$1',
      [source.id, { state: 'blocked', detail: ready ? 'Candidate changed. Review manually.'
        : 'Candidate inspection failed. Check the candidate before manual review.' }]);
  }
  return true;
}
