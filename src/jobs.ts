import { finishMilestoneJob } from './development-runs.js';
import { attachValidationReport, attachValidationSummaries } from './milestone-validation.js';
import { parsePackageCommands, type PackageCommands } from './code-packages.js';
import { checkWorkspaceProbe, type ProbeGate, executionDiagnosticPrefix, isExecutionProblem, storedExecutionProblem, type ExecutionProblem } from './execution-readiness.js';
import { ollamaBlocker } from './ollama.js';
import { fixedProviderIssue, providerIssue } from './provider-policy.js';
import { aiExecutor, capabilities, claudeBlocker, binding as executorBinding, executionBinding, executorError, executorFailures, hasExecutorContract, jobProfile, requireCapability, type Binding, type Matrix } from './executors.js';
import { parseReviewDiagnostics, reviewDiagnosticsWithholdEvidence } from './review-diagnostics.js';
import { sessionContext } from './session-context.js';
import { parseStrictReview, type StrictReviewReport } from './strict-review.js';
import { bindTurnEvidence, parseTurnEvidence } from './turn-evidence.js';
import { enforceReserve, lockWeeklyReserve } from './quota.js';
import { jobTokens, hasUsage, parseUsage, recordUsage, resumeGapSql, type UsageReading } from './usage.js';
import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { type Profiles, hasAI, parseStartResolution, resolveProfile } from './ai-profiles.js';
import { StringDecoder } from 'node:string_decoder';
import { attachJobReviewEvidence } from './review.js';
import { hasIsolatedLifecycle, hasIsolatedTests, testDetails, testOrder } from './isolated-tests.js';
import { isolatedTestStatus } from './codex-profiles.js';
import { hasReleaseSchema, releaseHelperFilter } from './product-releases.js';
import { acceptanceHelperFilter, hasAcceptanceSchema, purgeLateStdout } from './acceptance.js';
import { discardedRevisionSql, hasRevisionRestartSchema } from './checkpoint-git.js';
import type { Client } from 'pg';
import { withDatabase } from './database.js';
import { contextWindow, hasLargePrompts } from './prompt-delivery.js';
import { resultBytes as codexResultLimit, assignmentBytes, contextSnapshotBytes, deliveryEstimate, jsonBytes, legacyPromptBytes, ollamaContextIssue, orderBytes, oversize, promptBytes, textIssue, transportIssue, utf8Bytes } from './prompt-limits.js';
import { assignmentDigest, canonicalJson, helperAssignment } from './assignment-delivery.js';
import { dispatchWait } from './dispatch-eligibility.js';
import { type Project, ProjectError, requireWritableProject, validateId, withLockedProject } from './projects.js';

const outputLimit = 256 * 1024;
const blockLimit = 32 * 1024;
const maxSequence = 2 * outputLimit;
export const codexAssignmentLimit = assignmentBytes;
const storedAssignmentChanged = 'The stored assignment differs from the approved assignment fingerprint. Nothing was queued or delivered.';
const modelConfirmationDiagnostic = Buffer.from(
  'The CLI could not confirm the requested model and reasoning effort. Check the job and agent configuration.');

// Existing clients pass a checkpoint revision. A run is a distinct, explicit
// target and must never fall back to looking up a revision with the same UUID.
export type JobTarget = string | { milestone_run_id: string };
export function jobTarget({ revision_id, milestone_run_id }: { revision_id?: string; milestone_run_id?: string }): JobTarget {
  if ((revision_id === undefined) === (milestone_run_id === undefined))
    throw new ProjectError(400, 'Select exactly one of milestone_run_id and revision_id.');
  return milestone_run_id === undefined ? revision_id! : { milestone_run_id };
}

function targetId(target: JobTarget) {
  if (typeof target === 'string') {
    validateId(target, 'revision');
    return target;
  }
  validateId(target.milestone_run_id, 'milestone run');
  return target.milestone_run_id;
}

function jobScope(target: JobTarget, single = true) {
  const column = typeof target === 'string' ? 'checkpoint_revision_id' : 'milestone_run_id';
  return `project_id = $1 AND ${column} = $2` + (single ? ' AND id = $3' : '');
}

export async function requireJobTarget(client: Client, project: string, target: JobTarget) {
  if (typeof target === 'string') {
    await requireRevision(client, project, target);
    return {};
  }
  const { rows: [scope] } = await client.query(
    'SELECT id AS milestone_run_id, milestone_id, version_id AS project_version_id FROM public.milestone_runs WHERE project_id=$1 AND id=$2',
    [project, target.milestone_run_id]);
  if (!scope) throw new ProjectError(404, 'Milestone run not found in this project.');
  return scope;
}

const jobLinks = `parent_job_id, git_operation_id, assigned_agent_id, session_id, resume_session_id,
  definition_snapshot->'session_binding' AS session_binding, definition_snapshot->'package_execution' AS package_execution,
  CASE WHEN definition_snapshot ? 'package_execution' THEN
    CASE WHEN to_jsonb(j)->'auto_review' ? 'invalidated_by' THEN 'stale' ELSE to_jsonb(j)->'auto_review'->>'state' END END AS package_state,
  to_jsonb(j)->'auto_review'->'decision' AS package_decision`;
const summary = 'id, workspace_id, job_type, executor, title, status, created_at, started_at, finished_at, exit_code, failure, cancel_requested_at';
const resolutionFields = (stored: string) => `model, reasoning_effort, execution_id,
  CASE WHEN executor = 'shell' THEN '{"status":"not_applicable"}'::jsonb
       ELSE COALESCE(${stored}, '{"status":"unknown"}'::jsonb) END AS resolved`;
const observedFields = (stored: string) => `CASE WHEN executor = 'shell' THEN '{"status":"not_applicable"}'::jsonb
       ELSE COALESCE(${stored}, '{"status":"unknown"}'::jsonb) END AS observed`;
const adapterFields = "to_jsonb(j)->'ai_profile'->>'provider' AS provider, to_jsonb(j)->'start_resolution'->>'provider' AS resolved_provider, to_jsonb(j)->'ai_profile'->'version' AS profile_version";
const executorFields = `${adapterFields}, CASE WHEN j.executor='ollama' AND j.status='failed' THEN substring(j.stderr from greatest(length(j.stderr)-1023, 1))
  WHEN j.executor='codex' AND j.status='failed' AND j.exit_code IS NULL THEN substring(j.stderr for 128)
  WHEN j.executor='claude' AND j.status='failed'
  THEN substring(j.stderr for 64) END AS diagnostic`;
function exposedExecutorError(row: Parameters<typeof executorError>[0] & { profile_version: unknown }) {
  const error = executorError(row);
  return row.profile_version === 2 || row.failure === 'codex_model_unavailable' || error?.preflight
    ? { executor_error: error } : {};
}
const jobDetails = () => `${executorFields}, CASE WHEN j.status='queued' AND to_jsonb(j)->'review_binding'->'assignment'->'candidate'='null'::jsonb
  THEN 'Waiting for candidate inspection.'
  ELSE to_jsonb(j)->'review_binding'->>'diagnostic' END AS review_diagnostic, COALESCE((to_jsonb(j)->>'imported_history')::boolean,false) AS imported_history, to_jsonb(j) ? 'session_context' AS supports_context, to_jsonb(j)->'session_context' AS context_reading, to_jsonb(j) -> 'token_usage' AS token_usage, to_jsonb(j) -> 'auto_review' AS auto_review, ${summary}, ${jobLinks}, working_directory, ${resolutionFields("NULLIF(to_jsonb(j)->'start_resolution', 'null'::jsonb)")}, ${observedFields("NULLIF(to_jsonb(j)->'turn_evidence', 'null'::jsonb)")}, stdout_truncated, stderr_truncated,
  ${resumeGapSql("NULLIF(to_jsonb(j)->'token_usage', 'null'::jsonb)")} AS measurement_gap,
  CASE WHEN to_jsonb(j)->'review_binding' ? 'routing' THEN
    to_jsonb(j)->'ai_profile' || jsonb_build_object('routing',to_jsonb(j)->'review_binding'->'routing')
    ELSE to_jsonb(j)->'ai_profile' END AS ai_profile, to_jsonb(j) ->> 'codex_profile' AS codex_profile,
  (to_jsonb(j) ->> 'codex_finished_at')::timestamptz AS codex_finished_at,
  (SELECT name FROM public.workspaces WHERE id = j.workspace_id AND project_id = j.project_id) workspace_name`;

function object(input: unknown, keys: string[]): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(key => !keys.includes(key))) throw new ProjectError(400, 'Invalid job data.');
  return input as Record<string, unknown>;
}

function id(input: unknown, label: 'workspace' | 'revision' | 'job' | 'execution' | 'context document' | 'session'): string {
  if (typeof input !== 'string') throw new ProjectError(400, `Invalid ${label} ID.`);
  validateId(input, label);
  return input.toLowerCase();
}

function jobText(value: unknown, limit: number, label: string): string {
  const issue = textIssue(value, limit, label);
  if (issue) throw new ProjectError(400, issue);
  return value as string;
}

// The order a coherent assignment travels in. The frozen text already holds
// the full definition, context and instruction. Only dispatch evidence and a
// fixed wire prompt accompany it (M160.60 F1/F3).
async function requireRevision(client: Client, project: string, revision: string, forNewJob = false): Promise<void> {
  const discarded = forNewJob && await hasRevisionRestartSchema(client) ? discardedRevisionSql('r.id') : 'false';
  const { rows: [match] } = await client.query<{ discarded: boolean; released_at: Date | null }>(
    `SELECT ${discarded} AS discarded, pv.released_at FROM public.checkpoint_revisions r
     JOIN public.checkpoint_versions v ON v.id = r.checkpoint_version_id
     JOIN public.project_versions pv ON pv.id = v.project_version_id AND pv.project_id = $1
     JOIN public.checkpoints c ON c.id = v.checkpoint_id
     JOIN public.milestones m ON m.id = c.milestone_id AND m.project_id = $1
     WHERE r.id = $2`, [project, revision]);
  if (!match) throw new ProjectError(404, 'Checkpoint revision not found.');
  if (forNewJob && match.released_at) throw new ProjectError(409, 'Jobs cannot be added to a published revision.');
  if (match.discarded) throw new ProjectError(409, 'Jobs cannot be added to a discarded revision.');
}

export function enqueueJob(project: string, revision: string, input: unknown): Promise<unknown> {
  return withLockedProject(project, jobAction(project, revision, input, false));
}

export function previewJob(project: string, revision: string, input: unknown): Promise<unknown> {
  return withLockedProject(project, jobAction(project, revision, input, true));
}


function jobAction(project:string,revision:string,input:unknown,preview:boolean) {
  validateId(project,'project');
  validateId(revision,'revision');
  const fields=object(input,['workspace_id','job_type','executor','provider','title','prompt','model','reasoning_effort','preview_hash','agent_id','context_ids']);
  const {executor:requested,job_type:type,context_ids:contextIds}=fields;
  const shell=requested==='shell';
  if (type!=='HELPER' || (!shell && !aiExecutor.safeParse(requested).success))
    throw new ProjectError(400,'Start development jobs from the milestone. Choose an AI or Shell HELPER here.');
  if (shell && [fields.provider,fields.model,fields.reasoning_effort,contextIds,fields.agent_id].some(v=>v!==undefined))
    throw new ProjectError(400,'Provider, model, reasoning and context require an AI executor.');
  if (fields.preview_hash !== undefined && (typeof fields.preview_hash !== 'string' || !/^[a-f0-9]{64}$/.test(fields.preview_hash)))
    throw new ProjectError(409, 'Assignment changed. Preview again before starting.');
  if (contextIds !== undefined && (!Array.isArray(contextIds) || contextIds.length > 32)) {
    throw new ProjectError(400, 'Select up to 32 context documents.');
  }
  const selected = [...new Set((contextIds ?? []).map((value: unknown) => id(value, 'context document')))];
  const workspace = id(fields.workspace_id, 'workspace');
  const title = jobText(fields.title, 200, 'job title').trim();
  return async (client: Client, state: Project & { ai_profiles?: Profiles | null }) => {
    requireWritableProject(state);
    await requireRevision(client, project, revision, true);
    const enabled = !shell && await hasAI(client);
    // Schema 061 stores prompts up to the technical maximum; older schemas keep 8 KiB.
    const promptLimit = await hasLargePrompts(client) ? promptBytes : legacyPromptBytes;
    const checkpoint = state.ai_profiles?.checkpoints?.[revision.toLowerCase()];
    const profiles = { ...state.ai_profiles, ...checkpoint };
    const defaults = resolveProfile(profiles, type, shell ? {} : fields);
    const executor = shell ? 'shell' : defaults.executor;
    const modern = enabled && await hasExecutorContract(client);
    if (!modern && (defaults.executor !== 'codex' || defaults.provider !== null || fields.provider !== undefined))
      throw new ProjectError(409, 'Executor selection requires migration 060.');
    const legacyAI=defaults;
    const legacyPrompt=()=>jobText(fields.prompt,promptLimit,shell?'shell script':'AI prompt');
    if (fields.agent_id !== undefined && (typeof fields.agent_id !== 'string' || !(await client.query(
      'SELECT 1 FROM public.workspaces WHERE project_id=$1 AND id=$2 AND agent_id::text=$3',
      [project, workspace, fields.agent_id])).rowCount)) throw new ProjectError(409, 'Agent changed. Reopen the job form.');
    const documents = selected.length ? (await client.query(
      'SELECT id, name, content, updated_at FROM public.project_contexts WHERE project_id = $1 AND id = ANY($2::uuid[]) ORDER BY name, id',
      [project, selected])).rows : [];
    if (documents.length !== selected.length) throw new ProjectError(404, 'Project context document not found.');
    const snapshot = !shell ? JSON.stringify(documents) : null;
    if (snapshot && utf8Bytes(snapshot) > contextSnapshotBytes) {
      throw new ProjectError(400, oversize('The selected project context', utf8Bytes(snapshot), contextSnapshotBytes, 'JSON'));
    }
    const { rows: [w] } = await client.query<{ agent_id: string; working_directory: string }>(
      'SELECT agent_id, working_directory FROM public.workspaces WHERE project_id=$1 AND id=$2', [project, workspace]);
    if (!w) throw new ProjectError(404, 'Workspace not found.');
    if (modern) {
      await requireCapability(client, w.agent_id, legacyAI, { job_type: 'HELPER' });
      const problem = await fixedProviderIssue(client, w.agent_id, legacyAI);
      if (problem) throw new ProjectError(409, problem);
    }
    const helperPrompt = legacyPrompt();
    const helperProfile = enabled ? jobProfile(legacyAI, modern) : null;
    const helperOrder = { prompt: helperPrompt, context_snapshot: shell ? null : documents };
    if (jsonBytes(helperOrder) > orderBytes) throw new ProjectError(400, oversize('The job order', jsonBytes(helperOrder), orderBytes, 'JSON'));
    const helperText = shell ? helperPrompt : helperAssignment(documents, helperPrompt);
    const helperDigest = assignmentDigest(helperText);
    const delivery = deliveryEstimate({ text: helperText, order: helperOrder,
      window: shell ? { status: 'not_applicable', tokens: null, source: 'Shell script. No model context applies.' }
        : await contextWindow(client, w.agent_id, legacyAI) });
    if (delivery.model_context.status === 'known' && delivery.model_context.enforced) {
      const issue = ollamaContextIssue(delivery.relay_bytes, delivery.model_context.tokens);
      if (issue) throw new ProjectError(400, issue);
    }
    const helperHash = createHash('sha256').update(JSON.stringify({ job_type: 'HELPER', executor, ...helperOrder,
      ai_profile: helperProfile, agent_id: w.agent_id, working_directory: w.working_directory })).digest('hex');
    if (preview) return { job_type: 'HELPER', executor, ...helperOrder, ai_profile: helperProfile, agent_id: w.agent_id,
      assignment_text: null, assignment_sha256: helperDigest, preview_hash: helperHash, delivery };
    if (fields.preview_hash !== undefined && fields.preview_hash !== helperHash)
      throw new ProjectError(409, 'Assignment changed. Preview again before starting.');
    const { rows } = await client.query(
      `INSERT INTO public.jobs AS j
        (project_id, checkpoint_revision_id, workspace_id, assigned_agent_id, working_directory, job_type, executor, title, prompt,
         model, reasoning_effort, context_snapshot${enabled ? ", ai_profile" : ""}${modern ? ', executor_contract_version' : ''})
       SELECT w.project_id, $2, w.id, w.agent_id, w.working_directory, 'HELPER', $6, $4, $5, $7, $8, $9::jsonb${enabled ? ", $10" : ""}${modern ? ', 1' : ''}
       FROM public.workspaces w JOIN public.agents a ON a.id = w.agent_id AND a.enabled
       WHERE w.project_id = $1 AND w.id = $3 AND w.agent_id = $${enabled ? 11 : 10} AND w.working_directory = $${enabled ? 12 : 11} FOR SHARE OF a
       RETURNING ${summary}${modern ? ', ' + adapterFields + ', model, reasoning_effort' : ''}, prompt AS stored_prompt, context_snapshot AS stored_context`, [project, revision, workspace, title, helperPrompt, executor, legacyAI.model, legacyAI.reasoning_effort, snapshot, ...(enabled ? [helperProfile] : []), w.agent_id, w.working_directory]);
    if (!rows.length) throw new ProjectError(404, 'Workspace with an enabled agent not found.');
    // The jsonb context must read back to the approved bytes the agent will compose.
    const { stored_prompt, stored_context, ...created } = rows[0];
    if (assignmentDigest(shell ? stored_prompt : helperAssignment(stored_context, stored_prompt)) !== helperDigest)
      throw new ProjectError(409, storedAssignmentChanged);
    return created;
  };
}

// Signed UTF-16 lengths let the SSE client interleave the existing stream deltas.
// Decode each stream separately because a UTF-8 character may span reports.
function outputOrder(sizes: number[], stdout: Buffer | null, stderr: Buffer | null): number[] {
  const order: number[] = [];
  const streams = [stdout, stderr].map(bytes => ({ bytes, offset: 0, decoder: new StringDecoder() }));
  for (const size of sizes) {
    const stream = streams[size < 0 ? 1 : 0];
    if (!stream.bytes) continue;
    const start = stream.offset;
    stream.offset += Math.abs(size);
    const block = stream.bytes.subarray(start, stream.offset);
    const text = stream.offset === stream.bytes.length ? stream.decoder.end(block) : stream.decoder.write(block);
    if (!text.length) continue;
    const length = Math.sign(size) * text.length;
    if (Math.sign(order.at(-1) ?? 0) === Math.sign(size)) order[order.length - 1] += length;
    else order.push(length);
  }
  return order;
}

export function getJobs(project: string, target: JobTarget, job?: string, ordered = false): Promise<unknown> {
  if (!job) {
    validateId(project, 'project');
    const selected = targetId(target);
    return withDatabase(2000, async client => {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      try {
        const identity = await requireJobTarget(client, project, target);
        const { rows: [scope] } = await client.query(
          `SELECT EXISTS (SELECT 1 FROM public.schema_migrations WHERE version = 38) AS resolution,
             EXISTS (SELECT 1 FROM public.schema_migrations WHERE version = 44) AS turn_evidence,
             EXISTS (SELECT 1 FROM public.schema_migrations WHERE version = 34) AS metered,
             EXISTS (SELECT 1 FROM public.schema_migrations WHERE version = 22) AS profiles`);
        const { rows } = await client.query(
          `SELECT j.checkpoint_revision_id AS revision_id, to_jsonb(j)->>'milestone_run_id' AS milestone_run_id, ${executorFields}, ${summary}, ${jobLinks}, COALESCE((to_jsonb(j)->>'imported_history')::boolean,false) AS imported_history, ${resolutionFields(scope.resolution ? 'start_resolution' : 'NULL')},
           CASE WHEN definition_snapshot ? 'package_execution' AND to_jsonb(j)->'auto_review' ? 'verified' THEN
             jsonb_build_object('verified',auto_review_json.value->'verified','detail',auto_review_json.value->'detail',
               'output_candidate',auto_review_json.value->'output_candidate','report',auto_review_json.value->'report')
           END AS package_evidence,
           ${observedFields(scope.turn_evidence ? 'turn_evidence' : 'NULL')}, ${scope.profiles ? 'codex_profile' : 'NULL AS codex_profile'}
           ${scope.metered ? `, CASE WHEN token_usage IS NOT NULL THEN jsonb_build_object(
             'known', token_usage->'known', 'complete', token_usage->'complete',
             'delta', token_usage->'delta', 'unallocated_delta', token_usage->'unallocated_delta'
           ) END AS tokens` : ''}
           FROM public.jobs j CROSS JOIN LATERAL (SELECT to_jsonb(j)->'auto_review' AS value) auto_review_json
           WHERE ${jobScope(target, false)} ORDER BY created_at, id`, [project, selected]);
        await addDispatchWaits(client, rows);
        for (const row of rows) {
          Object.assign(row, exposedExecutorError(row));
          delete row.diagnostic;
          if (!row.package_evidence) delete row.package_evidence;
          if (row.tokens) row.tokens = jobTokens(row.tokens);
          else delete row.tokens;
        }
        await attachJobReviewEvidence(client, rows);
        await attachValidationSummaries(client, rows);
        return rows.map(({ revision_id, milestone_run_id, ...row }) => ({ ...identity, ...row, ...(milestone_run_id && {milestone_run_id}) }));
      } finally { await client.query('ROLLBACK'); }
    });
  }
  return readJobSnapshot(project, target, job, async (client, keys) => {
    const { rows: [row] } = await client.query(
      `SELECT j.checkpoint_revision_id AS revision_id, ${jobDetails()}, to_jsonb(j) ->> 'assignment_text' AS assignment_text, prompt, context_snapshot, result, definition_snapshot, to_jsonb(j)->'validation_evidence' AS validation_evidence,
         to_jsonb(j)->'validation_rejection'->>'reason' AS validation_rejection,
         CASE WHEN definition_snapshot ? 'package_execution' THEN
           (to_jsonb(j)->'auto_review') - 'resume' END AS package_receipt,
         to_jsonb(j) ->> 'stdout_purged_at' AS stdout_purged_at,
         ${ordered ? 'live.sizes,' : ''} COALESCE(j.stdout, live.stdout) stdout, COALESCE(j.stderr, live.stderr) stderr
       FROM public.jobs j
       LEFT JOIN LATERAL (
         SELECT ${ordered ? `array_agg(CASE WHEN stream = 'stdout' THEN octet_length(content)
                  ELSE -octet_length(content) END ORDER BY sequence_number) sizes,` : ''}
                string_agg(content, ''::bytea ORDER BY sequence_number) FILTER (WHERE j.status = 'running' AND stream = 'stdout') stdout,
                string_agg(content, ''::bytea ORDER BY sequence_number) FILTER (WHERE j.status = 'running' AND stream = 'stderr') stderr
         FROM public.job_outputs WHERE job_id = j.id ${ordered ? '' : "AND j.status = 'running'"}
       ) live ON true
       WHERE ${jobScope(target)}`, keys);
    if (!row) throw new ProjectError(404, 'Job not found.');
    const test = isolatedTestStatus(row) && await hasIsolatedTests(client) ? await testDetails(client, row.id) : undefined;
    const session_context = await sessionContext(client, project, row);
    await attachJobReviewEvidence(client, [row]);
    await attachValidationReport(client, project, row);
    const { sizes, context_reading, supports_context, diagnostic, revision_id, ...details } = row;
    if (row.job_type !== 'VALIDATE') {
      delete details.validation_evidence;
      delete details.validation_rejection;
    }
    await addDispatchWaits(client, [details]);
    return { ...details, ...exposedExecutorError(row), ...(row.token_usage && { tokens: jobTokens(row.token_usage) }),
      session_context, ...(row.job_type === 'REVIEW' && row.failure === 'workspace_unavailable' &&
        row.started_at === null && row.stderr?.length && { review_diagnostic: row.stderr.toString('utf8') }),
      ...(ordered && { output_order: sizes ? outputOrder(sizes, row.stdout_purged_at ? null : row.stdout, row.stderr) : null }),
      isolated_test_status: test?.status ?? isolatedTestStatus(row), isolated_test: test,
      stdout: row.stdout_purged_at ? null : row.stdout?.toString('utf8') ?? null, stderr: row.stderr?.toString('utf8') ?? null };
  });
}

// Job status, raw result and the milestone attempt must describe the same
// instant even if VALIDATE finishes during an HTTP or MCP read.
function readJobSnapshot<T>(project: string, target: JobTarget, job: string, read: (client: Client, keys: string[]) => Promise<T>) {
  return readJob(project, target, job, async (client, keys) => {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    try { return await read(client, keys); }
    finally { await client.query('ROLLBACK'); }
  });
}

function readJob<T>(project: string, target: JobTarget, job: string, read: (client: Client, keys: string[]) => Promise<T>): Promise<T> {
  validateId(project, 'project');
  const selected = targetId(target);
  validateId(job, 'job');
  return withDatabase(2000, async client => {
    const identity = await requireJobTarget(client, project, target);
    const data = await read(client, [project, selected, job]);
    if (typeof data === 'object' && data) Object.assign(data, identity);
    return data;
  });
}

// F2: show why a queued order is not dispatched (no locks, read-only). The
// same rules refuse or wait at reservation and launch (dispatch-eligibility.ts).
async function addDispatchWaits(client: Client, rows: { id: string; job_type:string; status: string; waiting_for_input?:boolean; dispatch_wait?: string | null }[]) {
  const queued = rows.filter(row => row.status === 'queued');
  if (!queued.length) return;
  const { rows: states } = await client.query(
    `SELECT j.id, j.job_type, j.executor, j.status, to_jsonb(j)->'ai_profile'->>'provider' AS provider,
       j.cancel_requested_at IS NOT NULL AS cancel_requested, j.launch_id IS NOT NULL AS launched,
       j.execution_id IS NOT NULL AS reserved,
       coalesce(to_jsonb(j)->'ai_profile'->'routing'->>'approval', to_jsonb(j)->'review_binding'->'routing'->>'approval') AS approval,
       to_jsonb(j)->>'executor_contract_version' IS NOT NULL AS contract,
       to_jsonb(p)->'ai_profiles'->'provider_policy'->>'id' AS current_approval,
       to_jsonb(a)->'executors' AS executors, coalesce((to_jsonb(a)->>'enabled')::boolean, false) AS enabled,
       coalesce(a.last_seen_at > clock_timestamp() - interval '30 seconds', false) AS online
     FROM public.jobs j JOIN public.projects p ON p.id = j.project_id
     LEFT JOIN public.agents a ON a.id = j.assigned_agent_id
     WHERE j.id = ANY($1::uuid[])`, [queued.map(row => row.id)]);
  for (const state of states) {
    const parsed = state.executors === null || state.executors === undefined ? null : capabilities.safeParse(state.executors);
    const wait = dispatchWait({ ...state, bound: state.contract || !!state.approval,
      approval_changed: !!state.approval && state.approval !== state.current_approval },
      { enabled: state.enabled, online: state.online, matrix: parsed ? parsed.data ?? [] : null });
    const row = queued.find(item => item.id === state.id);
    if (row?.waiting_for_input) row.dispatch_wait = 'Waiting for operator input. Open the milestone Validate tab.';
    else if (row && wait) row.dispatch_wait = wait;
  }
}

export function getJobDetails(project: string, target: JobTarget, job: string, includePrompt: boolean): Promise<unknown> {
  return readJobSnapshot(project, target, job, async (client, keys) => {
    const { rows: [row] } = await client.query(
      `SELECT ${jobDetails()}, stdout_purged_at, CASE WHEN definition_snapshot ? 'package_execution' THEN
         (to_jsonb(j)->'auto_review') - 'resume' END AS package_receipt${includePrompt ? ", prompt, definition_snapshot, context_snapshot, to_jsonb(j) ->> 'assignment_text' AS assignment_text" : ''}
       FROM public.jobs j WHERE ${jobScope(target)}`, keys);
    if (!row) throw new ProjectError(404, 'Job not found.');
    await attachValidationReport(client, project, row);
    const test = isolatedTestStatus(row) && await hasIsolatedTests(client) ? await testDetails(client, row.id) : undefined;
    const session_context = await sessionContext(client, project, row);
    const { context_reading, supports_context, diagnostic, ...details } = row;
    await addDispatchWaits(client, [details]);
    return { ...details, ...exposedExecutorError(row), ...(row.token_usage && { tokens: jobTokens(row.token_usage) }),
      session_context, isolated_test_status: test?.status ?? isolatedTestStatus(row), isolated_test: test };
  });
}

export function getJobResult(project: string, target: JobTarget, job: string): Promise<unknown> {
  return readJobSnapshot(project, target, job, async (client, keys) => {
    const { rows: [row] } = await client.query(
      `SELECT ${executorFields}, model, reasoning_effort, id, job_type, status, executor, finished_at, exit_code, failure, session_id, result,
         executor = 'shell' AS output_is_result
       FROM public.jobs j WHERE ${jobScope(target)}`, keys);
    if (!row) throw new ProjectError(404, 'Job not found.');
    await attachValidationReport(client, project, row);
    const { diagnostic, job_type, ...details } = row;
    return { ...details, ...(job_type === 'VALIDATE' && { job_type }), ...exposedExecutorError(row) };
  });
}

export async function readProjectJobSummaries(client: Client, project: string, terminal: boolean,
  limit: number, resultCharacters: number) {
  const recent = terminal ? "status IN ('completed', 'failed', 'cancelled')" : "status IN ('queued', 'running')";
  const order = terminal ? 'finished_at DESC NULLS LAST, created_at DESC, id DESC'
    : "(status = 'running') DESC, (execution_id IS NOT NULL) DESC, created_at, id";
  const { rows } = await client.query<{
    id: string; revision_id: string | null; milestone_run_id: string | null; job_type: string; executor: string; status: string;
    result_preview?: string | null; result_truncated?: boolean;
  }>(
    `SELECT ${summary}, provider, profile_version, model, reasoning_effort, checkpoint_revision_id AS revision_id,
       to_jsonb(selected)->>'milestone_run_id' AS milestone_run_id,
       parent_job_id, assigned_agent_id, reserved_at, execution_id IS NOT NULL AS reserved,
       discarded_revision AS revision_discarded
       ${terminal ? `, left(result, $3) AS result_preview, COALESCE(char_length(result) > $3, false) AS result_truncated,
         stdout_purged_at, stdout_truncated, stderr_truncated` : ''}
     FROM (
       SELECT j.*, ${adapterFields}, ${discardedRevisionSql('j.checkpoint_revision_id')} AS discarded_revision
       FROM public.jobs j WHERE project_id = $1 AND ${recent}
     ) selected ORDER BY ${order} LIMIT $2`, terminal ? [project, limit, resultCharacters] : [project, limit]);
  await attachValidationSummaries(client, rows);
  return rows;
}

export async function hasPendingDevelopmentJob(client: Client, project: string): Promise<boolean> {
  const { rowCount } = await client.query(
    `SELECT 1 FROM public.jobs WHERE project_id = $1 AND job_type IN ('CODE', 'REVIEW', 'VALIDATE')
     AND status IN ('queued', 'running') LIMIT 1`, [project]);
  return Boolean(rowCount);
}

export const maxOutputPageBlocks = 4;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function formatOutput(content: Buffer) {
  try {
    return { encoding: 'utf8', content: utf8.decode(content) };
  } catch {
    // Output may be binary, or a multibyte character may straddle blocks.
    return { encoding: 'base64', content: content.toString('base64') };
  }
}

export function getJobOutput(project: string, target: JobTarget, job: string, after = 0, limit = 1): Promise<unknown> {
  sequence(after, 0);
  if (!Number.isInteger(limit) || limit < 1 || limit > maxOutputPageBlocks) {
    throw new ProjectError(400, `Select between 1 and ${maxOutputPageBlocks} output blocks.`);
  }
  return readJob(project, target, job, async (client, keys) => {
    // Read the watermark, cleanup marker and page in one MVCC snapshot.
    const { rows } = await client.query<{
      status: string; live_output: boolean; output_sequence: number; legacy: boolean;
      stdout_purged_at: Date | null; stdout_truncated: boolean | null; stderr_truncated: boolean | null;
      sequence_number: number | null; stream: 'stdout' | 'stderr' | null; content: Buffer | null;
    }>(
      `WITH selected AS (
         SELECT id, status, live_output, output_sequence, stdout_truncated, stderr_truncated,
           CASE WHEN stdout_purged_at IS NULL THEN stdout END AS stdout, stderr, stdout_purged_at
         FROM public.jobs WHERE ${jobScope(target)}
       )
       SELECT j.status, j.live_output, j.output_sequence, j.stdout_purged_at, j.stdout_truncated, j.stderr_truncated,
         (NOT j.live_output AND (j.stdout IS NOT NULL OR j.stderr IS NOT NULL)) AS legacy,
         page.sequence_number, page.stream, page.content
       FROM selected j
       LEFT JOIN LATERAL (
         (SELECT sequence_number, stream, content FROM public.job_outputs
          WHERE j.live_output AND job_id = j.id AND sequence_number > $4
          ORDER BY sequence_number LIMIT $6)
         UNION ALL
         (SELECT sequence_number, stream, content FROM (
            SELECT row_number() OVER (ORDER BY stream_order, offset_bytes)::integer AS sequence_number,
              stream, substring(bytes FROM offset_bytes + 1 FOR $5) AS content
            FROM (VALUES (1, 'stdout', j.stdout), (2, 'stderr', j.stderr)) AS saved(stream_order, stream, bytes)
            CROSS JOIN LATERAL generate_series(0, octet_length(bytes) - 1, $5) AS offsets(offset_bytes)
            WHERE NOT j.live_output
          ) legacy WHERE sequence_number > $4 ORDER BY sequence_number LIMIT $6)
       ) page ON true
       ORDER BY page.sequence_number`, [...keys, after, blockLimit, limit + 1]);
    const [row] = rows;
    if (!row) throw new ProjectError(404, 'Job not found.');
    const blocks = rows.slice(0, limit).flatMap(({ sequence_number, stream, content }) =>
      content === null ? [] : [{ sequence_number, stream, ...formatOutput(content) }]);
    const hasMore = rows.length > limit;
    const terminal = row.status !== 'queued' && row.status !== 'running';
    return {
      id: job.toLowerCase(), status: row.status, terminal,
      source: row.live_output ? 'sequenced' : row.legacy ? 'legacy' : terminal ? 'none' : 'pending',
      stdout_purged_at: row.stdout_purged_at,
      stdout_truncated: row.stdout_truncated, stderr_truncated: row.stderr_truncated,
      blocks, has_more: hasMore,
      next_after_sequence: Math.max(blocks.at(-1)?.sequence_number ?? after, hasMore ? 0 : row.output_sequence),
    };
  });
}

const cancellable = `status IN ('queued','running')
  AND (job_type IN ('HELPER', 'CODE', 'VALIDATE') OR (job_type = 'REVIEW' AND git_operation_id IS NOT NULL))`;

export function canCancelJob(project: string, target: JobTarget, job: string) {
  return readJob(project, target, job, async (client, keys) =>
    !!(await client.query(`SELECT 1 FROM public.jobs WHERE ${jobScope(target)} AND ${cancellable}`, keys)).rowCount);
}

export function requestJobCancellation(project: string, target: JobTarget, job: string): Promise<unknown> {
  validateId(project, 'project');
  const selected = targetId(target);
  validateId(job, 'job');
  return withLockedProject(project, async (client, state) => {
    requireWritableProject(state);
    const identity = await requireJobTarget(client, project, target);
    const { rows: [row] } = await client.query(
      `UPDATE public.jobs SET
         cancel_requested_at = CASE WHEN status IN ('queued', 'running')
           THEN COALESCE(cancel_requested_at, clock_timestamp()) ELSE cancel_requested_at END,
         status = CASE WHEN status = 'queued' AND execution_id IS NULL THEN 'cancelled' ELSE status END,
         finished_at = CASE WHEN status = 'queued' AND execution_id IS NULL THEN clock_timestamp() ELSE finished_at END
       WHERE ${jobScope(target)} AND ${cancellable}
       RETURNING ${summary}`, [project, selected, job]);
    if (!row) throw new ProjectError(404, 'Cancellable job not found.');
    if (row.status==='cancelled' && row.job_type!=='HELPER') await finishMilestoneJob(client,job);
    return { ...identity, ...row };
  });
}

export async function pendingCancellations(client: Client, agent: string): Promise<unknown[]> {
  const { rows } = await client.query(
    `WITH pending AS (
       SELECT id FROM public.jobs
       WHERE assigned_agent_id = $1 AND managed_execution
         AND (job_type IN ('HELPER', 'CODE', 'VALIDATE') OR (job_type = 'REVIEW' AND git_operation_id IS NOT NULL))
         AND status IN ('queued', 'running') AND cancel_requested_at IS NOT NULL
       ORDER BY last_delivered_at, id LIMIT 64 FOR UPDATE SKIP LOCKED
     )
     UPDATE public.jobs j SET last_delivered_at = clock_timestamp()
     FROM pending WHERE pending.id = j.id
     RETURNING j.id, j.execution_id`, [agent]);
  return rows;
}

// Keep the restart path rules, including conservative handling of Shell and
// ambiguous paths. The authenticated pull locks the agent across both queries.
const helperAgainstDevelopment = `AND NOT EXISTS (
  SELECT 1 FROM public.jobs development WHERE development.assigned_agent_id = j.assigned_agent_id
    AND development.job_type IN ('CODE', 'REVIEW', 'VALIDATE') AND development.execution_id IS NOT NULL
    AND development.status IN ('queued', 'running')
    AND public.restart_helper_conflicts(j.executor, j.working_directory,
      development.working_directory, development.working_directory)
)`;
const developmentAgainstHelper = `AND NOT EXISTS (
  SELECT 1 FROM public.jobs helper WHERE helper.assigned_agent_id = j.assigned_agent_id AND helper.job_type = 'HELPER'
    AND (helper.status = 'running' OR (helper.status = 'queued' AND helper.execution_id IS NOT NULL))
    AND public.restart_helper_conflicts(helper.executor, helper.working_directory, j.working_directory, j.working_directory)
)`;

// A v1-only pull may drain historic Codex orders. It cannot authorize a
// versioned assignment without advertising and echoing its binding.
const legacyOrders = "AND to_jsonb(j)->>'executor_contract_version' IS NULL";

// The authenticated pull holds the agent row lock until the reservation commits.
export async function reserveJob(client: Client, agent: string, acceptCodex: boolean, managed: boolean,
  acceptCode:boolean, acceptRoadmapPlanner:boolean, matrix:Matrix|undefined, acceptLargePrompt:boolean,
  gate:ProbeGate, supportsPlan:boolean, runCapable=false): Promise<unknown> {
  await lockWeeklyReserve(client);
  const restartSchema = await hasRevisionRestartSchema(client);
  if (acceptCode && (matrix ? matrix.length > 0 : acceptCodex) && managed) {
    const development = supportsPlan && await reserveMilestone(client,agent,gate,acceptLargePrompt,runCapable);
    if (development || gate.request) return development;
  }
  // Keep the installed version able to serve existing HELPER jobs during a staged schema upgrade.
  const restartFilter = restartSchema ? `
         ${helperAgainstDevelopment}
         AND ((j.execution_id IS NOT NULL AND (NOT j.managed_execution OR j.launch_id IS NOT NULL))
           OR NOT ${discardedRevisionSql('j.checkpoint_revision_id')})
         AND (j.execution_id IS NOT NULL OR NOT EXISTS (
           SELECT 1 FROM public.git_operations g
           JOIN public.git_operations old ON old.id = g.replaces_operation_id
           WHERE g.agent_id = j.assigned_agent_id AND g.status IN ('queued', 'dispatched', 'unclear')
             AND (g.status = 'dispatched' OR public.restart_helper_conflicts(j.executor, j.working_directory,
               old.workspace_directory || '/roadmapper-' || coalesce(old.revision_id::text,to_jsonb(old)->>'milestone_run_id'),
               g.workspace_directory || '/roadmapper-' || coalesce(g.revision_id::text,to_jsonb(g)->>'milestone_run_id')))
         ))
         AND (j.execution_id IS NOT NULL OR NOT EXISTS (
           SELECT 1 FROM public.git_operations g
           WHERE g.agent_id=j.assigned_agent_id AND g.status='dispatched'
             AND g.replaces_operation_id IS NULL AND g.attempt>1
             AND public.restart_helper_conflicts(j.executor, j.working_directory, g.repository_path,
               g.workspace_directory || '/roadmapper-' || coalesce(g.revision_id::text,to_jsonb(g)->>'milestone_run_id'))
         ))
  ` : '';
  const releaseFilter = await hasReleaseSchema(client) ? releaseHelperFilter() : '';
  const acceptanceFilter = await hasAcceptanceSchema(client) ? acceptanceHelperFilter() : '';
  const { rows } = await client.query(
    `WITH candidate AS (
       SELECT j.id FROM public.jobs j
       JOIN public.projects p ON p.id = j.project_id AND NOT p.readonly AND NOT p.archived
       JOIN public.workspaces w ON w.id = j.workspace_id AND w.project_id = p.id
         AND w.agent_id = j.assigned_agent_id AND w.working_directory = j.working_directory
       WHERE j.assigned_agent_id = $1 AND j.status = 'queued' AND j.job_type = 'HELPER'
         AND (j.context_snapshot->0->>'workflow_run') IS NULL
         AND (j.executor = 'shell' OR j.executor = ANY($2::text[])
           OR ($5 AND j.launch_id IS NULL AND to_jsonb(j)->>'executor_contract_version' IS NOT NULL))
         ${matrix && managed ? '' : legacyOrders}
         AND ($4 OR (j.context_snapshot->0->>'roadmap_planning') IS DISTINCT FROM '1')
         ${restartFilter}
         ${acceptanceFilter}
         ${releaseFilter}
         AND j.cancel_requested_at IS NULL AND (j.execution_id IS NULL OR j.managed_execution = $3)
         AND (j.last_delivered_at IS NULL OR j.last_delivered_at <= clock_timestamp() - interval '10 seconds')
       ORDER BY j.last_delivered_at NULLS FIRST, j.created_at, j.id
       FOR UPDATE OF p, j SKIP LOCKED LIMIT 1
     )
     UPDATE public.jobs j SET execution_id = COALESCE(j.execution_id, gen_random_uuid()),
       reserved_at = COALESCE(j.reserved_at, clock_timestamp()), last_delivered_at = clock_timestamp(),
       managed_execution = $3
     FROM candidate WHERE j.id = candidate.id
     RETURNING (to_jsonb(j) ? 'start_resolution' AND j.executor<>'shell') AS resolve_start,
       (to_jsonb(j) ? 'turn_evidence' AND j.executor<>'shell') AS observe_turns, j.id, j.execution_id, j.job_type, j.executor, j.working_directory, j.prompt,
       j.model, j.reasoning_effort, j.context_snapshot,
       (j.context_snapshot->0->>'roadmap_planning')='1' AS roadmap_planner`, [agent, matrix ? matrix.filter(c => c.roles.includes('HELPER')).map(c => c.executor) : acceptCodex ? ['codex'] : [], managed, acceptRoadmapPlanner && managed,
       // F2: a versioned AI HELPER whose route was withdrawn is refused visibly
       // by attachBinding instead of waiting unnoticed. An empty matrix waits.
       !!matrix?.length && managed]);
  if (rows[0] && !rows[0].observe_turns) delete rows[0].observe_turns;
  if (rows[0] && !rows[0].roadmap_planner) delete rows[0].roadmap_planner;
  if (matrix && rows[0] && rows[0].executor !== 'shell' && !await attachBinding(client, rows[0], agent)) return;
  // F1: the agent verifies the composed HELPER text against this fingerprint before stdin.
  if (rows[0] && rows[0].executor !== 'shell') rows[0].assignment_sha256 = assignmentDigest(helperAssignment(rows[0].context_snapshot, rows[0].prompt));
  // Never send an order the agent would reject. Refuse it visibly before launch.
  const issue = rows[0] && transportIssue(rows[0], acceptLargePrompt, true);
  if (issue) {
    await refuseDevelopment(client, rows[0].id, rows[0].executor === 'shell' ? 'workspace_unavailable' : 'codex_profile_unsupported', issue);
    return;
  }
  return rows[0];
}

async function attachBinding(client: Client, job: { id: string; executor_binding?: Binding; observe_turns?: boolean; observe_context?: boolean }, agent: string, git?: string) {
  let match;
  try {
    match = await executionBinding(client, job.id, agent);
  } catch (error) {
    // Commit the new capabilities and continue delivering cancellations even
    // when an older order no longer matches this authenticated agent.
    if (!(error instanceof ProjectError)) throw error;
    await refuseDevelopment(client, job.id, 'codex_profile_unsupported', error.message);
    return false;
  }
  if (!match) return true;
  job.executor_binding = match.selection;
  if (!match.cap.features.includes('turns')) delete job.observe_turns;
  if (!match.cap.features.includes('context')) delete job.observe_context;
  return true;
}

async function refuseDevelopment(client: Client, job: string, failure: string, detail: string, refusedReview = false) {
  const { rows: [refused] } = await client.query(
    `UPDATE public.jobs SET execution_id=COALESCE(execution_id,gen_random_uuid()),
       reserved_at=COALESCE(reserved_at,clock_timestamp()), last_delivered_at=clock_timestamp(),
       managed_execution = true, status = 'failed', finished_at = clock_timestamp(), failure = $2,
       stdout=''::bytea, stderr=convert_to($3,'UTF8'), stdout_truncated=false, stderr_truncated=false
     WHERE id=$1 AND status='queued' AND launch_id IS NULL
     RETURNING git_operation_id`, [job, failure, detail]);
  if (refused?.git_operation_id) await finishMilestoneJob(client,job,detail);
}

const milestoneBinding = `JOIN public.milestone_runs r ON r.id=j.milestone_run_id AND r.project_id=j.project_id
  JOIN public.git_operations g ON g.id=r.operation_id AND g.id=j.git_operation_id AND g.status='succeeded'
    AND g.project_id=r.project_id AND g.agent_id=j.assigned_agent_id AND g.workspace_id=j.workspace_id
    AND ((g.revision_id=j.checkpoint_revision_id AND to_jsonb(g)->>'milestone_run_id' IS NULL)
      OR (g.revision_id IS NULL AND j.checkpoint_revision_id IS NULL AND to_jsonb(g)->>'milestone_run_id'=r.id::text))
    AND g.workspace_directory||'/roadmapper-'||coalesce(g.revision_id,r.id)=j.working_directory
  JOIN public.workspaces w ON w.project_id=g.project_id AND w.id=g.workspace_id AND w.primary_workspace
    AND w.agent_id=g.agent_id AND w.working_directory=g.workspace_directory AND w.repository_path=g.repository_path AND w.main_branch=g.main_branch
  JOIN public.projects p ON p.id=j.project_id AND NOT p.archived AND NOT p.readonly
    AND r.plan=j.definition_snapshot->'milestone_plan'
    AND ((j.job_type='CODE' AND r.stage='coding' AND g.base_commit=j.definition_snapshot->>'code_base')
      OR (g.base_commit=j.definition_snapshot->>'base' AND r.candidate=j.definition_snapshot->>'expected_candidate'
        AND ((j.job_type='VALIDATE' AND r.stage='validating') OR (j.job_type='REVIEW' AND r.stage IN ('decision','validate_ready')))))`;

async function reserveMilestone(client:Client,agent:string,gate:ProbeGate,large:boolean,runCapable:boolean) {
  const {rows:[j]}=await client.query(`SELECT j.id,j.job_type,j.executor,j.codex_profile,j.working_directory,j.workspace_id,
      j.definition_snapshot,j.launch_id,j.milestone_run_id,g.base_commit,g.revision_id,g.workspace_directory,g.repository_path,p.*
      ,j.id AS job_id FROM public.jobs j ${milestoneBinding}
    WHERE j.assigned_agent_id=$1 AND j.status='queued' AND NOT r.paused AND NOT r.stopped
      AND ($2::boolean OR g.revision_id IS NOT NULL)
      AND j.cancel_requested_at IS NULL AND (j.last_delivered_at IS NULL OR j.last_delivered_at<clock_timestamp()-interval '10 seconds')
      ${developmentAgainstHelper}
    ORDER BY j.created_at LIMIT 1 FOR UPDATE OF p,j SKIP LOCKED`,[agent,runCapable]);
  if (!j || await enforceReserve(client,j)) return;
  const {job_id:id,job_type,executor,codex_profile,working_directory,base_commit,revision_id,workspace_directory,repository_path}=j;
  const code_worktree={base_commit,...(revision_id ? {revision_id} : {milestone_run_id:j.milestone_run_id}),workspace_directory,repository_path};
  const expected_candidate=j.definition_snapshot.expected_candidate;
  const review_environment=job_type==='REVIEW' || undefined;
  const probe={agent_id:agent,id,job_type,executor,codex_profile,working_directory,code_worktree,expected_candidate,review_environment,
    definition_snapshot:job_type==='CODE'? {code_base:base_commit,...(revision_id && {code_revision:revision_id}),expected_candidate,
      milestone_plan:{id:j.definition_snapshot.milestone_plan.id}}:undefined};
  if (!j.launch_id) {
    const decision=checkWorkspaceProbe(gate,assignmentDigest(JSON.stringify(probe)),probe);
    if (decision==='pending') return;
    if (decision!=='ready') {
      await refuseDevelopment(client,id,'workspace_unavailable',testPreflightPrefix+decision);
      return;
    }
  }
  const {rows:[order]}=await client.query(`UPDATE public.jobs SET execution_id=coalesce(execution_id,gen_random_uuid()),
    reserved_at=coalesce(reserved_at,clock_timestamp()),last_delivered_at=clock_timestamp(),managed_execution=true
    WHERE id=$1 RETURNING id,execution_id,job_type,executor,working_directory,prompt,context_snapshot,definition_snapshot,
      model,reasoning_effort,codex_profile,true AS resolve_start,true AS observe_turns`,[id]);
  if (!await attachBinding(client,order,agent)) return;
  Object.assign(order,{code_worktree,test_candidate:j.launch_id?undefined:gate.sample?.candidate ?? 'no_profile',expected_candidate,review_environment,capture_candidate:job_type==='CODE'||undefined,
    administrative_workspace:codex_profile==='development-db'?j.workspace_id:undefined,
    isolated_test:codex_profile==='isolated-tests'?await testOrder(client,id):undefined});
  const issue=transportIssue(order,large,false);
  if (!issue) return order;
  await refuseDevelopment(client,id,'codex_profile_unsupported',issue);
}

function timestamp(value: unknown): string {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) ||
      !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) {
    throw new ProjectError(400, 'Invalid job timestamp.');
  }
  return value;
}

function output(value: unknown, limit = outputLimit): Buffer {
  if (typeof value !== 'string' || value.length > Math.ceil(limit / 3) * 4) {
    throw new ProjectError(400, 'Invalid job output.');
  }
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length > limit || bytes.toString('base64') !== value) {
    throw new ProjectError(400, 'Invalid job output.');
  }
  return bytes;
}

type Execution = { job: string; execution: string };
type Finished = Execution & {
  ollamaPreflight?: string;
  ollamaDetail?: string;
  claudePreflight?: string;
  testPreflight?: string;
  executionPreflight?: ExecutionProblem;
  event: 'finished'; usage: UsageReading | null; cancelled: boolean; launch: string | null; finished: string; exitCode: number | null; failure: import('zod').infer<typeof executorFailures> | null;
  session: string | null; result: string | null; codeCandidate: string | null; observation: string | null; codexFinished: string | null;
  stdoutTruncated: boolean; stderrTruncated: boolean;
  packageCommands: PackageCommands | null; administrativeDetail: string | null; reviewDiagnostics: ReturnType<typeof parseReviewDiagnostics>; strictReview?: StrictReviewReport; turns: ReturnType<typeof parseTurnEvidence>;
} & ({ finalSequence: number } | { stdout: Buffer; stderr: Buffer });

export type Report =
  | (Execution & { event: 'launch'; launch: string; binding?: Binding; environment?: unknown })
  | (Execution & { event: 'started'; started: string; live: boolean; resolved?: ReturnType<typeof parseStartResolution> })
  | (Execution & { event: 'output'; sequence: number; stream: 'stdout' | 'stderr'; content: Buffer })
  | Finished;

function sequence(value: unknown, minimum: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < minimum || value > maxSequence) {
    throw new ProjectError(400, 'Invalid output sequence.');
  }
  return value;
}

function launchId(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Z2-7]{26,64}$/.test(value)) {
    throw new ProjectError(400, 'Invalid launch ID.');
  }
  return value;
}

export function parseReport(input: unknown): Report {
  const common = ['agent_id', 'job_id', 'execution_id', 'event'];
  const { job_id, execution_id, event } = object(input, [
    ...common, 'test_environment', 'executor_binding', 'resolved', 'launch_id', 'cancelled', 'started_at', 'live_output', 'sequence_number', 'stream', 'content', 'final_sequence',
    'finished_at', 'codex_finished_at', 'exit_code', 'failure', 'stdout', 'stderr', 'stdout_truncated', 'stderr_truncated', 'session_id', 'result', 'usage', 'usage_events', 'code_candidate', 'review_candidate', 'package_commands', 'turn_evidence', 'strict_review', 'administrative_detail', 'claude_preflight', 'ollama_preflight', 'ollama_detail', 'review_diagnostics', 'test_preflight', 'execution_preflight',
  ]);
  const job = id(job_id, 'job');
  const execution = id(execution_id, 'execution');
  if (event === 'launch') {
    const { launch_id, executor_binding, test_environment } = object(input, [...common, 'launch_id', 'executor_binding','test_environment']);
    const parsed = executorBinding.optional().safeParse(executor_binding);
    if (!parsed.success) throw new ProjectError(400, 'Invalid executor launch binding.');
    return { job, execution, event, launch: launchId(launch_id), binding: parsed.data, ...(test_environment!==undefined && {environment:test_environment}) };
  }
  if (event === 'started') {
    const { started_at, live_output, resolved } = object(input, [...common, 'started_at', 'live_output', 'resolved']);
    if (live_output !== undefined && live_output !== true) throw new ProjectError(400, 'Invalid output mode.');
    return { job, execution, event, started: timestamp(started_at), live: live_output === true, resolved: resolved === undefined ? undefined : parseStartResolution(resolved) };
  }
  if (event === 'output') {
    const { sequence_number, stream, content } = object(input, [...common, 'sequence_number', 'stream', 'content']);
    const bytes = output(content, blockLimit);
    if ((stream !== 'stdout' && stream !== 'stderr') || !bytes.length) {
      throw new ProjectError(400, 'Invalid output block.');
    }
    return { job, execution, event, sequence: sequence(sequence_number, 1), stream, content: bytes };
  }
  const fields = object(input, [
    ...common, 'finished_at', 'exit_code', 'failure', 'stdout_truncated', 'stderr_truncated', 'cancelled', 'launch_id',
    'turn_evidence', 'strict_review', 'administrative_detail', 'claude_preflight', 'ollama_preflight', 'ollama_detail', 'review_diagnostics', 'test_preflight', 'execution_preflight',
    ...((input as Record<string, unknown>).final_sequence === undefined ? ['stdout', 'stderr'] : ['final_sequence', 'session_id', 'result', 'usage', 'usage_events', 'code_candidate', 'review_candidate', 'package_commands', 'codex_finished_at']),
  ]);
  const { finished_at, codex_finished_at, exit_code, failure, stdout_truncated, stderr_truncated, final_sequence, session_id, result, cancelled, launch_id } = fields;
  const observation = fields.review_candidate;
  const codeCandidate = fields.code_candidate;
  const packageCommands = parsePackageCommands(fields.package_commands, true);
  if (codeCandidate !== undefined && (typeof codeCandidate !== 'string' || result === undefined || cancelled ||
      !/^(?:[a-f0-9]{40}:[a-f0-9]{40}|[a-f0-9]{64}:[a-f0-9]{64})$/.test(codeCandidate))) {
    throw new ProjectError(400, 'Invalid CODE candidate.');
  }
  if (observation !== undefined && (typeof observation !== 'string' || result === undefined ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64}):(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(observation))) {
    throw new ProjectError(400, 'Invalid review candidate.');
  }
  const processExit = typeof exit_code === 'number' && Number.isInteger(exit_code) && exit_code >= 0 && exit_code <= 255;
  const launchFailure = exit_code === null && [
    'codex_session_unavailable', 'codex_model_unavailable',
    'workspace_unavailable', 'sandbox_start_failed', 'codex_profile_unsupported',
    'codex_profile_external_tools', 'codex_profile_conflict',
  ].some(reason => reason === failure);
  const interrupted = final_sequence !== undefined && exit_code === null && failure === 'execution_interrupted';
  const protocolFailure = final_sequence !== undefined && exit_code === 0 && failure === 'codex_protocol_error';
  const sessionFailure = final_sequence !== undefined && processExit && failure === 'codex_session_unavailable';
  const cancelledBeforeStart = cancelled === true && exit_code === null && failure === null && final_sequence === 0;
  if (event !== 'finished' || !(cancelledBeforeStart || launchFailure || interrupted || protocolFailure || sessionFailure || (processExit && failure === null)) ||
      (cancelled !== undefined && (cancelled !== true || failure !== null || final_sequence === undefined ||
        (exit_code === null && !cancelledBeforeStart) ||
        (cancelledBeforeStart && (session_id !== undefined || stdout_truncated || stderr_truncated)))) ||
      (launch_id !== undefined && cancelled !== true) ||
      ((launchFailure || interrupted) && session_id !== undefined) ||
      (result !== undefined && (exit_code !== 0 || failure !== null || session_id === undefined)) ||
      typeof stdout_truncated !== 'boolean' || typeof stderr_truncated !== 'boolean') {
    throw new ProjectError(400, 'Invalid job result.');
  }
  const administrativeDetail = fields.administrative_detail === undefined ? null
    : jobText(fields.administrative_detail, 420, 'administrative diagnostic');
  if (administrativeDetail && (exit_code !== null || failure !== 'workspace_unavailable' || final_sequence !== 0)) {
    throw new ProjectError(400, 'Invalid administrative preflight diagnostic.');
  }
  const ollamaPreflight = ollamaBlocker.safeParse(fields.ollama_preflight).data;
  if (fields.ollama_preflight !== undefined && (!ollamaPreflight || failure !== 'sandbox_start_failed' ||
      exit_code !== null || final_sequence !== 0 || stdout_truncated || stderr_truncated || fields.claude_preflight !== undefined))
    throw new ProjectError(400, 'Invalid Ollama preflight diagnostic.');
  // F3: the agent's pre-spawn budget reports the measured input and the applicable num_ctx.
  const ollamaDetail = fields.ollama_detail === undefined ? undefined
    : jobText(fields.ollama_detail, 420, 'Ollama diagnostic');
  if (ollamaDetail !== undefined && (ollamaPreflight !== 'context_insufficient' || /[\r\n]/.test(ollamaDetail)))
    throw new ProjectError(400, 'Invalid Ollama preflight diagnostic.');
  const claudePreflight = claudeBlocker.safeParse(fields.claude_preflight).data;
  if (fields.claude_preflight !== undefined && (!claudePreflight || failure !== 'sandbox_start_failed' ||
      exit_code !== null || final_sequence !== 0 || stdout_truncated || stderr_truncated))
    throw new ProjectError(400, 'Invalid Claude Code preflight diagnostic.');
  // M140.40: the agent refused to start a model because a declared mandatory
  // test capability is unavailable. Infrastructure, not a candidate defect.
  const testPreflight = fields.test_preflight === undefined ? undefined
    : jobText(fields.test_preflight, 420, 'test environment diagnostic');
  if (testPreflight !== undefined && (!testPreflight.startsWith('Test environment ') || /[\r\n]/.test(testPreflight) ||
      failure !== 'workspace_unavailable' || exit_code !== null || (final_sequence !== undefined && final_sequence !== 0) ||
      fields.claude_preflight !== undefined || fields.ollama_preflight !== undefined || fields.administrative_detail !== undefined))
    throw new ProjectError(400, 'Invalid test environment preflight diagnostic.');
  const executionPreflight = fields.execution_preflight;
  if (executionPreflight !== undefined && (!isExecutionProblem(executionPreflight) ||
      !['sandbox_start_failed', 'codex_profile_unsupported', 'codex_profile_conflict', 'codex_profile_external_tools'].some(code => code === failure) ||
      exit_code !== null || final_sequence !== 0 || stdout_truncated || stderr_truncated ||
      claudePreflight || ollamaPreflight || testPreflight || administrativeDetail ||
      fields.stdout !== undefined || fields.stderr !== undefined || fields.usage !== undefined ||
      fields.usage_events !== undefined || fields.turn_evidence !== undefined)) {
    throw new ProjectError(400, 'Invalid execution preflight diagnostic.');
  }
  const reviewDiagnostics = parseReviewDiagnostics(fields.review_diagnostics);
  if (reviewDiagnostics && (final_sequence === undefined || observation !== undefined && reviewDiagnosticsWithholdEvidence(reviewDiagnostics))) {
    throw new ProjectError(400, 'Invalid private REVIEW test evidence.');
  }
  const finished = timestamp(finished_at);
  const codexFinished = codex_finished_at === undefined ? null : timestamp(codex_finished_at);
  if (codexFinished && (!processExit || codexFinished > finished)) throw new ProjectError(400, 'Invalid Codex completion time.');
  return { job, execution, event, cancelled: cancelled === true, launch: launch_id === undefined ? null : launchId(launch_id),
    finished, codexFinished, usage: parseUsage(fields.usage, fields.usage_events), exitCode: exit_code as number | null,
    administrativeDetail, ...(executionPreflight && { executionPreflight }), ...(ollamaPreflight && { ollamaPreflight }), ...(ollamaDetail && { ollamaDetail }), ...(claudePreflight && { claudePreflight }), ...(testPreflight && { testPreflight }), reviewDiagnostics, strictReview: parseStrictReview(fields.strict_review),
    turns: processExit && session_id !== undefined ? parseTurnEvidence(fields.turn_evidence) : null,
    failure: executorFailures.nullable().parse(failure), session: session_id === undefined ? null : id(session_id, 'session'),
    codeCandidate: codeCandidate ?? null, observation: observation ?? null,
    packageCommands, result: result === undefined ? null : jobText(result, codexResultLimit, 'Codex result'),
    stdoutTruncated: stdout_truncated, stderrTruncated: stderr_truncated,
    ...(final_sequence === undefined ? { stdout: output(fields.stdout), stderr: output(fields.stderr) }
      : { finalSequence: sequence(final_sequence, 0) }),
  };
}

const conflict = () => new ProjectError(409, 'Job status or output conflicts with the confirmed execution.');
export const testPreflightPrefix = 'Test environment · ';

export async function applyReport(client: Client, agent: string, report: Report): Promise<void | ProjectError> {
  // Reserve changes drain waiting jobs while holding the exclusive lock.
  if (report.event === 'launch' || report.event === 'finished') await lockWeeklyReserve(client);
  // Serialize final result adoption against acceptance for the same project.
  const usageReceipt = report.event === 'finished' &&
    (report.usage || report.session || report.failure === 'execution_interrupted') && await hasUsage(client);
  const metered = report.event === 'finished' && report.usage && usageReceipt;
  const owner = report.event === 'finished'
    ? (await client.query<{ id: string }>(
      `SELECT p.id FROM public.projects p JOIN public.jobs j ON j.project_id = p.id
       WHERE j.id = $1 AND j.execution_id = $2 AND j.assigned_agent_id = $3 AND j.job_type IN ('HELPER', 'REVIEW', 'CODE', 'VALIDATE') FOR UPDATE OF p`,
      [report.job, report.execution, agent])).rows[0]
    : undefined;
  if (report.event==='launch') {
    const {rows:[project]}=await client.query(`SELECT p.*,j.job_type FROM public.projects p JOIN public.jobs j ON j.project_id=p.id
      WHERE j.id=$1 AND j.execution_id=$2 AND j.assigned_agent_id=$3 FOR UPDATE OF p`,[report.job,report.execution,agent]);
    if (project?.job_type!=='HELPER' && project && await enforceReserve(client,project))
      return new ProjectError(425,'Weekly quota reserve reached.');
  }
  const { rows: [job] } = await client.query(
    `SELECT job_type, executor, to_jsonb(jobs)->'ai_profile'->>'provider' AS provider, status, ${report.event === 'started' ? `to_jsonb(jobs) -> 'start_resolution' AS resolution,
       to_jsonb(jobs) ? 'start_resolution' AS supports_resolution,` : ''}
       ${report.event === 'finished' ? `to_jsonb(jobs) ? 'turn_evidence' AS supports_turn_evidence,
       to_jsonb(jobs)->'start_resolution' AS resolved_at_start,
       ` : ''} model,reasoning_effort, to_jsonb(jobs)->>'milestone_run_id' AS run_id,
       coalesce(to_jsonb(jobs)->'token_usage'->'events',to_jsonb(jobs)->'token_usage'->'reported') AS reported,
       to_jsonb(jobs) ? 'finish_digest' AS digest_supported, to_jsonb(jobs)->>'finish_digest' AS finish_digest,definition_snapshot->>'expected_candidate' AS expected_candidate,
       to_jsonb(jobs)->'ai_profile' ? 'escalation' AS escalated, started_at, finished_at, exit_code, failure, stdout, stderr, stdout_truncated, stderr_truncated,
       to_jsonb(jobs)->'session_context'->>'session' AS observed_session, definition_snapshot->'session_binding' AS session_binding, session_id, resume_session_id, result, managed_execution, launch_id, cancel_requested_at,
       live_output, output_sequence, stdout_size, stderr_size, checkpoint_revision_id, git_operation_id,
       to_jsonb(jobs) ->> 'stdout_purged_at' AS stdout_purged_at,
       to_jsonb(jobs) ->> 'codex_profile' AS codex_profile,
       started_at <= $4::timestamptz AS finish_after_start,
       COALESCE((to_jsonb(jobs) ->> 'reported_finished_at')::timestamptz, finished_at) = $4::timestamptz AS finish_matches,
       COALESCE((to_jsonb(jobs) ->> 'codex_finished_at')::timestamptz = $5::timestamptz, true)
         AND started_at <= $5::timestamptz AS codex_time_valid,
       (to_jsonb(jobs) ->> 'codex_finished_at')::timestamptz = $5::timestamptz AS codex_time_matches
     FROM public.jobs WHERE id = $1 AND execution_id = $2 AND assigned_agent_id = $3
       AND NOT COALESCE((to_jsonb(jobs)->>'imported_history')::boolean,false)
       AND (job_type IN ('HELPER', 'CODE', 'VALIDATE') OR (job_type = 'REVIEW' AND git_operation_id IS NOT NULL)) FOR UPDATE`, [report.job, report.execution, agent, report.event === 'finished' ? report.finished : null,
      report.event === 'finished' ? report.codexFinished : null]);
  if (!job) throw new ProjectError(404, 'Assigned execution not found.');
  if (report.event === 'launch') {
    if (job.managed_execution && job.status === 'cancelled' && (!job.launch_id || job.launch_id === report.launch) && job.cancel_requested_at && !job.started_at)
      return new ProjectError(410, 'Execution was withdrawn before launch.');
    if (!job.managed_execution || job.status !== 'queued' || (job.launch_id && job.launch_id !== report.launch)) throw conflict();
    if (job.cancel_requested_at) return new ProjectError(410, 'Execution was cancelled before launch authorization.');
    // F2: the launch gate rechecks route eligibility under the launch lock.
    // Before a stored launch ID the loss is an audited terminal refusal. A
    // replay of a stored launch (lost reply, agent restart) waits instead and
    // keeps its launch ID, so a route that returns cannot cause a second spawn.
    let assignment: Awaited<ReturnType<typeof executionBinding>>;
    try {
      assignment = await executionBinding(client, report.job, agent);
    } catch (error) {
      if (!(error instanceof ProjectError)) throw error;
      // Keep the stored diagnostic in the supervisor format ("Ollama · reason\n")
      // that executorError classifies, as attachBinding does at reservation.
      const reason = error.message.trim();
      if (job.launch_id) return new ProjectError(425, reason + ' The stored launch waits for an eligible route.');
      await refuseDevelopment(client, report.job, 'codex_profile_unsupported', error.message);
      return new ProjectError(409, reason);
    }
    if (!isDeepStrictEqual(assignment?.selection, report.binding)) throw conflict();
    if (assignment && !(await client.query(
      `SELECT 1 FROM public.jobs j JOIN public.projects p ON p.id=j.project_id AND NOT p.readonly AND NOT p.archived
       JOIN public.workspaces w ON w.project_id=p.id AND w.id=j.workspace_id AND w.agent_id=j.assigned_agent_id
       WHERE j.id=$1 AND (j.job_type<>'HELPER' OR w.working_directory=j.working_directory) FOR SHARE OF p,w`, [report.job])).rowCount)
      throw conflict();
    if (assignment && job.job_type === 'HELPER') {
      const problem = await fixedProviderIssue(client, agent, assignment.selection);
      if (problem) {
        if (job.launch_id) return new ProjectError(425, problem);
        await refuseDevelopment(client, report.job, 'codex_profile_unsupported', problem);
        return new ProjectError(409, problem);
      }
    }
    if (job.job_type!=='HELPER') {
      const {rows:[binding]}=await client.query(`SELECT r.paused,r.stopped FROM public.jobs j ${milestoneBinding} WHERE j.id=$1`,[report.job]);
      if (!binding || binding.stopped) throw conflict();
      if (binding.paused) return new ProjectError(425,'Milestone paused.');
      const issue = job.job_type==='VALIDATE' ? await fixedProviderIssue(client,agent,assignment!.selection) : await providerIssue(client,report.job);
      if (issue) {
        if (job.launch_id) return new ProjectError(425,issue);
        await refuseDevelopment(client,report.job,'codex_profile_unsupported',issue);
        return new ProjectError(409,issue);
      }
    }
    if (!job.launch_id) {
      if (job.checkpoint_revision_id && await hasRevisionRestartSchema(client)) {
        const { rows: [revision] } = await client.query<{ discarded: boolean }>(
          `SELECT ${discardedRevisionSql('$1')} AS discarded`, [job.checkpoint_revision_id]);
        if (revision.discarded) throw new ProjectError(409, 'Jobs cannot be started for a discarded revision.');
      }
      if (!job.launch_id) await client.query('UPDATE public.jobs SET launch_id = $2 WHERE id = $1', [report.job, report.launch]);
    }
    return;
  }
  if (report.event === 'started') {
    if (job.executor !== 'shell' && !report.live) throw conflict();
    const resolved = report.resolved ? { ...report.resolved, execution_id: report.execution } : null;
    if (job.provider && resolved?.provider !== job.provider) throw conflict();
    if (job.escalated && (!resolved || resolved.model.source !== 'override' || resolved.reasoning_effort.source !== 'override')) throw conflict();
    if (resolved) {
      if (job.executor === 'shell' || !job.supports_resolution) throw conflict();
      for (const key of ['model', 'reasoning_effort'] as const) {
        const field = resolved[key];
        if (field.source === 'unknown') continue;
        if (field.source === 'override') {
          if (field.value !== job[key]) throw conflict();
        } else if (job[key] !== null || (job.resume_session_id !== null && !job.session_binding?.key)) throw conflict();
      }
    }
    if (job.started_at?.toISOString() === report.started && job.live_output === report.live &&
        isDeepStrictEqual(job.resolution, resolved)) return;
    if (job.status !== 'queued' || (job.managed_execution && !job.launch_id)) throw conflict();
    await client.query(`UPDATE public.jobs SET status = 'running', started_at = $2, live_output = $3
      ${resolved ? ', start_resolution = $4' : ''} WHERE id = $1`,
      [report.job, report.started, report.live, ...(resolved ? [resolved] : [])]);
    return;
  }
  if (report.event === 'output') {
    if (report.sequence <= job.output_sequence) {
      const { rows: [previous] } = await client.query(
        'SELECT stream, content FROM public.job_outputs WHERE job_id = $1 AND sequence_number = $2',
        [report.job, report.sequence]);
      if (previous?.stream === report.stream && previous.content.equals(report.content)) return;
      if (!previous && job.stdout_purged_at && report.stream === 'stdout') return;
      throw conflict();
    }
    if (!job.live_output || job.status !== 'running' || report.sequence !== job.output_sequence + 1 ||
        job[report.stream + '_size'] + report.content.length > outputLimit) throw conflict();
    await client.query('INSERT INTO public.job_outputs (job_id, sequence_number, stream, content) VALUES ($1, $2, $3, $4)',
      [report.job, report.sequence, report.stream, report.content]);
    await client.query(
      `UPDATE public.jobs SET output_sequence = $2, stdout_size = stdout_size + $3, stderr_size = stderr_size + $4 WHERE id = $1`,
      [report.job, report.sequence, report.stream === 'stdout' ? report.content.length : 0,
        report.stream === 'stderr' ? report.content.length : 0]);
    return;
  }


  const digest=assignmentDigest(canonicalJson(report));
  if (job.finish_digest) {
    if (digest===job.finish_digest) return;
    throw conflict();
  }
  const result=report.result;
  if (report.usage && (job.executor==='shell' || report.exitCode===null)) throw conflict();
  if (report.packageCommands || report.strictReview ||
      (report.codeCandidate && job.job_type!=='CODE') ||
      (report.observation && !['REVIEW','VALIDATE'].includes(job.job_type))) throw conflict();
  if (job.run_id && !job.cancel_requested_at && !report.cancelled) {
    if (!(await client.query(`SELECT FROM public.jobs j ${milestoneBinding} WHERE j.id=$1 AND NOT r.stopped`,[report.job])).rowCount)
      throw conflict();
    if (result && (job.job_type==='CODE' ? !report.codeCandidate : report.observation!==job.expected_candidate)) throw conflict();
    if (job.observed_session && report.session && job.observed_session!==report.session) throw conflict();
  }
  const live = 'finalSequence' in report;
  const interrupted = report.failure === 'execution_interrupted';
  if (interrupted && (!job.managed_execution || job.launch_id === null)) throw conflict();
  if (report.cancelled && (!job.managed_execution || !job.cancel_requested_at ||
      (job.launch_id !== null && job.launch_id !== report.launch) ||
      (report.exitCode !== null && job.launch_id === null))) throw conflict();
  if (job.executor !== 'shell'
    ? !live || (!report.cancelled && report.exitCode === 0 && report.failure === null && report.result === null)
    : report.session !== null || report.result !== null || report.failure === 'codex_protocol_error') throw conflict();
  const modelUnavailable = report.failure === 'codex_model_unavailable';
  if (modelUnavailable && (!(job.escalated || job.milestone_review) || !job.launch_id || !live || report.finalSequence !== 0 ||
      report.stdoutTruncated || report.stderrTruncated)) throw conflict();
  // Older schemas encode this preflight failure using a fixed diagnostic.
  const failure = modelUnavailable && !await hasExecutorContract(client) ? 'codex_profile_unsupported' : report.failure;
  if (report.administrativeDetail && !['administrative-review', 'development-db'].includes(job.codex_profile ?? '')) throw conflict();
  if (report.claudePreflight && (job.executor !== 'claude' || !job.launch_id)) throw conflict();
  if (report.ollamaPreflight && (job.executor !== 'ollama' || !job.launch_id)) throw conflict();
  if (report.executionPreflight && (job.executor !== 'codex' || !['CODE', 'REVIEW', 'VALIDATE'].includes(job.job_type) || !job.launch_id)) throw conflict();
  const preflightDiagnostic = report.executionPreflight ? Buffer.from(executionDiagnosticPrefix + report.executionPreflight + '\n')
    : report.ollamaPreflight ? Buffer.from('Ollama · ' + report.ollamaPreflight + '\n' +
      (report.ollamaDetail ? report.ollamaDetail + '\n' : ''))
    : report.claudePreflight ? Buffer.from('Claude Code · ' + report.claudePreflight + '\n')
    : report.testPreflight ? Buffer.from(testPreflightPrefix + report.testPreflight.slice('Test environment '.length) + '\n')
    : report.administrativeDetail ? Buffer.from(report.administrativeDetail) : null;
  const sessionUnavailable = report.failure === 'codex_session_unavailable';
  if (sessionUnavailable && (!job.resume_session_id || report.session === job.resume_session_id)) throw conflict();
  if (job.resume_session_id && !report.cancelled && report.exitCode !== null &&
      !sessionUnavailable && report.session !== job.resume_session_id) throw conflict();
  if (live ? report.finalSequence !== job.output_sequence : job.live_output) throw conflict();
  if (report.codexFinished && (job.executor === 'shell' || job.codex_profile !== 'isolated-tests' ||
      !job.codex_time_valid)) throw conflict();
  if (['completed','failed','cancelled'].includes(job.status)) {
    // Historical receipts predate finish_digest. Only acknowledge matching recorded fields.
    if (!job.run_id && job.finish_matches && job.live_output===live && (job.status==='cancelled')===report.cancelled &&
        job.exit_code===report.exitCode && job.failure===failure && job.session_id===report.session && job.result===result &&
        job.stdout_truncated===report.stdoutTruncated && job.stderr_truncated===report.stderrTruncated &&
        isDeepStrictEqual(job.reported ?? null,report.usage) && !report.codeCandidate && !report.observation &&
        !report.turns && !report.reviewDiagnostics && (!report.codexFinished || job.codex_time_matches) &&
        report.executionPreflight===storedExecutionProblem(job.stderr) &&
        (!preflightDiagnostic || job.stderr.equals(preflightDiagnostic)) &&
        (live || (job.stdout.equals(report.stdout) && job.stderr.equals(report.stderr)))) return;
    throw conflict();
  }
  if (job.resume_session_id && report.session && report.session !== job.resume_session_id) throw conflict();
  if (job.session_binding && report.session && !job.resume_session_id && (await client.query(
    `SELECT 1 FROM public.jobs j WHERE assigned_agent_id=$1 AND session_id=$2 AND id<>$3
      AND NOT COALESCE((to_jsonb(j)->>'imported_history')::boolean,false) LIMIT 1`,
    [agent, report.session, report.job])).rowCount) throw conflict();
  if (report.exitCode === null && !interrupted ? job.status !== 'queued'
    : job.status !== 'running' || job.live_output !== live || !job.finish_after_start) throw conflict();
  const test = job.codex_profile === 'isolated-tests' && await hasIsolatedTests(client)
    ? (await client.query<{ status: string; finished: boolean }>(
      'SELECT status, finished_at IS NOT NULL AS finished FROM public.isolated_test_jobs WHERE job_id = $1', [report.job])).rows[0]
    : undefined;
  if (test?.status === 'running' || (report.codexFinished && (!test || test.status === 'queued'))) throw conflict();
  const lifecycle = test && await hasIsolatedLifecycle(client);
  if (report.codexFinished && !lifecycle) throw conflict();
  const codexFinished = report.codexFinished ?? (lifecycle && test.finished && report.exitCode !== null ? report.finished : null);
  const completedAt = lifecycle
    ? 'GREATEST($3::timestamptz, (SELECT finished_at FROM public.isolated_test_jobs WHERE job_id = $1))'
    : '$3';
  const turns = job.supports_turn_evidence && job.executor !== 'shell' && report.turns &&
    bindTurnEvidence(report.turns, report.execution, job.resolved_at_start);
  await client.query(
    `UPDATE public.jobs SET status = $2, finished_at = ${completedAt}, exit_code = $4, failure = $5,
       stdout = CASE WHEN $10 THEN COALESCE((SELECT string_agg(content, ''::bytea ORDER BY sequence_number)
         FROM public.job_outputs WHERE job_id = $1 AND stream = 'stdout'), ''::bytea) ELSE $6 END,
       stderr = CASE WHEN $10 AND $7::bytea IS NULL THEN COALESCE((SELECT string_agg(content, ''::bytea ORDER BY sequence_number)
         FROM public.job_outputs WHERE job_id = $1 AND stream = 'stderr'), ''::bytea) ELSE $7 END,
       stdout_truncated = $8, stderr_truncated = $9, live_output = $10, session_id = $11, result = $12
       ${job.observed_session && job.observed_session !== report.session ? ', session_context = NULL' : ''}
       ${lifecycle ? ', codex_finished_at = COALESCE(codex_finished_at, $13::timestamptz), reported_finished_at = $3' : ''}
       ${turns ? `, turn_evidence = $${lifecycle ? 14 : 13}` : ''} WHERE id = $1`,
    [report.job, report.cancelled ? 'cancelled' : report.exitCode === 0 && report.failure === null ? 'completed' : 'failed', report.finished, report.exitCode,
      failure, live ? null : report.stdout, modelUnavailable ? modelConfirmationDiagnostic : preflightDiagnostic ?? (live ? null : report.stderr),
      report.stdoutTruncated, report.stderrTruncated, live, report.session, result,
      ...(lifecycle ? [codexFinished] : []), ...(turns ? [turns] : [])]);
  if (job.digest_supported) await client.query('UPDATE public.jobs SET observed_candidate=$2,finish_digest=$3 WHERE id=$1',
    [report.job,report.codeCandidate ?? report.observation,digest]);
  if (owner && metered && report.usage) {
    await recordUsage(client, owner.id, agent, report.job, report.session, job.resume_session_id, report.usage, job.executor);
  }
  if (job.run_id) await finishMilestoneJob(client,report.job);
  if (owner && report.result?.trim() && job.job_type === 'HELPER' && await hasAcceptanceSchema(client)) await purgeLateStdout(client, report.job, job.checkpoint_revision_id, owner.id);
}
