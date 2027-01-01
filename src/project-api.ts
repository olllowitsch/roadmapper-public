import { saveProviderPolicy } from './provider-policy.js';
import { decideRoadmapPlanning, listRoadmapPlanning, openRoadmapPlanning, startRoadmapPlanning } from './roadmap-planner.js';
import { readMilestoneFindings } from './milestone-review.js';
import { milestoneDevelopment } from './development-runs.js';
import { addValidationSuggestion, backlogHistory, listBacklog, saveBacklog, transferBacklog } from './backlog.js';
import { readDashboard } from './dashboard.js';
import { checkRoadmapMove, moveRoadmap } from './roadmap-move.js';
import { handleNativeImport } from './project-import.js';
import { beginProjectExport, getProjectExport } from './project-export.js';
import { changeBudget, usageReport } from './usage.js';
import { getPreferences, profileState, savePreferences } from './ai-profiles.js';
import { readReviews } from './review.js';
import { requestProductRelease } from './product-releases.js';
import { projectWorkflow, openCheckpointAcceptance } from './roadmap.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import { validateId, changeProject, createProject, listProjects, setTestEnvironment, ProjectError } from './projects.js';
import { listContexts, openContext, saveContext } from './project-contexts.js';
import {
  createCheckpointVersion, createProductVersion, listProductVersions, listRevisionHistory, listRoadmap, roadmapJobIndex, suggestRoadmapNumber,
  openCheckpoint, openCheckpointGit, openMilestone, saveCheckpoint, saveMilestone,
} from './roadmap.js';

import { enqueueJob, previewJob, getJobs, getJobOutput, getJobResult, requestJobCancellation } from './jobs.js';
import { jobEvents } from './job-events.js';
import { agentDigest, changeAgent, createAgent, listAgents } from './agents.js';
import { listWorkspaces, removeWorkspace, saveWorkspace } from './workspaces.js';
import { activeSession } from './auth.js';
import { jobRequestBytes, sizeLabel } from './prompt-limits.js';
import { planRequestBytes } from './checkpoint-plans.js';
import { fixesRequestBytes } from './fixes-consolidation.js';
import { AgentProvisioningError, reportAgentProvisioningFailure } from './agent-provisioning-diagnostics.js';

const bodyLimits = { 'Native project package': 130 * 1024 * 1024, 'Project import targets': 128 * 1024, Backlog: 512 * 1024, Settings: 1024, Project: 4 * 1024, Workspace: 16 * 1024, Agent: 4 * 1024, 'Agent registration': 4 * 1024, 'Agent result': 1024 * 1024, Job: 64 * 1024, 'Job order': jobRequestBytes, Context: 2 * 1024 * 1024, Roadmap: 2 * 1024 * 1024,
  // M10.60: bounded milestone routes. config/roadmapper.nginx.conf uses the same values.
  'Checkpoint plan': planRequestBytes, Fixes: fixesRequestBytes, 'Development run': jobRequestBytes,
  'Operator input': 64 * 1024 };
export const httpBodyLimits: Readonly<Record<keyof typeof bodyLimits, number>> = bodyLimits;

export function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(body));
}

export async function readFields(
  request: IncomingMessage, response: ServerResponse, subject: keyof typeof bodyLimits = 'Project',
  reject?: (reason: 'invalid_content_type' | 'request_too_large' | 'invalid_json') => never,
): Promise<{ fields: unknown } | undefined> {
  if (request.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
    if (reject) reject('invalid_content_type');
    else json(response, 415, { error: 'Use application/json.' });
    return;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > bodyLimits[subject]) {
      response.setHeader('Connection', 'close');
      if (reject) reject('request_too_large');
      else json(response, 413, { error: `${subject} request is too large (received at least ${size} bytes). The HTTP body limit is ${sizeLabel(bodyLimits[subject])}.` });
      return;
    }
    chunks.push(chunk);
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
    return { fields: JSON.parse(text) };
  } catch {
    if (reject) reject('invalid_json');
    throw new ProjectError(400, `Invalid ${subject.toLowerCase()} data.`);
  }
}

export function agentRegistrationFailure(response: ServerResponse, failure: AgentProvisioningError): void {
  const { status, body } = reportAgentProvisioningFailure('register', failure);
  if (!response.destroyed) json(response, status, body);
}

async function registerAgent(request: IncomingMessage, response: ServerResponse, sessionId: string): Promise<void> {
  let phase: 'request_read_failed' | 'session_check_failed' | 'registration_prepare_failed' = 'request_read_failed';
  try {
    const body = await readFields(request, response, 'Agent registration', reason => {
      throw new AgentProvisioningError(reason);
    });
    if (!body) return;
    phase = 'session_check_failed';
    if (!await activeSession(sessionId)) throw new AgentProvisioningError('session_expired');
    phase = 'registration_prepare_failed';
    json(response, 201, await createAgent(body.fields, sessionId));
  } catch (error) {
    agentRegistrationFailure(response,
      error instanceof AgentProvisioningError ? error : new AgentProvisioningError(phase));
  }
}

export async function handleProjectApi(
  request: IncomingMessage, response: ServerResponse, sessionId: string,
): Promise<boolean> {
  const path = request.url ?? '';
  const authorized = () => activeSession(sessionId);
  async function mutationFields(subject?: keyof typeof bodyLimits) {
    const body = await readFields(request, response, subject);
    if (!body || await authorized()) return body;
    json(response, 401, { error: 'Operator session is no longer active.' });
  }
  try {
    if (await handleNativeImport(request,response,sessionId)) return true;
    const exportRoute = /^\/api\/projects\/([^/?]+)\/export(?:\/([^/?]+)(\/download)?)?$/.exec(path);
    if (exportRoute) {
      const [, project, id, download] = exportRoute;
      response.setHeader('Cache-Control', 'no-store');
      if (!id && request.method === 'POST') {
        const body = await mutationFields();
        if (body) json(response, 202, await beginProjectExport(project, sessionId, body.fields));
        return true;
      }
      if (id && request.method === 'GET') {
        const result = getProjectExport(project, id, sessionId, response, Boolean(download));
        if (result) json(response, 200, result);
        return true;
      }
    }
    if (request.method === 'GET' && path === '/api/dashboard') {
      json(response, 200, await readDashboard());
      return true;
    }
    if (request.method === 'GET' && (path === '/api/projects' || path === '/api/projects?includeArchived=true')) {
      json(response, 200, await listProjects(path.endsWith('?includeArchived=true')));
      return true;
    }
    if (request.method === 'POST' && path === '/api/projects') {
      const body = await mutationFields();
      if (body) json(response, 201, await createProject(body.fields));
      return true;
    }

    if (path === '/api/agents' && request.method === 'GET') {
      json(response, 200, await listAgents());
      return true;
    }
    if (path === '/api/agents' && request.method === 'POST') {
      await registerAgent(request, response, sessionId);
      return true;
    }

    const lifecycle = /^\/api\/agents\/([^/?]+)\/(rotate|disable)$/.exec(path);
    if (lifecycle && request.method === 'POST') {
      const [, id, action] = lifecycle;
      validateId(id, 'agent');
      const body = await readFields(request, response, 'Agent');
      if (!body) return true;
      if (!body.fields || typeof body.fields !== 'object' || Array.isArray(body.fields) || Object.keys(body.fields).length) {
        throw new ProjectError(400, 'Send an empty JSON object.');
      }
      try {
        const token = action === 'rotate' ? randomBytes(32).toString('hex') : null;
        await changeAgent(id, token ? agentDigest(token) : null, sessionId);
        if (token) json(response, 200, { id, token });
        else response.writeHead(204).end();
      } catch (error) {
        if (!(error instanceof AgentProvisioningError)) throw error;
        const failure = reportAgentProvisioningFailure(action === 'rotate' ? 'rotate' : 'disable', error);
        json(response, failure.status, failure.body);
      }
      return true;
    }

    const reviews = /^\/api\/projects\/([^/?]+)\/(revisions|milestone-runs)\/([^/?]+)\/reviews(?:\/([^/?]+))?$/.exec(path);
    if (reviews && request.method === 'GET') {
      json(response, 200, await readReviews(reviews[1], reviews[2] === 'revisions' ? reviews[3] : { milestone_run_id: reviews[3] }, reviews[4]));
      return true;
    }

    const usage = /^\/api\/projects\/([^/?]+)\/usage$/.exec(path);
    if (usage && request.method === 'GET') {
      json(response, 200, await usageReport(usage[1]));
      return true;
    }
    if (usage && request.method === 'PUT') {
      const body = await mutationFields();
      if (body) json(response, 200, await changeBudget(usage[1], body.fields));
      return true;
    }
    const environment = /^\/api\/projects\/([^/?]+)\/test-environment$/.exec(path);
    if (environment && request.method === 'PUT') {
      const body = await mutationFields();
      if (body) json(response, 200, await setTestEnvironment(environment[1], body.fields, sessionId));
      return true;
    }
    const workflow = /^\/api\/projects\/([^/?]+)\/auto-workflow$/.exec(path);
    if (workflow && request.method === 'GET') {
      json(response, 200, await projectWorkflow(workflow[1]));
      return true;
    }
    if (workflow && request.method === 'PUT') {
      const body = await mutationFields();
      if (body) json(response, 200, await projectWorkflow(workflow[1], body.fields));
      return true;
    }
    const policy = /^\/api\/projects\/([^/?]+)\/provider-policy$/.exec(path);
    if (policy && request.method === 'PUT') {
      const body = await mutationFields('Job');
      if (body) json(response, 200, await saveProviderPolicy(policy[1], body.fields));
      return true;
    }
    const preferences = /^\/api\/projects\/([^/?]+)\/ai-profiles(?:\/([^/?]+))?$/.exec(path);
    if (preferences && !preferences[2] && request.method === 'GET') {
      json(response, 200, await profileState(preferences[1]));
      return true;
    }
    if (preferences && preferences[2] && request.method === 'GET') {
      json(response, 200, await getPreferences(preferences[1], preferences[2]));
      return true;
    }
    if (preferences && !preferences[2] && request.method === 'PUT') {
      const body = await mutationFields('Job');
      if (body) json(response, 200, await savePreferences(preferences[1], body.fields));
      return true;
    }
    const preview = /^\/api\/projects\/([^/?]+)\/revisions\/([^/?]+)\/jobs\/preview$/.exec(path);
    if (preview && request.method === 'POST') {
      const body = await mutationFields('Job order');
      if (body) json(response, 200, await previewJob(preview[1], preview[2], body.fields));
      return true;
    }
    const addSuggestion = /^\/api\/projects\/([^/?]+)\/milestone-runs\/([^/?]+)\/jobs\/([^/?]+)\/suggestions\/([^/?]+)\/backlog$/.exec(path);
    if (addSuggestion && request.method === 'POST') {
      const [, project, run, job, index] = addSuggestion;
      const body = await mutationFields();
      if (!body) return true;
      if (!body.fields || typeof body.fields !== 'object' || Array.isArray(body.fields) || Object.keys(body.fields).length)
        throw new ProjectError(400, 'Send an empty JSON object.');
      json(response, 200, await addValidationSuggestion(project, run, job, index, sessionId));
      return true;
    }
    const jobs = /^\/api\/projects\/([^/?]+)\/(revisions|milestone-runs)\/([^/?]+)\/jobs(?:\/([^/?]+)(?:\/(cancel|output|result))?)?(?:\?(.*))?$/.exec(path);
    if (jobs) {
      const [, project, collection, id, job, action, search] = jobs;
      const target = collection === 'revisions' ? id : { milestone_run_id: id };
      if (search !== undefined && action !== 'output') throw new ProjectError(400, 'Invalid job selection.');
      if (job && action === 'cancel' && request.method === 'POST') {
        json(response, 200, await requestJobCancellation(project, target, job));
        return true;
      }
      if (job && action === 'output' && request.method === 'GET') {
        const params = new URLSearchParams(search);
        for (const [key, value] of params) {
          if (!['after_sequence','limit'].includes(key) || params.getAll(key).length !== 1 || !/^\d+$/.test(value))
            throw new ProjectError(400, 'Invalid output page.');
        }
        json(response, 200, await getJobOutput(project, target, job,
          Number(params.get('after_sequence') ?? 0), Number(params.get('limit') ?? 1)));
        return true;
      }
      if (job && action === 'result' && request.method === 'GET') {
        json(response, 200, await getJobResult(project, target, job));
        return true;
      }
      if (!action && request.method === 'GET') {
        response.setHeader('Vary', 'Accept');
        if (request.headers.accept === 'text/event-stream') {
          if (request.headers['x-forwarded-proto'] !== 'https') {
            json(response, 403, { error: 'Job events require HTTPS.' });
          } else {
            await jobEvents(response, project, target, job, authorized);
          }
        } else {
          json(response, 200, await getJobs(project, target, job));
        }
        return true;
      }
      if (!job && typeof target === 'string' && request.method === 'POST') {
        const body = await mutationFields('Job order');
        if (body) json(response, 201, await enqueueJob(project, target, body.fields));
        return true;
      }
      return false;
    }

    const workspace = /^\/api\/projects\/([^/?]+)\/workspaces(?:\/([^/?]+))?$/.exec(path);
    if (workspace) {
      const [, projectId, id] = workspace;
      if (request.method === 'GET' && !id) {
        json(response, 200, await listWorkspaces(projectId));
        return true;
      }
      if (request.method === (id ? 'PUT' : 'POST')) {
        const body = await mutationFields('Workspace');
        if (body && !response.destroyed) {
          const cancellation = new AbortController();
          const cancel = () => cancellation.abort();
          response.once('close', cancel);
          try {
            json(response, id ? 200 : 201, await saveWorkspace(projectId, body.fields, { sessionId }, id, cancellation.signal));
          } finally {
            response.off('close', cancel);
          }
        }
        return true;
      }
      if (request.method === 'DELETE' && id) {
        await removeWorkspace(projectId, id);
        response.writeHead(204).end();
        return true;
      }
      return false;
    }

    const backlog = /^\/api\/projects\/([^/?]+)\/backlog(?:\/([^/?]+))?$/.exec(path);
    if (backlog) {
      const [, project, id] = backlog;
      if (id === 'transfer' && request.method === 'POST') {
        const body = await mutationFields('Backlog');
        if (body) json(response, 200, await transferBacklog(project, body.fields));
        return true;
      }
      if (request.method === 'GET') {
        json(response, 200, id ? await backlogHistory(project, id) : await listBacklog(project));
        return true;
      }
      if (request.method === (id ? 'PUT' : 'POST')) {
        const body = await mutationFields('Backlog');
        if (body) json(response, id ? 200 : 201, await saveBacklog(project, body.fields, id));
        return true;
      }
      return false;
    }

    const context = /^\/api\/projects\/([^/?]+)\/contexts(?:\/([^/?]+))?$/.exec(path);
    if (context) {
      const [, projectId, id] = context;
      if (request.method === 'GET') {
        json(response, 200, id ? await openContext(projectId, id) : await listContexts(projectId));
        return true;
      }
      if (request.method === (id ? 'PUT' : 'POST')) {
        const body = await mutationFields('Context');
        if (body) json(response, id ? 200 : 201, await saveContext(projectId, body.fields, id));
        return true;
      }
      return false;
    }

    const publish = /^\/api\/projects\/([^/?]+)\/versions\/([^/?]+)\/release$/.exec(path);
    if (publish && request.method === 'POST') {
      const body = await mutationFields();
      if (!body) return true;
      const fields = body.fields as { attempt?: unknown } | null;
      if (!fields || typeof fields !== 'object' || Array.isArray(fields) ||
          Object.keys(fields).some(key => key !== 'attempt') ||
          ('attempt' in fields && (typeof fields.attempt !== 'number' || !Number.isInteger(fields.attempt) ||
            fields.attempt < 1 || fields.attempt > 2147483647))) {
        throw new ProjectError(400, 'Invalid release request.');
      }
      json(response, 202, await requestProductRelease(publish[1], publish[2], fields.attempt as number | undefined));
      return true;
    }

    const productVersions = /^\/api\/projects\/([^/?]+)\/versions$/.exec(path);
    if (productVersions && request.method === 'GET') {
      json(response, 200, await listProductVersions(productVersions[1]));
      return true;
    }
    if (productVersions && request.method === 'POST') {
      const body = await mutationFields();
      if (body) json(response, 201, await createProductVersion(productVersions[1], body.fields));
      return true;
    }

    const queryStart = path.indexOf('?');
    const pathname = queryStart < 0 ? path : path.slice(0, queryStart);
    const query = new URLSearchParams(queryStart < 0 ? '' : path.slice(queryStart + 1));
    function view(...allowed: ('version' | 'revision' | 'view' | 'include')[]): (string | undefined)[] {
      if ([...query.keys()].some((key) => !allowed.some((name) => name === key) || query.getAll(key).length > 1)) {
        throw new ProjectError(400, 'Invalid roadmap selection.');
      }
      return allowed.map((key) => query.get(key) ?? undefined);
    }


    const development = /^\/api\/projects\/([^/?]+)\/milestones\/([^/?]+)\/development$/.exec(pathname);
    if (development && (request.method==='GET' || request.method==='POST')) {
      const [version] = view('version');
      if (!version) throw new ProjectError(400,'Select a product version.');
      const body = request.method==='POST' ? await mutationFields('Development run') : undefined;
      if (body || request.method==='GET') json(response,200,await milestoneDevelopment(
        development[1],development[2],version,body?.fields,sessionId));
      return true;
    }
    const findings = /^\/api\/projects\/([^/?]+)\/milestones\/([^/?]+)\/review-findings$/.exec(pathname);
    if (findings && request.method === 'GET') {
      json(response, 200, await readMilestoneFindings(findings[1], findings[2], ...view('version')));
      return true;
    }

    const planning = /^\/api\/projects\/([^/?]+)\/planning-reviews(?:\/([^/?]+)(?:\/proposals\/([AR]-[0-9]+))?)?$/.exec(pathname);
    if (planning) {
      view();
      const [, project, review, proposal] = planning;
      response.setHeader('Cache-Control', 'no-store');
      if (request.method === 'GET' && !proposal) {
        json(response, 200, review ? await openRoadmapPlanning(project, review) : await listRoadmapPlanning(project));
        return true;
      }
      if (request.method === 'POST' && (!review || proposal)) {
        const body = await mutationFields('Roadmap');
        if (body) json(response, review ? 200 : 201, review
          ? await decideRoadmapPlanning(project, review, proposal, body.fields, sessionId)
          : await startRoadmapPlanning(project, body.fields, sessionId));
        return true;
      }
    }

    const tree = /^\/api\/projects\/([^/?]+)\/roadmap(\/code-jobs)?$/.exec(pathname);
    if (tree && request.method === 'GET') {
      const [version, mode, include] = view('version', 'view', 'include');
      if (mode !== undefined && mode !== 'changes') throw new ProjectError(400, 'Invalid roadmap view.');
      if (include !== undefined && (include !== 'code-jobs' || tree[2])) {
        throw new ProjectError(400, 'Invalid roadmap include.');
      }
      const branches = await listRoadmap(tree[1], version, Boolean(tree[2]) || include === 'code-jobs', mode === 'changes');
      json(response, 200, tree[2] ? roadmapJobIndex(branches) : branches);
      return true;
    }

    const suggestion = /^\/api\/projects\/([^/?]+)\/milestones(?:\/([^/?]+)\/checkpoints)?\/next-number$/.exec(pathname);
    if (suggestion && request.method === 'GET') {
      view();
      json(response, 200, await suggestRoadmapNumber(suggestion[1], suggestion[2]));
      return true;
    }
    const move = /^\/api\/projects\/([^/?]+)\/milestones\/([^/?]+)(?:\/checkpoints\/([^/?]+))?\/move$/.exec(pathname);
    if (move && queryStart < 0) {
      const [, project, milestone, checkpoint] = move;
      if (request.method === 'GET') {
        json(response, 200, await checkRoadmapMove({ project, milestone, checkpoint }));
        return true;
      }
      if (request.method === 'POST') {
        const body = await mutationFields();
        if (body) json(response, 200, await moveRoadmap({ project, milestone, checkpoint }, body.fields, sessionId));
        return true;
      }
    }
    const roadmap = /^\/api\/projects\/([^/?]+)\/milestones(?:\/([^/?]+)(\/checkpoints(?:\/([^/?]+)(?:\/(history|versions|git|acceptance))?)?)?)?$/.exec(pathname);
    if (roadmap) {
      const [, projectId, milestoneId, checkpoints, checkpointId, action] = roadmap;
      const itemId = checkpoints ? checkpointId : milestoneId;
      if (action === 'acceptance' && request.method === 'GET') {
        json(response, 200, await openCheckpointAcceptance(projectId, milestoneId, checkpointId, ...view('version', 'revision')));
        return true;
      }
      if (action === 'git' && request.method === 'GET') {
        json(response, 200, await openCheckpointGit(projectId, milestoneId, checkpointId, ...view('version', 'revision')));
        return true;
      }
      if (action === 'history' && request.method === 'GET') {
        json(response, 200, await listRevisionHistory(projectId, milestoneId, checkpointId, ...view('version')));
        return true;
      }
      if (action === 'versions' && request.method === 'POST' && queryStart < 0) {
        const body = await mutationFields();
        if (body) json(response, 201, await createCheckpointVersion(projectId, milestoneId, checkpointId, body.fields));
        return true;
      }
      if (action) return false;
      if (request.method === 'GET' && itemId) {
        json(response, 200, checkpoints ? await openCheckpoint(projectId, milestoneId, itemId, ...view('version', 'revision'))
          : await openMilestone(projectId, itemId, ...view('version')));
        return true;
      }
      if (request.method === (itemId ? 'PUT' : 'POST') && queryStart < 0) {
        const body = await mutationFields('Roadmap');
        if (body) json(response, itemId ? 200 : 201, checkpoints
          ? await saveCheckpoint(projectId, milestoneId, body.fields, itemId)
          : await saveMilestone(projectId, body.fields, itemId));
        return true;
      }
      return false;
    }

    const match = /^\/api\/projects\/([^/?]+)(?:\/(archive|restore))?$/.exec(path);
    if (!match) return false;
    const [, id, action] = match;
    if (request.method === 'PUT' && !action) {
      const body = await mutationFields();
      if (body) json(response, 200, await changeProject(id, { action: 'edit', fields: body.fields }));
      return true;
    }
    if (request.method === 'POST' && (action === 'archive' || action === 'restore')) {
      json(response, 200, await changeProject(id, { action }));
      return true;
    }
    return false;
  } catch (error) {
    if (!(error instanceof ProjectError)) throw error;
    json(response, error.status, { error: error.message });
    return true;
  }
}
