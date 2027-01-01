import { z } from 'zod';
import { AgentProvisioningError, reportAgentProvisioningFailure } from './agent-provisioning-diagnostics.js';
import { changeAgent } from './agents.js';
import { profileBatch, profileState, savePreferences } from './ai-profiles.js';
import { readDashboard } from './dashboard.js';
import { getSystemHealth } from './health.js';
import { jobTarget } from './jobs.js';
import { instanceSettings, saveInstanceSettings } from './instance-settings.js';
import { readMilestoneFindings } from './milestone-review.js';
import type { OperatorActions } from './operator-actions.js';
import type { OperatorActor } from './operator-actor.js';
import { operatorMode } from './operator-approval.js';
import { beginProjectExport, projectExportStatus } from './project-export.js';
import { confirmProjectImport, importConfirmation, projectImportStatus } from './project-import.js';
import { readImportOrigin } from './project-import-data.js';
import { ProjectError, setTestEnvironment } from './projects.js';
import { providerPolicy, saveProviderPolicy } from './provider-policy.js';
import { quotaSources } from './quota.js';
import { readReviews } from './review.js';
import { checkRoadmapMove, moveRoadmap } from './roadmap-move.js';
import {
  decideRoadmapPlanning, decisionRequest, listRoadmapPlanning, openRoadmapPlanning, reviewRequest, startRoadmapPlanning,
} from './roadmap-planner.js';
import { listRoadmap, roadmapJobIndex, openCheckpointAcceptance, openCheckpointGit, suggestRoadmapNumber } from './roadmap.js';
import { systemStatus } from './system-status.js';
import { changeBudget } from './usage.js';
import { removeWorkspace } from './workspaces.js';

const project = { project_id: z.guid() };
const milestone = { ...project, milestone_id: z.guid() };
const version = { project_version_id: z.guid().optional() };
const checkpoint = { ...milestone, checkpoint_id: z.guid(), ...version, revision_id: z.guid().optional() };
const source = { ...milestone, checkpoint_id: z.guid().optional() };
const destination = {
  project_id: z.guid(), project_version_id: z.guid(),
  milestone_id: z.guid().optional().describe('Required only when moving an individual checkpoint.'),
};
const review = { ...project, review_id: z.uuid() };
const exportTicket = { ...project, export_id: z.uuid().describe('Ticket from begin_project_export.') };
const importTicket = { import_id: z.uuid().describe('Ticket from the browser upload in this session.') };

function packageSession(actor: OperatorActor) {
  if (typeof actor !== 'string') throw new ProjectError(403, 'Native file transfers require the original browser session.');
  return actor;
}

// Additional operator functions use the same domain handlers as the HTTP routes.
export function registerOperatorCatalog(actions: OperatorActions) {
  actions.add('get_status', 'Read database connectivity, migration status and installation build.', 'read', {},
    async () => (await systemStatus()).body);
  actions.add('get_system_health', 'Read host health, backup time and optional project storage.', 'read',
    { project_id: z.guid().optional() }, ({ project_id }) => getSystemHealth(project_id));
  actions.add('get_dashboard', 'Read dashboard activity and navigation targets.', 'read', {}, readDashboard);
  actions.add('get_codex_quota', 'Read quota observations for enabled agents.', 'read', {}, quotaSources);
  actions.add('get_instance_settings', 'Read the instance name and fixed weekly quota reserve.', 'read', {}, instanceSettings);
  actions.add('set_instance_settings', 'Set the name or weekly reserve. Raising the reserve can stop automatic work.', 'operator',
    { instance_name: z.string().optional(), weekly_reserve_percent: z.int().min(0).max(100).optional() },
    saveInstanceSettings);
  actions.add('disable_agent', 'Disable agent access. Active work must finish first.', 'operator',
    { agent_id: z.guid() }, async ({ agent_id }, session) => {
      try {
        await changeAgent(agent_id, null, session);
        return { agent_id, enabled: false };
      } catch (error) {
        if (!(error instanceof AgentProvisioningError)) throw error;
        const { status, body } = reportAgentProvisioningFailure('disable', error);
        throw new ProjectError(status === 401 || status === 404 || status === 409 ? status : 503, body.error);
      }
    });
  actions.add('remove_workspace', 'Remove an unreferenced workspace assignment. Files remain on the host.', 'operator',
    { ...project, workspace_id: z.guid() }, async ({ project_id, workspace_id }) => {
      await removeWorkspace(project_id, workspace_id);
      return { project_id, workspace_id, removed: true };
    });
  actions.add('set_test_environment', 'Link a separate test environment project or clear the link with null.', 'operator',
    { ...project, test_environment_project_id: z.guid().nullable() },
    ({ project_id, ...fields }, session) => setTestEnvironment(project_id, fields, session));
  actions.add('get_import_origin', 'Read the source manifest and import date of a native project.', 'read',
    project, async ({ project_id }) => {
      const origin = await readImportOrigin(project_id);
      return origin && { manifest: origin.manifest, imported_at: origin.imported_at };
    });
  actions.add('begin_project_export', 'Prepare a native package including sensitive Git history and job text. Export v1 requires schema 048–056.',
    'operator', { ...project, acknowledge_sensitive_content: z.literal(true) },
    ({ project_id, ...input }, actor) => beginProjectExport(project_id, packageSession(actor), input));
  actions.add('get_project_export', 'Check the export in its approving session. Open the ready download path in that browser only.',
    'operator', exportTicket, async ({ project_id, export_id }, session) => {
      const status = projectExportStatus(project_id, export_id, packageSession(session));
      return { ...status, ...(status.state === 'ready' && { download_path: `/api/projects/${project_id}/export/${export_id}/download` }) };
    });
  actions.add('get_project_import', 'Check a browser-staged native import in the same session.', 'operator', importTicket,
    async ({ import_id }, actor) => projectImportStatus(import_id, packageSession(actor)));
  actions.add('confirm_project_import', 'Import the browser-staged package to the approved agents and directories. Import v1 requires schema 049–056.',
    'operator', { ...importTicket, ...importConfirmation.shape },
    ({ import_id, ...input }, actor) => confirmProjectImport(import_id, packageSession(actor), input));
  actions.add('get_ai_profile_state', 'Read saved AI defaults, session modes and optional revision overrides.', 'read',
    { ...project, revision_id: z.guid().optional() }, ({ project_id, revision_id }) => profileState(project_id, revision_id));
  actions.add('set_ai_profiles', 'Save project roles together using the workspace, agent and expected binding from get_ai_profiles.',
    'write', { ...project, ...profileBatch.shape }, ({ project_id, ...fields }) => savePreferences(project_id, fields));
  actions.add('set_provider_policy', 'Approve provider access, data transfer and limits, or disable with null. Supply the previous approval ID or null.',
    'operator', { ...project, previous: z.uuid().nullable(), policy: providerPolicy.nullable() },
    ({ project_id, ...fields }) => saveProviderPolicy(project_id, fields));
  actions.add('set_usage_budget', 'Set a token target. Null milestone selects the project and null limit clears the target.', 'write',
    { ...project, milestone: z.guid().nullable(), limit: z.int().positive().nullable() },
    ({ project_id, ...fields }) => changeBudget(project_id, fields));

  actions.add('suggest_roadmap_number', 'Suggest the next milestone number or a checkpoint number under the supplied milestone.', 'read',
    { ...project, milestone_id: z.guid().optional() }, ({ project_id, milestone_id }) => suggestRoadmapNumber(project_id, milestone_id));
  actions.add('list_roadmap_code_jobs', 'Read development jobs by milestone and historical jobs by checkpoint, optionally with the complete roadmap tree.', 'read',
    { ...project, ...version, changes_only: z.boolean().optional(), include_roadmap: z.boolean().optional() },
    async ({ project_id, project_version_id, changes_only, include_roadmap }) => {
      const branches = await listRoadmap(project_id, project_version_id, true, changes_only);
      return include_roadmap ? branches : roadmapJobIndex(branches);
    });
  actions.add('get_checkpoint_git', 'Read the latest Git operation for a checkpoint revision.', 'read', checkpoint,
    a => openCheckpointGit(a.project_id, a.milestone_id, a.checkpoint_id, a.project_version_id, a.revision_id));
  actions.add('get_checkpoint_acceptance', 'Read recorded acceptance and integration evidence for a checkpoint revision.', 'read',
    checkpoint, a => openCheckpointAcceptance(a.project_id, a.milestone_id, a.checkpoint_id, a.project_version_id, a.revision_id));
  actions.add('list_reviews', 'Read the reviews of one milestone_run_id or revision_id.', 'read',
    { ...project, milestone_run_id: z.guid().optional(), revision_id: z.guid().optional() },
    args => readReviews(args.project_id, jobTarget(args)));
  actions.add('get_milestone_review_findings', 'Read milestone REVIEW findings, optionally filtered by product version.', 'read',
    { ...milestone, ...version }, a => readMilestoneFindings(a.project_id, a.milestone_id, a.project_version_id));
  actions.add('check_roadmap_move', 'Check eligibility to move a milestone or one checkpoint.', 'read', source,
    a => checkRoadmapMove({ project: a.project_id, milestone: a.milestone_id, checkpoint: a.checkpoint_id }));
  actions.add('preview_roadmap_move', 'Preview the destination and return a confirmation bound to the approving session or Permit identity.', 'operator',
    { ...source, destination: z.strictObject(destination) }, (a, session) =>
      moveRoadmap({ project: a.project_id, milestone: a.milestone_id, checkpoint: a.checkpoint_id }, a.destination, session));
  actions.add('move_roadmap', 'Move the previewed milestone or checkpoint with the same destination and authorization identity.', 'operator',
    { ...source, destination: z.strictObject(destination), confirmation: z.string().regex(/^[a-f0-9]{64}$/) }, (a, session) =>
      moveRoadmap({ project: a.project_id, milestone: a.milestone_id, checkpoint: a.checkpoint_id },
        { ...a.destination, confirmation: a.confirmation }, session));

  actions.add('list_planning_reviews', 'List recorded roadmap planning reviews.', 'read', project,
    ({ project_id }) => listRoadmapPlanning(project_id));
  actions.add('get_planning_review', 'Read a planning review, its proposals, decisions and freshness.', 'read', review,
    ({ project_id, review_id }) => openRoadmapPlanning(project_id, review_id));
  actions.add('start_planning_review', 'Evaluate a roadmap scope. Supplying a profile also queues a model review.', 'operator',
    { ...project, ...reviewRequest.shape }, ({ project_id, ...fields }, session) => startRoadmapPlanning(project_id, fields, session));
  actions.add('decide_planning_proposal', 'Adopt or reject a proposal, or apply a test to an editable draft plan.', 'operator',
    { ...review, proposal_id: z.string().regex(/^[AR]-[0-9]+$/), decision: decisionRequest },
    (a, session) => decideRoadmapPlanning(a.project_id, a.review_id, a.proposal_id, a.decision, session));

  // Describe visible targets without accepting passwords, cookies, scripts or package contents.
  function interactive(name: string, effect: string, reason: string, shape: z.ZodRawShape = {}) {
    actions.add(name, effect, 'ui', shape, undefined, reason);
  }
  const browser = 'Authentication and session control require the operator’s browser.';
  interactive('set_mcp_operator_mode', 'Set the instance-wide policy for operator actions. Changing it invalidates outstanding requests.',
    'Only the signed-in operator can change this mode in General Settings → MCP.', { mode: operatorMode });
  interactive('login', 'Sign in with the operator password in the browser.', browser);
  interactive('logout', 'End the current session.', browser);
  interactive('list_operator_sessions', 'Inspect signed-in sessions.', browser);
  interactive('revoke_operator_session', 'Revoke a listed operator session.', browser, { session_id: z.uuid() });
  const credentials = 'The one-time credential must be delivered directly to the operator.';
  interactive('register_agent', 'Register a new agent.', credentials, { name: z.string(), hostname: z.string() });
  interactive('rotate_agent_token', 'Replace an agent credential immediately.', credentials, { agent_id: z.guid() });
  const download = 'Retrieve release files directly over trusted HTTPS.';
  const release = { version: z.string().describe('Installed Roadmapper version in the archive name.') };
  interactive('download_agent', 'Download the agent archive.', download, release);
  interactive('download_agent_checksum', 'Download the archive checksum.', download, release);
  const script = 'Enter shell scripts only in the interactive job form.';
  const shell = { ...project, revision_id: z.guid(), workspace_id: z.guid(), title: z.string(),
    job_type: z.literal('HELPER'), executor: z.literal('shell') };
  interactive('preview_shell_job', 'Preview a shell assignment.', script, shell);
  interactive('enqueue_shell_job', 'Queue a shell assignment.', script, { ...shell, preview_hash: z.string() });
  const files = 'Native packages can contain sensitive job text and Git history. Transfer files only in the approving browser session.';
  interactive('preview_project_import', 'Select a local native package file for upload and inspection.', files);
  interactive('download_project_export', 'Download the verified native project package.', files, exportTicket);
}
