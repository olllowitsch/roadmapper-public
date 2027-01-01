import { z } from 'zod';
import { activeAgentJobs } from './agents.js';
import { withDatabase } from './database.js';
import { milestoneDevelopment, requireEditableMilestone } from './development-runs.js';
import { canCancelJob, jobTarget, requireJobTarget } from './jobs.js';
import { readValidationReport } from './milestone-validation.js';
import type { OperatorActor } from './operator-actor.js';
import { executeOperator, operatorPolicy, requestApproval } from './operator-approval.js';
import { isMilestoneStep, stepBlocker } from './operator-milestones.js';
import { ProjectError, requireArchivable, validateId } from './projects.js';
import { previewProductRelease, requireNoRelease } from './product-releases.js';
import { supportsProjectExport } from './project-export-data.js';
import { supportsProjectImport } from './project-import-data.js';
import { openCheckpoint, openMilestone } from './roadmap.js';
import { checkRoadmapMove } from './roadmap-move.js';
import { requireNoWorkspaceJobs } from './workspaces.js';

type Permission = 'read' | 'write' | 'operator' | 'ui';
type Action = {
  name: string; effect: string; permission: Permission; schema: z.ZodObject; reason?: string;
  run?: (args: unknown, actor: OperatorActor) => Promise<unknown>;
};
const envelope = z.strictObject({
  mode: z.enum(['list', 'describe', 'request_approval', 'execute']),
  action: z.string().min(1).optional().describe('Registered name from list. Required except for list.'),
  args: z.record(z.string(), z.unknown()).optional().describe('Selection for discovery, exact action parameters for execution.'),
  confirm: z.literal(true).optional().describe('Required to execute a write explicitly requested by the operator.'),
  request_id: z.uuid().optional().describe('Confirm mode only. Use the approved request for these exact arguments once.'),
});
export const operatorCommand = envelope.shape;
const selection = z.strictObject({
  project_id: z.guid().optional(), milestone_id: z.guid().optional(), project_version_id: z.guid().optional(),
  checkpoint_id: z.guid().optional(), revision_id: z.guid().optional(), job_id: z.guid().optional(), milestone_run_id: z.guid().optional(),
  workspace_id: z.guid().optional(), agent_id: z.guid().optional(),
  context_id: z.guid().optional(), review_id: z.guid().optional(), entry_id: z.string().optional(),
  proposal_id: z.string().optional(), export_id: z.guid().optional(), import_id: z.guid().optional(),
  id: z.guid().nullable().optional(), generation: z.int().nonnegative().optional(), candidate: z.string().nullable().optional(),
});

function invalid(error: z.ZodError): never {
  const issue = error.issues[0];
  const field = issue.path.length ? ' at ' + issue.path.join('.') : '';
  throw new ProjectError(400, 'Invalid parameters' + field + '. ' +
    (issue.code === 'unrecognized_keys' ? 'Unexpected field.' : issue.message) + ' Use describe for the accepted fields.');
}

const nativeTransfer = new Map([
  ['begin_project_export', supportsProjectExport], ['get_project_export', supportsProjectExport],
  ['confirm_project_import', supportsProjectImport], ['get_project_import', supportsProjectImport],
]);
async function transferSchema() {
  return withDatabase(2000, async client =>
    (await client.query('SELECT max(version) AS version FROM public.schema_migrations')).rows[0].version as number);
}

async function discovery(entries: Action[], args: Record<string, unknown>, describe: boolean) {
  const policy = entries.some(entry => entry.permission === 'operator')
    ? await operatorPolicy().catch(() => undefined) : undefined;
  const target = typeof args.target === 'object' && args.target !== null ? args.target as Record<string, unknown> : args;
  const { project_id: project, milestone_id: milestone, project_version_id: version } = target;
  if (typeof project === 'string') validateId(project, 'project');
  const owner = typeof project === 'string' ? await withDatabase(2000, async client =>
    (await client.query<{id:string; readonly:boolean; archived:boolean}>(
      'SELECT id,readonly,archived FROM public.projects WHERE id=$1', [project])).rows[0]) : undefined;
  const names = new Set(entries.map(entry => entry.name));
  const issues = new Map<string,string>();
  if (entries.some(entry => nativeTransfer.has(entry.name))) {
    const installed = await transferSchema().catch(() => undefined);
    for (const [name, supported] of nativeTransfer) {
      if (!installed) issues.set(name, 'Cannot determine the native package schema.');
      else if (!supported(installed)) issues.set(name, 'Native project packages do not support schema ' + installed + '.');
    }
  }
  const check = async (actions: string[], probe: () => Promise<string | undefined | void>) => {
    if (!actions.some(name => names.has(name))) return;
    let issue;
    try {
      issue = await probe();
    } catch (error) {
      if (!(error instanceof ProjectError)) throw error;
      issue = error.message;
    }
    if (issue) for (const name of actions) issues.set(name, issue);
  };
  let run: Awaited<ReturnType<typeof milestoneDevelopment>> | undefined;
  const unavailable = (reason: string) => ({ status: 'unavailable', reason });
  const missing = (reason: string) => ({ status: 'context_required', reason });
  const { agent_id: agent, workspace_id: workspace } = target;
  if (typeof agent === 'string') await check(['disable_agent'], () => withDatabase(2000, async client => {
    if (!(await client.query('SELECT 1 FROM public.agents WHERE id=$1', [agent])).rowCount) return 'Agent not found.';
    if ((await activeAgentJobs(client, agent)).rowCount) return 'This agent still has active jobs.';
  }));
  if (owner && typeof workspace === 'string') {
    await check(['remove_workspace', 'update_workspace', 'get_ai_profiles', 'set_ai_profiles'], () => withDatabase(2000, async client => {
      validateId(workspace, 'workspace');
      if (!(await client.query('SELECT 1 FROM public.workspaces WHERE project_id=$1 AND id=$2', [owner.id, workspace])).rowCount)
        return 'Workspace not found in this project.';
      if (names.has('remove_workspace')) {
        await check(['remove_workspace'], async () => {
          await requireNoWorkspaceJobs(client, owner.id, workspace);
          if ((await client.query('SELECT 1 FROM public.git_operations WHERE workspace_id=$1 LIMIT 1', [workspace])).rowCount)
            return 'This workspace is referenced by Git history.';
        });
      }
    }));
  }
  if (owner) await check(['archive_project'], () => withDatabase(2000, client => requireArchivable(client, owner.id)));
  if (owner && typeof version === 'string') {
    await check(['preview_product_release', 'release_product_version'], async () => {
      const current = await previewProductRelease(owner.id, version);
      if (args.target_commit !== undefined && (args.target_commit !== current.target_commit ||
          args.attempt !== ('attempt' in current ? current.attempt : undefined)))
        return 'Release target or attempt changed.';
    });
    if (typeof milestone === 'string') await check(['get_development_run', ...[...names].filter(isMilestoneStep)], async () => {
      run = await milestoneDevelopment(owner.id, milestone, version);
    });
  }
  const { checkpoint_id: checkpoint, revision_id: revision, job_id: job } = target;
  if (owner && typeof milestone === 'string') {
    await check(['create_checkpoint', 'create_checkpoint_version', 'transfer_backlog'], async () => {
      validateId(milestone, 'milestone');
      if (typeof version === 'string') validateId(version, 'product version');
      await withDatabase(2000, async client => {
        await requireEditableMilestone(client, owner.id, milestone, typeof version === 'string' ? version : undefined);
        await requireNoRelease(client, owner.id);
      });
    });
    await check(['preview_roadmap_move', 'move_roadmap'], async () =>
      (await checkRoadmapMove({ project: owner.id, milestone, checkpoint: typeof checkpoint === 'string' ? checkpoint : undefined }))
        .available ? undefined : 'Roadmap moves are unavailable on this schema.');
    await check(['update_milestone'], async () => (await openMilestone(owner.id, milestone)).editable
      ? undefined : 'This milestone has a protected definition.');
    if (typeof checkpoint === 'string') await check(['update_checkpoint'], async () => {
      const current = await openCheckpoint(owner.id, milestone, checkpoint, typeof version === 'string' ? version : undefined);
      if (!current.editable || (revision && current.revision_id !== revision)) return 'Select the current editable Concept.';
    });
  }
  const jobActions = entries.filter(entry => entry.schema.shape.milestone_run_id).map(entry => entry.name);
  const selectedRun = target.milestone_run_id;
  if (owner && typeof selectedRun === 'string' && typeof job === 'string') {
    await check(['add_validation_suggestion'], () => withDatabase(2000, async client => {
      const report = await readValidationReport(client, owner.id, selectedRun, job);
      if (!report?.suggestions.length) return 'Select a VALIDATE report with suggestions.';
      if (typeof target.suggestion_index === 'number' && !report.suggestions[target.suggestion_index])
        return 'Select a suggestion in this report.';
    }));
  }
  if (owner && (typeof revision === 'string' || typeof selectedRun === 'string')) {
    await check(jobActions, async () => {
      const scope = jobTarget({ revision_id: typeof revision === 'string' ? revision : undefined,
        milestone_run_id: typeof selectedRun === 'string' ? selectedRun : undefined });
      if (typeof scope !== 'string') await withDatabase(2000, async client => {
        await requireJobTarget(client, owner.id, scope);
        if (typeof job === 'string') {
          const { rows: [found] } = await client.query('SELECT job_type FROM public.jobs WHERE project_id=$1 AND milestone_run_id=$2 AND id=$3',
            [owner.id, scope.milestone_run_id, job]);
          if (!found) throw new ProjectError(404, 'Job not found in this run.');
          if (found.job_type !== 'REVIEW') issues.set('get_review_evidence', 'Select a REVIEW job.');
        }
      });
      if (typeof job === 'string') await check(['cancel_job'], async () => await canCancelJob(owner.id, scope, job)
        ? undefined : 'This job is no longer cancellable.');
    });
  }
  function availability({ name, schema, permission, reason }: Action) {
    if (permission === 'operator') {
      if (!policy || policy.available === false) return unavailable('Cannot read MCP permissions. Check the service and migration 075.');
      if (policy.mode === 'deny') return unavailable('Deny mode restricts this action to the browser.');
    }
    if (reason || issues.has(name)) return unavailable(reason ?? issues.get(name)!);
    const bound = schema.shape.project_id ?? schema.shape.target;
    if (bound && !bound.isOptional() && !project) return missing('Select a project_id.');
    if (bound && project && !owner) return unavailable('Project not found.');
    const transient = name === 'start_planning_review' && !args.profile;
    if (bound && owner && !transient && (permission !== 'read' || name === 'get_job_preview' || name === 'check_roadmap_move')) {
      if (owner.readonly) return unavailable('Project is read-only.');
      if (owner.archived !== (name === 'restore_project')) return unavailable(owner.archived
        ? 'Restore the archived project before making changes.' : 'The project is already active.');
    }
    const fields = schema.shape.target instanceof z.ZodObject ? schema.shape.target.shape : schema.shape;
    if (fields.milestone_run_id && !selectedRun && !revision && fields.revision_id) return missing('Select milestone_run_id or revision_id.');
    const absent = Object.keys(fields).filter(key => key.endsWith('_id') && key !== 'request_id' &&
      !fields[key].isOptional() && target[key] === undefined);
    if (absent.length) return missing('Select ' + absent.join(', ') + '.');
    if (isMilestoneStep(name)) {
      if (!run) return missing('Select project_id, milestone_id and project_version_id.');
      const reason = stepBlocker(name, run, args);
      if (reason) return unavailable(reason);
    }
    if (permission === 'operator' && policy?.mode === 'confirm')
      return { status: 'approval_required', reason: 'Use request_approval for these exact arguments. One-time browser approval has no time limit and can be revoked.' };
    if (permission === 'operator')
      return { status: 'available', reason: 'Execute with confirm=true only on explicit operator order for this exact action. Omit request_id.' };
    return { status: 'available' };
  }
  return entries.map(entry => ({
    name: entry.name, effect: entry.effect, permission: entry.permission,
    availability: { ...availability(entry), ...(entry.permission === 'operator' && { mode: policy?.mode }) },
    ...(describe ? { parameters: z.toJSONSchema(entry.schema, { io: 'input' }) } :
      { fields: Object.keys(entry.schema.shape) }),
  }));
}

export class OperatorActions {
  private readonly entries = new Map<string, Action>();

  constructor(private readonly requireMcpCredential: () => Promise<void>, private readonly principal: string) {}

  add<S extends z.ZodRawShape>(name: string, effect: string, permission: Permission, shape: S,
    run?: (args: z.output<z.ZodObject<S>>, actor: OperatorActor) => Promise<unknown>, reason?: string) {
    if (this.entries.has(name) || !/^[a-z][a-z0-9_]*$/.test(name) ||
        (permission === 'ui' ? run || !reason : !run)) throw new Error('Invalid or duplicate operator action: ' + name);
    const schema = z.strictObject(shape);
    this.entries.set(name, { name, effect, permission, schema, reason,
      run: run && ((args, session) => run(args as z.output<typeof schema>, session)) });
  }

  async dispatch({ mode, action, args = {}, confirm, request_id }: z.output<typeof envelope>) {
    if (mode !== 'execute' && (confirm || request_id)) throw new ProjectError(400, 'Confirm only on execution.');
    if (mode === 'list') {
      if (action) throw new ProjectError(400, 'Use describe to select an action.');
      const context = selection.safeParse(args);
      if (!context.success) invalid(context.error);
      return { actions: await discovery([...this.entries.values()], context.data, false) };
    }
    const entry = action && this.entries.get(action);
    if (!entry) throw new ProjectError(404, 'Unknown operator action. Use list to discover actions.');
    if (mode === 'describe') {
      const shape = entry.schema.shape;
      const partial = shape.target instanceof z.ZodObject
        ? entry.schema.extend({target: shape.target.partial()}).partial() : entry.schema.partial();
      const context = partial.safeParse(args);
      if (!context.success) invalid(context.error);
      return (await discovery([entry], context.data, true))[0];
    }
    const run = entry.run;
    if (entry.permission === 'ui' || !run) throw new ProjectError(403, entry.reason!);
    const parsed = entry.schema.safeParse(args);
    if (!parsed.success) invalid(parsed.error);
    const input = parsed.data;
    const operator = entry.permission === 'operator';
    if (!operator && (mode === 'request_approval' || request_id)) throw new ProjectError(400, 'This action does not use a decision request.');
    if (mode === 'execute' && entry.permission !== 'read') {
      if (!confirm) throw new ProjectError(403, 'Explicit operator request required. Set confirm=true only for the agreed action.');
    } else if (confirm) throw new ProjectError(400, 'Omit confirm on a read.');
    if (entry.permission !== 'read') await this.requireMcpCredential();
    if (!operator) return { action, result: await run(input, '') };
    const order = { principal: this.principal, action: entry.name, args: input, check: this.requireMcpCredential };
    const supported = nativeTransfer.get(entry.name);
    if (supported && !supported(await transferSchema())) throw new ProjectError(409, 'Native project packages are unavailable on this schema.');
    if (mode === 'request_approval') return requestApproval(order, entry.effect);
    return { action, result: await executeOperator(order, request_id, actor => run(input, actor)) };
  }
}
