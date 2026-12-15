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
      throw new ProjectError(400, 'Invalid agent data.');
    }
    const fields = body.fields as Record<string, unknown>;
    if (typeof fields.agent_id !== 'string') throw new ProjectError(400, 'Invalid agent data.');
    validateId(fields.agent_id, 'agent');
    const agent = fields.agent_id.toLowerCase();
    if (reporting) {
      if (fields.event === 'workspace_path_checked') {
        if (!await withAgent(agent, token, undefined, async () => true)) return deny();
        reportWorkspacePathCheck(agent, agentDigest(token), fields);
        response.writeHead(204).end();
        return;
      }
      const confirmed = await withAgent(agent, token, undefined, client =>
        (fields.event === 'test_ready' || fields.event === 'test_finished') ? applyTestReport(client, agent, fields) :
        fields.event === 'git_finished' ? applyGitReport(client, agent, fields) :
        fields.event === 'release_finished' ? applyReleaseReport(client, agent, fields) :
        fields.event === 'acceptance_finished' ? applyAcceptanceReport(client, agent, fields) :
        fields.event === 'stdout_purged' ? confirmStdoutCleanup(client, agent, fields) : applyReport(client, agent, parseReport(fields)));
      if (!confirmed) return deny();
      response.writeHead(204).end();
      return;
    }
    const { agent_version, os_info, accept_jobs, accept_codex, manage_jobs, accept_git, accept_code, accept_review_resume, accept_codex_profiles, accept_development, accept_isolated_tests, accept_isolated_lifecycle, accept_revision_restart, accept_set_aside, manage_acceptance, accept_release, accept_verified_main, accept_workspace_path_check } = fields;
    if (Object.keys(fields).some(key => !['health', 'agent_id', 'agent_version', 'os_info', 'accept_jobs', 'accept_codex', 'manage_jobs', 'accept_git', 'accept_code', 'accept_review_resume', 'accept_codex_profiles', 'accept_development', 'accept_isolated_tests', 'accept_isolated_lifecycle', 'accept_revision_restart', 'accept_set_aside', 'manage_acceptance', 'accept_release', 'accept_verified_main', 'accept_workspace_path_check'].includes(key)) ||
        typeof agent_version !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9.+-]{0,63}$/.test(agent_version) ||
        typeof os_info !== 'string' || !/^[a-z0-9]{1,24}\/[a-z0-9]{1,24}$/.test(os_info) ||
        (accept_jobs !== undefined && typeof accept_jobs !== 'boolean') ||
        (accept_codex !== undefined && typeof accept_codex !== 'boolean') ||
        (manage_jobs !== undefined && typeof manage_jobs !== 'boolean') ||
        (accept_code !== undefined && typeof accept_code !== 'boolean') ||
        (accept_isolated_tests !== undefined && typeof accept_isolated_tests !== 'boolean') ||
        (accept_isolated_lifecycle !== undefined && typeof accept_isolated_lifecycle !== 'boolean') ||
        (accept_development !== undefined && typeof accept_development !== 'boolean') ||
        (accept_codex_profiles !== undefined && typeof accept_codex_profiles !== 'boolean') ||
        (accept_review_resume !== undefined && typeof accept_review_resume !== 'boolean') ||
        (accept_revision_restart !== undefined && typeof accept_revision_restart !== 'boolean') ||
        (accept_set_aside !== undefined && typeof accept_set_aside !== 'boolean') ||
        (accept_verified_main !== undefined && typeof accept_verified_main !== 'boolean') ||
        (accept_release !== undefined && typeof accept_release !== 'boolean') ||
        (accept_workspace_path_check !== undefined && typeof accept_workspace_path_check !== 'boolean') ||
        (manage_acceptance !== undefined && typeof manage_acceptance !== 'boolean') ||
        (manage_acceptance === true && manage_jobs !== true) ||
        (accept_git !== undefined && typeof accept_git !== 'boolean') || (accept_git === true && manage_jobs !== true)) {
      throw new ProjectError(400, 'Invalid agent data.');
    }
    const confirmed = await withAgent(agent, token, { version: agent_version, os: os_info, health: fields.health },
      async client => {
        const job = accept_jobs === true ? await reserveJob(client, agent, accept_codex === true, manage_jobs === true, accept_code === true, accept_review_resume === true, accept_codex_profiles === true, accept_isolated_lifecycle === true, accept_development === true) : undefined;
        if (manage_jobs !== true) return job ? { job } : undefined;
        const cancellations = await pendingCancellations(client, agent);
        const acceptanceEnabled = manage_acceptance === true && await hasAcceptanceSchema(client);
        const git_operation = accept_git === true
          ? (acceptanceEnabled ? await dispatchAcceptance(client, agent) : undefined)
             ?? (accept_release === true && await hasReleaseSchema(client) ? await dispatchRelease(client, agent) : undefined)
             ?? await dispatchGitOperation(client, agent, accept_revision_restart === true, accept_set_aside === true, accept_verified_main === true)
          : undefined;
        const cleanups = acceptanceEnabled ? await pendingStdoutCleanup(client, agent) : [];
        const storage_paths = await storagePaths(client, agent, fields.health);
        return (job || cancellations.length || git_operation || cleanups.length || storage_paths)
          ? { job, cancellations, git_operation, storage_paths, ...(cleanups.length ? { stdout_cleanups: cleanups } : {}) } : undefined;
      });
    if (!confirmed) return deny();
    const workspace_path_check = accept_workspace_path_check === true ? nextWorkspacePathCheck(agent, agentDigest(token)) : undefined;
    if (workspace_path_check) return json(response, 200, { ...confirmed.result, workspace_path_check });
    if (confirmed.result) return json(response, 200, manage_jobs === true ? confirmed.result : confirmed.result.job);
    response.writeHead(204).end();
  } catch (error) {
    if (error instanceof ProjectError) return json(response, error.status, { error: error.message });
    json(response, 503, { error: reporting ? 'Agent report temporarily unavailable.' : 'Agent pull temporarily unavailable.' });
  }
}
