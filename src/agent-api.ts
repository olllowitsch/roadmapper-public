import { parseTestProbe, type ProbeGate } from './execution-readiness.js';
import { capabilities } from './executors.js';
import { saveContext } from './session-context.js';
import { saveQuota } from './quota.js';
import { saveCatalog } from './ai-profiles.js';
import { applyTestReport } from './isolated-tests.js';
import { applyReleaseReport, dispatchRelease, hasReleaseSchema } from './product-releases.js';
import { applyAcceptanceReport, confirmStdoutCleanup, dispatchAcceptance, hasAcceptanceSchema, pendingStdoutCleanup } from './acceptance.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { applyGitReport, dispatchGitOperation } from './checkpoint-git.js';
import { agentDigest, agentToken, withAgent } from './agents.js';
import { applyReport, parseReport, pendingCancellations, reserveJob } from './jobs.js';
import { json, readFields } from './project-api.js';
import { storagePaths } from './health.js';
import { ProjectError, validateId } from './projects.js';
import { nextWorkspacePathCheck, reportWorkspacePathCheck } from './workspace-path-checks.js';
import { nextProjectImport, receiveProjectImport } from './project-import.js';
import { nextProjectExport, reportProjectExport } from './project-export.js';

export const agentPath = '/api/agent/v1/pull';
export const reportPath = '/api/agent/v1/report';

export async function handleAgent(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const reporting = request.url === reportPath;
  if (request.method !== 'POST') {
    response.setHeader('Allow', 'POST');
    return json(response, 405, { error: 'Use POST.' });
  }
  // The trusted HTTPS proxy overwrites this header on the loopback transport.
  if (request.headers['x-forwarded-proto'] !== 'https') {
    return json(response, 403, { error: reporting ? 'Agent report requires HTTPS.' : 'Agent pull requires HTTPS.' });
  }
  const deny = () => {
    response.setHeader('WWW-Authenticate', 'Bearer');
    json(response, 401, { error: 'Agent authentication failed.' });
  };
  const token = /^Bearer ([0-9a-f]{64})$/i.exec(request.headers.authorization ?? '')?.[1];
  if (!token || !agentToken.test(token)) return deny();
  if (request.headers['content-encoding'] !== undefined) {
    return json(response, 415, { error: 'Use uncompressed application/json.' });
  }
  try {
    const body = await readFields(request, response, reporting ? 'Agent result' : 'Agent');
    if (!body) return;
    if (!body.fields || typeof body.fields !== 'object' || Array.isArray(body.fields)) {
      throw new ProjectError(400,'Invalid agent data.');
    }
    const fields = body.fields as Record<string,unknown>;
    if (typeof fields.agent_id !== 'string') throw new ProjectError(400,'Invalid agent data.');
    validateId(fields.agent_id,'agent');
    const agent = fields.agent_id.toLowerCase();
    if (reporting) {
      if (fields.event === 'workspace_path_checked') {
        if (!await withAgent(agent, token, undefined, async () => true)) return deny();
        reportWorkspacePathCheck(agent, agentDigest(token), fields);
        response.writeHead(204).end();
        return;
      }
      if (fields.event === 'project_import' || fields.event === 'project_import_chunk') {
        if (!await withAgent(agent, token, undefined, async () => true)) return deny();
        const result = receiveProjectImport(agent, agentDigest(token), fields);
        if (result) json(response,200,result);
        else response.writeHead(204).end();
        return;
      }
      if (fields.event === 'project_export') {
        if (!await withAgent(agent, token, undefined, async () => true)) return deny();
        reportProjectExport(agent, agentDigest(token), fields);
        response.writeHead(204).end();
        return;
      }
      const received = Date.now();
      const confirmed = await withAgent(agent, token, undefined, client =>
        fields.event === 'context' ? saveContext(client, agent, fields) :
        fields.event === 'codex_quota' ? saveQuota(client, agent, fields, received) :
        fields.event === 'codex_models' ? saveCatalog(client, agent, fields.models) :
        (fields.event === 'test_ready' || fields.event === 'test_finished') ? applyTestReport(client, agent, fields) :
        fields.event === 'git_finished' ? applyGitReport(client, agent, fields) :
        fields.event === 'release_finished' ? applyReleaseReport(client, agent, fields) :
        fields.event === 'acceptance_finished' ? applyAcceptanceReport(client, agent, fields) :
        fields.event === 'stdout_purged' ? confirmStdoutCleanup(client, agent, fields) : applyReport(client, agent, parseReport(fields)));
      if (!confirmed) return deny();
      if (confirmed.result instanceof ProjectError) throw confirmed.result;
      response.writeHead(204).end();
      return;
    }
    const { agent_version, os_info, accept_jobs, accept_codex, manage_jobs, accept_git, accept_code, accept_review_resume, accept_codex_profiles, accept_development, accept_review_environment, accept_isolated_tests, accept_isolated_lifecycle, accept_revision_restart, accept_set_aside, manage_acceptance, accept_release, accept_verified_main, accept_workspace_path_check } = fields;
    const matrix = capabilities.safeParse(fields.executors === undefined ? [] : fields.executors);
    if ((fields.accept_milestone_run!==undefined && typeof fields.accept_milestone_run!=='boolean') ||
        (fields.accept_milestone_plan!==undefined && typeof fields.accept_milestone_plan!=='boolean') || !matrix.success || Object.keys(fields).some(key => !['accept_milestone_run','accept_milestone_plan','accept_test_probe', 'executors', 'accept_milestone_review', 'accept_roadmap_planner', 'accept_code_packages', 'accept_project_import', 'accept_project_export', 'accept_administrative_tests', 'accept_development_review', 'accept_model_escalation', 'accept_extended_sessions', 'accept_checkpoint_sessions', 'accept_coherent_prompt', 'accept_large_prompt', 'health', 'agent_id', 'agent_version', 'os_info', 'accept_jobs', 'accept_codex', 'manage_jobs', 'accept_git', 'accept_code', 'accept_review_resume', 'accept_codex_profiles', 'accept_development', 'accept_review_environment', 'accept_review_comparison', 'accept_code_base', 'accept_isolated_tests', 'accept_isolated_lifecycle', 'accept_revision_restart', 'accept_set_aside', 'manage_acceptance', 'accept_release', 'accept_verified_main', 'accept_git_recovery', 'accept_initial_git_retry', 'accept_private_batch', 'accept_workspace_path_check'].includes(key)) ||
        (fields.accept_test_probe !== undefined && typeof fields.accept_test_probe !== 'boolean') ||
        (fields.accept_milestone_review !== undefined && typeof fields.accept_milestone_review !== 'boolean') ||
        (fields.accept_code_packages !== undefined && typeof fields.accept_code_packages !== 'boolean') ||
        (fields.accept_project_import !== undefined && typeof fields.accept_project_import !== 'boolean') ||
        (fields.accept_project_export !== undefined && typeof fields.accept_project_export !== 'boolean') ||
        typeof agent_version !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9.+-]{0,63}$/.test(agent_version) ||
        typeof os_info !== 'string' || !/^[a-z0-9]{1,24}\/[a-z0-9]{1,24}$/.test(os_info) ||
        (fields.accept_model_escalation !== undefined && typeof fields.accept_model_escalation !== 'boolean') ||
        (fields.accept_extended_sessions !== undefined && typeof fields.accept_extended_sessions !== 'boolean') ||
        (fields.accept_checkpoint_sessions !== undefined && typeof fields.accept_checkpoint_sessions !== 'boolean') ||
        (fields.accept_coherent_prompt !== undefined && typeof fields.accept_coherent_prompt !== 'boolean') ||
        (fields.accept_large_prompt !== undefined && typeof fields.accept_large_prompt !== 'boolean') ||
        (accept_jobs !== undefined && typeof accept_jobs !== 'boolean') ||
        (accept_codex !== undefined && typeof accept_codex !== 'boolean') ||
        (manage_jobs !== undefined && typeof manage_jobs !== 'boolean') ||
        (accept_code !== undefined && typeof accept_code !== 'boolean') ||
        (accept_isolated_tests !== undefined && typeof accept_isolated_tests !== 'boolean') ||
        (accept_isolated_lifecycle !== undefined && typeof accept_isolated_lifecycle !== 'boolean') ||
        (fields.accept_roadmap_planner !== undefined && typeof fields.accept_roadmap_planner !== 'boolean') ||
        (fields.accept_code_base !== undefined && typeof fields.accept_code_base !== 'boolean') ||
        (fields.accept_review_comparison !== undefined && typeof fields.accept_review_comparison !== 'boolean') ||
        (accept_review_environment !== undefined && typeof accept_review_environment !== 'boolean') ||
        (accept_development !== undefined && typeof accept_development !== 'boolean') ||
        (fields.accept_administrative_tests !== undefined && typeof fields.accept_administrative_tests !== 'boolean') ||
        (fields.accept_development_review !== undefined && typeof fields.accept_development_review !== 'boolean') ||
        (accept_codex_profiles !== undefined && typeof accept_codex_profiles !== 'boolean') ||
        (accept_review_resume !== undefined && typeof accept_review_resume !== 'boolean') ||
        (accept_revision_restart !== undefined && typeof accept_revision_restart !== 'boolean') ||
        (accept_set_aside !== undefined && typeof accept_set_aside !== 'boolean') ||
        (accept_verified_main !== undefined && typeof accept_verified_main !== 'boolean') ||
        (fields.accept_private_batch !== undefined && typeof fields.accept_private_batch !== 'boolean') ||
        (fields.accept_initial_git_retry !== undefined && typeof fields.accept_initial_git_retry !== 'boolean') ||
        (fields.accept_git_recovery !== undefined && typeof fields.accept_git_recovery !== 'boolean') ||
        (accept_release !== undefined && typeof accept_release !== 'boolean') ||
        (accept_workspace_path_check !== undefined && typeof accept_workspace_path_check !== 'boolean') ||
        (manage_acceptance !== undefined && typeof manage_acceptance !== 'boolean') ||
        (manage_acceptance === true && manage_jobs !== true) ||
        (accept_git !== undefined && typeof accept_git !== 'boolean') || (accept_git === true && manage_jobs !== true)) {
      throw new ProjectError(400, 'Invalid agent data.');
    }
    const confirmed = await withAgent(agent, token, { version: agent_version, os: os_info, health: fields.health },
      async client => {
        await client.query('UPDATE public.agents SET executors=$2::jsonb WHERE id=$1 AND executors IS DISTINCT FROM $2::jsonb',
          [agent, JSON.stringify(matrix.data)]);
        if ((await client.query('SELECT 1 FROM public.schema_migrations WHERE version=46')).rowCount) {
          await client.query('UPDATE public.agents SET administrative_test_capability=$2 WHERE id=$1 AND administrative_test_capability IS DISTINCT FROM $2',
            [agent, fields.accept_administrative_tests === true]);
        }
        const gate: ProbeGate = {
          supported: fields.accept_test_probe === true,
          sample: parseTestProbe((fields.health as { test_probe?: unknown } | undefined)?.test_probe),
        };
        const job = accept_jobs === true ? await reserveJob(client, agent, accept_codex === true, manage_jobs === true,
          accept_code === true, fields.accept_roadmap_planner === true,
          fields.executors === undefined ? undefined : matrix.data, fields.accept_large_prompt === true, gate, fields.accept_milestone_plan === true, fields.accept_milestone_run === true) : undefined;
        if (manage_jobs !== true) return job ? { job } : undefined;
        const cancellations = await pendingCancellations(client, agent);
        const acceptanceEnabled = manage_acceptance === true && await hasAcceptanceSchema(client);
        const git_operation = accept_git === true
          ? (acceptanceEnabled && fields.accept_milestone_plan===true ? await dispatchAcceptance(client, agent, fields.accept_milestone_run===true) : undefined)
             ?? (accept_release === true && await hasReleaseSchema(client) ? await dispatchRelease(client, agent) : undefined)
             ?? (fields.accept_milestone_plan===true ? await dispatchGitOperation(client, agent, fields.accept_milestone_run===true) : undefined)
          : undefined;
        const cleanups = acceptanceEnabled ? await pendingStdoutCleanup(client, agent) : [];
        const storage_paths = await storagePaths(client, agent, fields.health);
        return (job || gate?.request || cancellations.length || git_operation || cleanups.length || storage_paths)
          ? { job, test_probe: gate?.request, cancellations, git_operation, storage_paths, ...(cleanups.length ? { stdout_cleanups: cleanups } : {}) } : undefined;
      });
    if (!confirmed) return deny();
    const workspace_path_check = accept_workspace_path_check === true ? nextWorkspacePathCheck(agent, agentDigest(token)) : undefined;
    const hasGit = confirmed.result && 'git_operation' in confirmed.result && confirmed.result.git_operation;
    const project_export = fields.accept_project_export === true && accept_git === true && !hasGit && !confirmed.result?.job
      ? nextProjectExport(agent, agentDigest(token)) : undefined;
    const project_import = fields.accept_project_import === true && accept_git === true && !hasGit && !confirmed.result?.job && !project_export
      ? nextProjectImport(agent,agentDigest(token)) : undefined;
    if (workspace_path_check || project_export || project_import) return json(response, 200, { ...confirmed.result, workspace_path_check, project_export, project_import });
    if (confirmed.result) return json(response, 200, manage_jobs === true ? confirmed.result : confirmed.result.job);
    response.writeHead(204).end();
  } catch (error) {
    if (error instanceof ProjectError) return json(response, error.status, { error: error.message });
    json(response, 503, { error: reporting ? 'Agent report temporarily unavailable.' : 'Agent pull temporarily unavailable.' });
  }
}
