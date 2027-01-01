import { createHash } from 'node:crypto';
import { withDatabase } from './database.js';
import { ProjectError } from './projects.js';

const projectScope = 'x.project_id=$1';
const milestoneScope = 'x.milestone_id IN (SELECT id FROM milestones WHERE project_id=$1)';
const versionScope = 'x.project_version_id IN (SELECT id FROM project_versions WHERE project_id=$1)';
const jobScope = 'x.job_id IN (SELECT id FROM jobs WHERE project_id=$1)';
const gitScope = 'x.git_operation_id IN (SELECT id FROM git_operations WHERE project_id=$1)';
const workspaceScope = 'x.workspace_id IN (SELECT id FROM workspaces WHERE project_id=$1)';
const tables = [
  ['projects', 'x.id=$1', "(to_jsonb(x) #- '{ai_profiles,provider_policy}') - ARRAY['quota_source','quota_pause','quota_acknowledged_stop','review_policy']"],
  ['project_contexts', projectScope],
  ['milestones', projectScope, "to_jsonb(x) - ARRAY['review_policy','workflow']"],
  ['checkpoints', milestoneScope, "to_jsonb(x) - 'checkpoint_review'"],
  ['project_versions', projectScope],
  ['checkpoint_versions', versionScope],
  ['checkpoint_revisions', 'x.checkpoint_version_id IN (SELECT cv.id FROM checkpoint_versions cv JOIN project_versions pv ON pv.id=cv.project_version_id WHERE pv.project_id=$1)',
    `to_jsonb(x) - 'batch_invalidated' - CASE WHEN to_jsonb(x)->>'advisory_visual_review' IS NULL
       THEN ARRAY['advisory_visual_review'] ELSE ARRAY[]::text[] END
       - CASE WHEN to_jsonb(x)->>'development_plan' IS NULL THEN ARRAY['development_plan'] ELSE ARRAY[]::text[] END
       - CASE WHEN to_jsonb(x)->>'plan_release' IS NULL THEN ARRAY['plan_release'] ELSE ARRAY[]::text[] END`],
  ['workspaces', projectScope, "to_jsonb(x) - 'correct_retries'"],
  ['backlog_revisions', projectScope],
  ['git_operations', projectScope],
  ['checkpoint_acceptances', gitScope],
  ['product_releases', projectScope],
  ['jobs', projectScope, `to_jsonb(x) - ARRAY['launch_id','imported_history'] ||
    jsonb_build_object('auto_review', x.auto_review - 'resume', 'retry_decision', x.retry_decision - 'resume')`],
  ['job_outputs', jobScope],
  ['isolated_test_plans', workspaceScope],
  ['isolated_test_jobs', jobScope],
] as const;

const dataLimit = 32 * 1024 * 1024;
type Row = Record<string, unknown> & { id: string };
type Assignment = Row & { agent_id: string; workspace_directory: string; repository_path: string; main_branch: string };
export type ExportRepository = {
  agent: string; directory: string; repository: string;
  main: Record<string, string[]>; tags: Record<string, string>;
  objects: Record<string, 'commit' | 'tree'>;
  revisions: Record<string, { base: string | null; required: boolean }>;
};

const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

export const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');

export function planExportRepositories(rows: Record<string, Row[]>): ExportRepository[] {
  const sources = new Map<string, ExportRepository>();
  function repository(source: Assignment) {
    const key = source.agent_id + ':' + source.repository_path;
    let entry = sources.get(key);
    if (!entry) {
      entry = { agent: source.agent_id, directory: source.workspace_directory, repository: source.repository_path,
        main: Object.create(null), tags: Object.create(null), objects: Object.create(null), revisions: Object.create(null) };
      sources.set(key, entry);
    }
    if (!source.main_branch || entry.directory !== source.workspace_directory) {
      throw new ProjectError(409, 'Git history has an inconsistent workspace assignment.');
    }
    entry.main[source.main_branch] ??= [];
    return entry;
  }
  function object(entry: ExportRepository, value: unknown, type: 'commit' | 'tree') {
    if (value == null) return;
    if (typeof value !== 'string' || !oid.test(value) || (entry.objects[value] && entry.objects[value] !== type)) {
      throw new ProjectError(409, 'Git history contains an inconsistent object reference.');
    }
    entry.objects[value] = type;
  }
  const ops = rows.git_operations as Assignment[];
  const byOperation = new Map(ops.map(row => [row.id, row]));
  const completed = new Set(rows.checkpoint_acceptances.filter(row => row.state === 'completed').map(row => row.git_operation_id));
  const replaced = new Set(ops.filter(row => row.status === 'succeeded').map(row => row.replaces_operation_id));
  for (const workspace of rows.workspaces) {
    if (workspace.repository_path) repository({ ...workspace, workspace_directory: workspace.working_directory } as Assignment);
  }
  for (const row of ops) {
    const entry = repository(row);
    object(entry, row.base_commit, 'commit');
    object(entry, row.expected_base, 'commit');
    const revision = String(row.revision_id);
    const needed = row.status === 'succeeded' && !replaced.has(row.id) && !completed.has(row.id) &&
      byOperation.get(String(row.replaces_operation_id))?.revision_id !== row.revision_id;
    const previous = entry.revisions[revision];
    entry.revisions[revision] = { required: needed || previous?.required === true,
      base: (needed ? row.base_commit : previous?.base ?? row.base_commit) as string | null };
  }
  for (const row of rows.checkpoint_acceptances) {
    const operation = byOperation.get(String(row.git_operation_id));
    if (!operation) throw new ProjectError(409, 'Acceptance history has no Git assignment.');
    const entry = repository(operation);
    for (const key of ['base_commit', 'candidate_head', 'target_commit']) object(entry, row[key], 'commit');
    for (const key of ['candidate_tree', 'target_tree']) object(entry, row[key], 'tree');
    if (row.state === 'completed') entry.main[operation.main_branch].push(String(row.target_commit));
  }
  for (const row of rows.product_releases as Assignment[]) {
    const entry = repository(row);
    object(entry, row.target_commit, 'commit');
    entry.main[row.main_branch].push(String(row.target_commit));
    entry.tags[String(row.git_tag)] = String(row.target_commit);
  }
  for (const job of rows.jobs) {
    if (!job.git_operation_id) continue;
    const operation = byOperation.get(String(job.git_operation_id));
    if (!operation) throw new ProjectError(409, 'Job history has no Git assignment.');
    const entry = repository(operation);
    const snapshot = job.definition_snapshot as Record<string, unknown> | null;
    object(entry, snapshot?.code_base, 'commit');
    object(entry, snapshot?.review_base, 'commit');
    for (const pair of [snapshot?.expected_candidate, (job.review_binding as Row | null)?.candidate,
      snapshot?.package_execution ? null : (job.auto_review as Row | null)?.output_candidate]) {
      if (pair == null) continue;
      const parts = typeof pair === 'string' ? pair.split(':') : [];
      if (parts.length !== 2) throw new ProjectError(409, 'Job history contains an invalid candidate identity.');
      object(entry, parts[0], 'commit');
      object(entry, parts[1], 'tree');
    }
  }
  return [...sources.values()];
}

export const supportsProjectExport = (version: number) => [48, 49, 50, 51, 52, 53, 54, 55, 56].includes(version);

export async function exportSnapshot(project: string) {
  return withDatabase(15_000, async client => {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await client.query("SET LOCAL bytea_output = 'hex'; SET LOCAL TIME ZONE 'UTC'");
    const { rows: [{ version }] } = await client.query<{ version: number }>('SELECT max(version) AS version FROM public.schema_migrations');
    if (!supportsProjectExport(version)) throw new ProjectError(409, 'Project export v1 requires Roadmapper schema 048 through 056.');
    if (version >= 52 && (await client.query(`SELECT 1 FROM public.development_runs
        WHERE project_id=$1 AND batch_state IS NOT NULL LIMIT 1`, [project])).rowCount) {
      throw new ProjectError(409, 'Project export v1 cannot preserve private batch refs and audit history.');
    }
    const { rows: [state] } = await client.query(`
      WITH local_versions AS (SELECT id FROM project_versions WHERE project_id=$1),
           local_milestones AS (SELECT id FROM milestones WHERE project_id=$1),
           local_checkpoints AS (SELECT id FROM checkpoints WHERE milestone_id IN (SELECT id FROM local_milestones)),
           local_assignments AS (SELECT id FROM checkpoint_versions WHERE project_version_id IN (SELECT id FROM local_versions)
             AND checkpoint_id IN (SELECT id FROM local_checkpoints)),
           local_revisions AS (SELECT id FROM checkpoint_revisions WHERE checkpoint_version_id IN (SELECT id FROM local_assignments))
      SELECT EXISTS (SELECT 1 FROM projects WHERE id=$1) AS present,
        EXISTS (SELECT 1 FROM checkpoint_revisions r WHERE r.id IN (SELECT id FROM local_revisions)
          AND to_jsonb(r)->>'advisory_visual_review' IS NOT NULL) AS advisory_visual_review,
        EXISTS (SELECT 1 FROM checkpoint_revisions r WHERE r.id IN (SELECT id FROM local_revisions)
          AND to_jsonb(r)->>'development_plan' IS NOT NULL) AS planning,
        EXISTS (SELECT 1 FROM checkpoint_revisions r WHERE r.id IN (SELECT id FROM local_revisions)
          AND to_jsonb(r)->'plan_release'->>'package_execution'='1') AS packages,
        (SELECT instance_name FROM instance_settings WHERE singleton) AS instance_name,
        EXISTS (
          SELECT 1 FROM checkpoint_versions WHERE project_version_id IN (SELECT id FROM local_versions)
            AND checkpoint_id NOT IN (SELECT id FROM local_checkpoints) UNION ALL
          SELECT 1 FROM jobs WHERE project_id=$1 AND checkpoint_revision_id NOT IN (SELECT id FROM local_revisions) UNION ALL
          SELECT 1 FROM git_operations g WHERE g.project_id=$1 AND
            (g.revision_id NOT IN (SELECT id FROM local_revisions) OR
             NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id=g.workspace_id AND w.project_id=$1) OR
             EXISTS (SELECT 1 FROM git_operations source WHERE source.id=g.replaces_operation_id AND source.project_id<>$1)) UNION ALL
          SELECT 1 FROM product_releases r WHERE r.project_id=$1 AND
            (r.project_version_id NOT IN (SELECT id FROM local_versions) OR
             NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id=r.workspace_id AND w.project_id=$1)) UNION ALL
          SELECT 1 FROM backlog_revisions WHERE project_id=$1 AND
            (milestone_id NOT IN (SELECT id FROM local_milestones) OR checkpoint_id NOT IN (SELECT id FROM local_checkpoints))
        ) AS inconsistent,
        EXISTS (SELECT 1 FROM jobs WHERE project_id=$1 AND status IN ('queued','running')) AS jobs,
        EXISTS (SELECT 1 FROM git_operations WHERE project_id=$1 AND status IN ('queued','dispatched','unclear')) OR
        EXISTS (SELECT 1 FROM checkpoint_acceptances a JOIN git_operations g ON g.id=a.git_operation_id
          WHERE g.project_id=$1 AND a.state IN ('inspect_queued','inspecting','apply_queued','applying','blocked')) OR
        EXISTS (SELECT 1 FROM product_releases WHERE project_id=$1 AND state<>'published') AS git`, [project]);
    if (!state.present) throw new ProjectError(404, 'Project not found.');
    if (state.inconsistent) throw new ProjectError(409, 'Project history contains a reference outside the selected project.');
    if (state.jobs || state.git) throw new ProjectError(409, 'Wait for queued or running jobs and resolve active Git, acceptance or release operations.');
    const contents: string[] = [];
    const rows: Record<string, Row[]> = {};
    let remaining = dataLimit;
    const stamps: string[] = [];
    for (const [table, condition, shape = 'to_jsonb(x)'] of tables) {
      const { rows: [result] } = await client.query<{ data: string | null; stamp: string }>(
        `WITH entries AS (SELECT (${shape})::text AS data, x.xmin::text AS stamp FROM public.${table} x WHERE ${condition}),
              size AS (SELECT coalesce(sum(octet_length(data)+1),0)+2 <= $2 AS allowed FROM entries)
         SELECT CASE WHEN (SELECT allowed FROM size) THEN
           '[' || coalesce(string_agg(data,',' ORDER BY data COLLATE "C"),'') || ']' END AS data,
           string_agg(stamp,',' ORDER BY data COLLATE "C",stamp) AS stamp
         FROM entries WHERE (SELECT allowed FROM size)`, [project, remaining]);
      if (result.data === null) throw new ProjectError(409, 'Project data exceeds the 32 MiB export limit.');
      remaining -= Buffer.byteLength(result.data);
      contents.push(JSON.stringify(table) + ':' + result.data);
      stamps.push(result.stamp ?? '');
      if (['workspaces','git_operations','checkpoint_acceptances','product_releases','jobs'].includes(table)) {
        rows[table] = JSON.parse(result.data);
      }
    }
    // Agent IDs are descriptive aliases for historical assignments. Heartbeat and
    // credential state do not belong to the snapshot.
    const { rows: [agents] } = await client.query<{ data: string }>(`
      SELECT coalesce(jsonb_agg(jsonb_build_object('id',id,'name',name) ORDER BY id),'[]')::text AS data
      FROM agents WHERE id IN (
        SELECT agent_id FROM workspaces WHERE project_id=$1 UNION
        SELECT assigned_agent_id FROM jobs WHERE project_id=$1 UNION
        SELECT agent_id FROM git_operations WHERE project_id=$1 UNION
        SELECT agent_id FROM product_releases WHERE project_id=$1 UNION
        SELECT p.agent_id FROM isolated_test_plans p JOIN workspaces w ON w.id=p.workspace_id WHERE w.project_id=$1
      )`, [project]);
    if (Buffer.byteLength(agents.data) > remaining) throw new ProjectError(409, 'Project data exceeds the 32 MiB export limit.');
    contents.push('"agent_refs":' + agents.data);
    const repositories = planExportRepositories(rows);
    if (repositories.length > 16) throw new ProjectError(409, 'Project export supports up to 16 Git repositories.');
    for (const order of repositories) {
      if (Buffer.byteLength(JSON.stringify(order)) > 96 * 1024) throw new ProjectError(409, 'Git reference inventory exceeds the export limit.');
      // Separate agent registrations can access the same physical checkout.
      // The persisted assignments do not prove that equal paths are on different hosts.
      const { rows: [assignment] } = await client.query(`SELECT enabled,
        EXISTS (SELECT 1 FROM workspaces WHERE repository_path=$2 AND project_id<>$3 UNION ALL
          SELECT 1 FROM git_operations WHERE repository_path=$2 AND project_id<>$3 UNION ALL
          SELECT 1 FROM product_releases WHERE repository_path=$2 AND project_id<>$3) AS shared
        FROM agents WHERE id=$1`, [order.agent, order.repository, project]);
      if (!assignment?.enabled) throw new ProjectError(409, 'A required Git repository has no enabled assigned agent.');
      if (assignment.shared) throw new ProjectError(409, 'A Git repository is assigned to another project. Export requires a project-specific repository.');
    }
    const data = Buffer.from('{' + contents.join(',') + '}');
    if (data.length > dataLimit) throw new ProjectError(409, 'Project data exceeds the 32 MiB export limit.');
    const instance = state.instance_name as string | null;
    const stamp = sha256(sha256(data) + JSON.stringify([instance, stamps]));
    await client.query('COMMIT');
    return { data, stamp, version: state.packages ? 54 : state.planning ? 53 : state.advisory_visual_review ? 50 : 48, repositories, instance };
  });
}
