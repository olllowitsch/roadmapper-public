import type { Client } from 'pg';
import { insertConcept, readDefinition } from './roadmap.js';
import { maxRoadmapNumber } from './roadmap-number.js';

export { fixesVersionSql } from './roadmap-version.js';

// A blocked receipt stays historical even while its successor is still queued.
export const currentAggregateSql = `NOT EXISTS (SELECT FROM public.jobs successor
  WHERE successor.definition_snapshot ? 'milestone_review_order'
    AND successor.definition_snapshot->'milestone_review_order'->>'run'=j.definition_snapshot->'milestone_review_order'->>'run'
    AND successor.definition_snapshot->>'milestone_retry_of'=j.id::text)`;

type Evidence = {
  source: 'checkpoint' | 'milestone';
  reference: Record<string, unknown>;
  identity: Record<string, unknown>;
  candidate: string;
  findings: { original: { severity: string; cause: string }; evidence: unknown }[];
};
export type FixesReview = { job: string; run: string; candidate: string; snapshot_hash: string };
export type FixesFinding = Omit<Evidence['findings'][number], 'original'> & {
  id: string; run_id: string; review_job_id: string; source: Evidence['source'];
  reference: Evidence['reference']; candidate: string; severity: string;
  original: Evidence['findings'][number]['original']; status: 'open';
};

// Both report handlers hold the project lock and verify their respective job and candidate
// before calling this function. The frozen run is the authorization to collect.
export async function collectMilestoneFixes(client: Client, run: string, milestone: string, job: string, evidence: Evidence) {
  const findings = evidence.findings.filter(({ original }) => original.severity !== 'critical');
  if (!findings.length ||
      !(await client.query('SELECT 1 FROM public.schema_migrations WHERE version=58')).rowCount) return;

  const { rows: [scope] } = await client.query<{ project: string; version: string; fixes: string | null }>(
    `SELECT p.id AS project, pv.id AS version, fixes.id AS fixes
     FROM public.development_runs r JOIN public.projects p ON p.id=r.project_id
     JOIN public.milestones m ON m.project_id=p.id AND m.id=$2
     JOIN public.project_versions pv ON pv.project_id=p.id AND pv.id::text=r.scope->>'version'
     JOIN public.jobs j ON j.project_id=p.id AND j.id=$3 AND j.job_type='REVIEW' AND NOT j.imported_history
     LEFT JOIN public.checkpoints fixes ON fixes.milestone_id=m.id AND fixes.fixes_product_version_id=pv.id
     WHERE r.id=$1 AND r.scope @> '{"milestone_mode":true}'
       AND (coalesce(m.review_policy,p.review_policy)='milestone' OR r.scope->'workflow'->>'milestone'=m.id::text) AND NOT p.readonly AND NOT p.archived AND pv.released_at IS NULL
       AND CASE WHEN $4='milestone' THEN j.definition_snapshot->'milestone_review_order'->>'run'=r.id::text
       ELSE EXISTS (SELECT 1 FROM public.development_run_operations o
         JOIN public.checkpoint_revisions rev ON rev.id=j.checkpoint_revision_id
         JOIN public.checkpoint_versions cv ON cv.id=rev.checkpoint_version_id AND cv.project_version_id=pv.id
         JOIN public.checkpoints c ON c.id=cv.checkpoint_id AND c.milestone_id=m.id
         WHERE o.run_id=r.id AND o.operation_id=j.git_operation_id AND o.invalidated_at IS NULL) END`,
    [run, milestone, job, evidence.source]);
  if (!scope) return;

  let fixes = scope.fixes;
  if (!fixes) {
    // Prefer a number after the regular roadmap. If the integer ceiling is already
    // occupied, use a gap. Roadmap presentation orders collection concepts last.
    const { rows: [{ number }] } = await client.query<{ number: number }>(
      `WITH occupied AS (SELECT number FROM public.checkpoints WHERE milestone_id=$1)
       SELECT coalesce(
         (SELECT max(number)+1 FROM occupied WHERE (SELECT max(number) FROM occupied)<$2),
         (SELECT max(slot.number) FROM (
           SELECT number-1 AS number FROM occupied WHERE number>1
         ) slot WHERE NOT EXISTS (SELECT 1 FROM occupied WHERE occupied.number=slot.number)),
         1) AS number`, [milestone, maxRoadmapNumber]);
    fixes = (await insertConcept(client, scope.project, milestone, number, 'Fixes', readDefinition({
      goal: 'Collect open review findings for this milestone and product version.',
      scope: 'Preserve the original findings and their verified candidate references for consolidation.',
      out_of_scope: 'Correction planning, implementation and release.',
    }), scope.version)).id;
    await client.query('UPDATE public.checkpoints SET fixes_product_version_id=$2 WHERE id=$1', [fixes, scope.version]);
  }
  await client.query(
    `INSERT INTO public.milestone_fixes_findings
       (fixes_checkpoint_id,id,run_id,review_job_id,source,reference,candidate,severity,original,evidence)
     SELECT $1,'FX-'||encode(sha256(convert_to(jsonb_build_array($4::text,$6::text,$7::jsonb,item->'original')::text,'UTF8')),'hex'),
       $2,$3,$4,$5,$6,item->'original'->>'severity',item->'original',item->'evidence'
     FROM jsonb_array_elements($8::jsonb) item
     ON CONFLICT (fixes_checkpoint_id,id) DO NOTHING`,
    [fixes, run, job, evidence.source, evidence.reference, evidence.candidate, evidence.identity, JSON.stringify(findings)]);
}

export async function readMilestoneFixes(client: Client, checkpoint: string, milestone: string, version: string) {
  const { rows: [state] } = await client.query<{
    last_regular: string | null;
    review: FixesReview | null;
    approval: import('./fixes-consolidation.js').FixesApproval | null;
    proposal: { job: string; status: string; review_job: string; basis_hash: string } | null;
  }>(
    `WITH regular AS (
       SELECT c.id, c.number, (SELECT r.id FROM public.checkpoint_revisions r WHERE r.checkpoint_version_id=cv.id
         ORDER BY r.revision_number DESC LIMIT 1) AS revision
       FROM public.checkpoint_versions cv JOIN public.checkpoints c ON c.id=cv.checkpoint_id
       WHERE cv.project_version_id=$2 AND c.milestone_id=$1 AND c.fixes_product_version_id IS NULL
     ), current_order AS (
       SELECT jsonb_agg(revision ORDER BY number) AS revisions FROM regular
     )
     SELECT (SELECT id FROM regular ORDER BY number DESC LIMIT 1) AS last_regular, (
       SELECT jsonb_build_object('job',j.id,'run',run.id,'candidate',result.value->>'candidate',
         'snapshot_hash',result.value->>'snapshot_hash')
       FROM public.development_runs run JOIN public.jobs j
         ON j.project_id=run.project_id AND j.definition_snapshot->'milestone_review_order'->>'run'=run.id::text
       CROSS JOIN current_order
       CROSS JOIN LATERAL (SELECT j.review_binding->'milestone_result' AS value) result
       WHERE run.scope->>'version'=$2::uuid::text
         AND run.scope->'milestone_review_order'->'order'->>'milestone'=$1::uuid::text
         AND run.scope @> '{"milestone_mode":true}'
         AND run.batch_state IN ('review','integration') AND run.state IN ('paused','stopped')
         AND NOT (j.definition_snapshot ? 'milestone_repeat') AND ${currentAggregateSql}
         AND j.job_type='REVIEW' AND j.status='completed' AND j.cancel_requested_at IS NULL AND NOT j.imported_history
         AND result.value->>'status' IN ('verified','failed')
         AND jsonb_path_query_array(run.scope->'milestone_review_order'->'order'->'checkpoints', '$[*].revision')=CASE WHEN run.scope ? 'workflow' THEN
           (SELECT jsonb_agg(revision ORDER BY number) FROM regular WHERE id::text IN
             (SELECT item->>'checkpoint' FROM jsonb_array_elements(run.scope->'targets') item))
           ELSE current_order.revisions END
       ORDER BY run.created_at DESC, run.id DESC LIMIT 1
     ) AS review, (
       SELECT event.value->'fixes' FROM public.development_runs run
       CROSS JOIN LATERAL jsonb_array_elements(run.batch_audit) WITH ORDINALITY AS event(value, position)
       WHERE run.scope->>'version'=$2::uuid::text AND event.value->'fixes'->>'checkpoint'=$3::uuid::text
       ORDER BY run.created_at DESC, run.id DESC, event.position DESC LIMIT 1
     ) AS approval, (
       SELECT jsonb_build_object('job',j.id,'status',j.status,'review_job',j.context_snapshot->0->'fixes_request'->'review'->>'job',
         'basis_hash',j.context_snapshot->0->'fixes_request'->>'basis_hash')
       FROM public.jobs j JOIN public.checkpoint_revisions r ON r.id=j.checkpoint_revision_id
       JOIN public.checkpoint_versions cv ON cv.id=r.checkpoint_version_id AND cv.project_version_id=$2
       WHERE cv.checkpoint_id=$3 AND j.job_type='HELPER' AND j.context_snapshot->0 ? 'fixes_request' AND NOT j.imported_history
       ORDER BY j.created_at DESC,j.id DESC LIMIT 1
     ) AS proposal`, [milestone, version, checkpoint]);
  const { rows: findings } = await client.query<FixesFinding>(
    `SELECT id,run_id,review_job_id,source,reference,candidate,severity,original,evidence,status
     FROM public.milestone_fixes_findings WHERE fixes_checkpoint_id=$1 ORDER BY created_at,id`, [checkpoint]);
  return { ...state, ready: Boolean(state.review), findings };
}
