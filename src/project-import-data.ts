import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import type { Client } from 'pg';
import { withDatabase } from './database.js';
import { importTables, sourceKey, type Package, type Row } from './project-import-contract.js';
import { ProjectError } from './projects.js';
import { canonicalWorkspacePath } from './workspace-path-checks.js';

export type Mapping = { key: string; agent_id: string; directory: string };
export type Target = Mapping & { task: string };

export function requirements(pkg: Package) {
  return [
    ...pkg.repositories.map(repo => ({ key: repo.path, source_path: repo.directory,
      names: pkg.rows.workspaces.filter(row => row.agent_id === repo.agent && row.repository_path === repo.repository).map(row => row.name),
      git: true })),
    ...pkg.rows.workspaces.filter(row => row.repository_path == null).map(row => ({
      key: 'workspace/' + row.id, source_path: row.working_directory, names: [row.name], git: false,
    })),
  ];
}

export function checkMappings(pkg: Package, mappings: Mapping[]) {
  const keys = new Set(requirements(pkg).map(item => item.key));
  if (keys.size !== mappings.length || mappings.some(item => !keys.delete(item.key)))
    throw new ProjectError(400, 'Assign exactly one target agent and directory to each import entry.');
  const directories = new Set<string>();
  for (const mapping of mappings) {
    canonicalWorkspacePath(mapping.directory, 'target directory');
    if (mapping.directory.split('/').some(part => part === '.git' || part.startsWith('.roadmapper-import-') ||
      /^roadmapper-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(part)))
      throw new ProjectError(400, 'Choose a new target directory outside Git metadata and reserved worktree names.');
    for (const other of directories) {
      if (other === mapping.directory || other.startsWith(mapping.directory + '/') || mapping.directory.startsWith(other + '/'))
        throw new ProjectError(409, 'Target workspace directories must be distinct and cannot overlap.');
    }
    directories.add(mapping.directory);
  }
  return mappings.map(mapping => ({ ...mapping,agent_id:mapping.agent_id.toLowerCase() })).sort((a,b) => a.key.localeCompare(b.key));
}

export type Receipt = {
  project_id: string; fingerprint: string; manifest: Package['manifest']; targets: Target[]; imported_at: Date | null;
  activation_started: boolean;
};

export const supportsProjectImport = (version: number) => [49, 50, 51, 52, 53, 54, 55, 56].includes(version);

async function schema(client: Client, pkg: Package) {
  const { rows: [{ version }] } = await client.query('SELECT max(version) AS version FROM public.schema_migrations');
  if (!supportsProjectImport(version) || version < pkg.manifest.source.schema) {
    throw new ProjectError(409, 'Native project import requires target schema 049 through 056 and support for the source schema.');
  }
}

export async function inspectImport(pkg: Package) {
  return withDatabase(5000, async client => {
    await schema(client, pkg);
    const project = pkg.rows.projects[0];
    const { rows: [receipt] } = await client.query<Receipt>(
      'SELECT project_id,fingerprint,manifest,targets,activation_started,imported_at FROM public.native_project_imports WHERE project_id=$1', [project.id]);
    const conflict = receipt && receipt.fingerprint !== pkg.fingerprint ? 'This source project has an import with different content.' :
      receipt?.imported_at ? null : await projectConflict(client, pkg);
    return { receipt, conflict };
  });
}

async function projectConflict(client: Client, pkg: Package): Promise<string | null> {
  const project = pkg.rows.projects[0];
  const result = await client.query(`SELECT 1 FROM public.projects WHERE id=$1 OR lower(name)=lower($2)`,
    [project.id, project.name]);
  return result.rowCount ? 'A project with the same ID or name exists on the target.' : null;
}

async function checkTargets(client: Client, targets: Target[]) {
  for (const target of targets) {
    if (!(await client.query('SELECT 1 FROM public.agents WHERE id=$1 AND enabled FOR SHARE', [target.agent_id])).rowCount)
      throw new ProjectError(409, 'The assigned target agent is unavailable or disabled.');
    const { rows: existing } = await client.query<{ path: string }>(`
      SELECT working_directory AS path FROM public.workspaces
      UNION SELECT repository_path FROM public.workspaces WHERE repository_path IS NOT NULL
      UNION SELECT workspace_directory FROM public.git_operations
      UNION SELECT workspace_directory FROM public.product_releases`);
    if (existing.some(({ path }) => path === target.directory || path.startsWith(target.directory + '/') ||
        target.directory.startsWith(path + '/'))) throw new ProjectError(409, 'A target directory overlaps an existing project workspace.');
  }
}

// Database constraints are exercised in a rolled-back preflight before dispatching file transfers.
// The receipt, including the target reservation, is the only durable change of this phase.
export async function reserveImport(pkg: Package, mappings: Mapping[], session: string) {
  return withDatabase(30_000, async client => {
    await client.query('BEGIN');
    await schema(client, pkg);
    await authorize(client, session);
    const project = String(pkg.rows.projects[0].id);
    await client.query('SELECT pg_advisory_xact_lock(118986014, 49)');
    const { rows: [old] } = await client.query<Receipt>('SELECT * FROM public.native_project_imports WHERE project_id=$1 FOR UPDATE', [project]);
    if (old && old.fingerprint !== pkg.fingerprint) throw new ProjectError(409, 'This source project has an import with different content.');
    if (old?.imported_at) {
      await client.query('COMMIT');
      return old;
    }
    if (old && JSON.stringify(old.targets.map(({ key, agent_id, directory }) => ({ key, agent_id, directory }))) !== JSON.stringify(mappings))
      throw new ProjectError(409, 'Resume the pending import with its original agent and directory assignments.');
    const targets = old?.targets ?? mappings.map(mapping => ({ ...mapping, task: randomUUID() }));
    const { rows: reservations } = await client.query<{ targets: Target[] }>(
      'SELECT targets FROM public.native_project_imports WHERE project_id<>$1 AND imported_at IS NULL', [project]);
    if (reservations.some(row => row.targets.some(other => targets.some(target => target.directory === other.directory ||
        target.directory.startsWith(other.directory + '/') || other.directory.startsWith(target.directory + '/')))))
      throw new ProjectError(409, 'A target directory is reserved by another unfinished import.');
    const conflict = await projectConflict(client, pkg);
    if (conflict) throw new ProjectError(409, conflict);
    await checkTargets(client, targets);
    const { rows: columns } = await client.query<{ table_name: string; column_name: string }>(
      `SELECT table_name,column_name FROM information_schema.columns WHERE table_schema='public' AND table_name=ANY($1)`, [importTables]);
    for (const table of importTables) {
      const allowed = new Set(columns.filter(column => column.table_name === table).map(column => column.column_name));
      for (const key of table === 'jobs' ? ['launch_id','imported_history'] :
        table === 'projects' ? ['quota_source','quota_pause','quota_acknowledged_stop'] : []) allowed.delete(key);
      if (pkg.rows[table].some(row => Object.keys(row).some(key => !allowed.has(key))))
        throw new ProjectError(400,'Unsupported or target-only field in ' + table + '.');
    }
    await client.query('SAVEPOINT import_dry_run');
    await insertProject(client, pkg, targets);
    await client.query('ROLLBACK TO import_dry_run');
    const history = {
      agent_refs: pkg.rows.agent_refs,
      workspaces: pkg.rows.workspaces,
      isolated_test_plans: pkg.rows.isolated_test_plans,
      repositories: pkg.repositories.map(({ agent, directory, repository, path, head, format, refs, worktrees }) =>
        ({ agent, directory, repository, path, head, format, refs, worktrees })),
    };
    const { rows: [receipt] } = await client.query<Receipt>(`INSERT INTO public.native_project_imports
      (project_id,fingerprint,manifest,targets,history) VALUES ($1,$2,$3,$4,$5)
      ON CONFLICT (project_id) DO NOTHING RETURNING *`,
      [project,pkg.fingerprint,pkg.manifest,JSON.stringify(targets),history]);
    await client.query('COMMIT');
    return old ?? receipt;
  });
}

async function authorize(client: Client, session: string) {
  const result = await client.query('SELECT 1 FROM public.operator_sessions WHERE id=$1 FOR SHARE',[session]);
  if (!result.rowCount) throw new ProjectError(401, 'Operator session is no longer active. Resume the import after signing in.');
}

export function authorizePublication(pkg: Package, targets: Target[], session: string) {
  return withDatabase(15_000, async client => {
    await client.query('BEGIN');
    await authorize(client,session);
    const conflict = await projectConflict(client,pkg);
    if (conflict) throw new ProjectError(409,conflict);
    await checkTargets(client,targets);
    const receipt = await client.query(`UPDATE public.native_project_imports SET activation_started=true
      WHERE project_id=$1 AND fingerprint=$2 AND imported_at IS NULL`,[pkg.manifest.source.project_id,pkg.fingerprint]);
    if (!receipt.rowCount) throw new ProjectError(409,'Import reservation changed.');
    await client.query('COMMIT');
  });
}

export function clearUnpublishedReservation(pkg: Package) {
  return withDatabase(5000, async client => {
    await client.query(`DELETE FROM public.native_project_imports
      WHERE project_id=$1 AND fingerprint=$2 AND NOT activation_started AND imported_at IS NULL`,
      [pkg.manifest.source.project_id,pkg.fingerprint]);
  });
}

export async function activateImport(pkg: Package, targets: Target[], session: string) {
  return withDatabase(30_000, async client => {
    await client.query('BEGIN');
    await authorize(client, session);
    const project = String(pkg.rows.projects[0].id);
    await client.query('SELECT pg_advisory_xact_lock(118986014, 49)');
    const { rows: [receipt] } = await client.query<Receipt>('SELECT * FROM public.native_project_imports WHERE project_id=$1 FOR UPDATE', [project]);
    if (!receipt?.activation_started || receipt.fingerprint !== pkg.fingerprint) throw new ProjectError(409, 'Import reservation changed.');
    if (!receipt.imported_at) {
      await client.query('LOCK TABLE public.projects IN SHARE ROW EXCLUSIVE MODE');
      const conflict = await projectConflict(client,pkg);
      if (conflict) throw new ProjectError(409, conflict);
      await checkTargets(client,targets);
      await insertProject(client,pkg,targets);
      await client.query('UPDATE public.native_project_imports SET imported_at=clock_timestamp() WHERE project_id=$1',[project]);
    }
    await client.query('COMMIT');
  });
}

function relocated(pkg: Package, targets: Target[]): Package['rows'] {
  const byKey = new Map(targets.map(target => [target.key,target]));
  const bySource = new Map(pkg.repositories.map(repo => [sourceKey(repo.agent,repo.repository),byKey.get(repo.path)!]));
  const workspaceTargets = new Map(pkg.rows.workspaces.map(row => [row.id, row.repository_path == null
    ? byKey.get('workspace/' + row.id)! : bySource.get(sourceKey(row.agent_id,row.repository_path))!]));
  const gitTargets = new Map(pkg.rows.git_operations.map(row => [row.id,bySource.get(sourceKey(row.agent_id,row.repository_path))!]));
  const repositoryPath = (target: Target) => posix.join(target.directory,'repository');
  const workspaceRows = pkg.rows.workspaces.map(row => {
    const target = workspaceTargets.get(row.id)!;
    return { ...row, agent_id:target.agent_id, working_directory:target.directory,
      repository_path:row.repository_path == null ? null : repositoryPath(target), code_profile:'restricted',review_profile:'restricted' };
  });
  const gitRows = pkg.rows.git_operations.map(row => {
    const target = gitTargets.get(row.id)!;
    const auto = row.auto_code as Row | null;
    return { ...row, agent_id:target.agent_id, workspace_directory:target.directory, repository_path:repositoryPath(target),
      auto_code:auto?.state === 'armed' ? { ...auto,state:'blocked',detail:'Imported historical authorization' } : auto };
  });
  return { ...pkg.rows, projects: pkg.rows.projects.map(row => ({
    ...row, ...(row.ai_profiles != null && typeof row.ai_profiles === 'object' && { ai_profiles:
      Object.fromEntries(Object.entries(row.ai_profiles).filter(([key]) => key !== 'provider_policy')) }),
    readonly:false, archived:false, auto_workflow:false,quota_source:null,quota_pause:null,quota_acknowledged_stop:null,
  })), workspaces:workspaceRows,git_operations:gitRows,
  product_releases:pkg.rows.product_releases.map(row => {
    const target = bySource.get(sourceKey(row.agent_id,row.repository_path))!;
    return { ...row,agent_id:target.agent_id,workspace_directory:target.directory,repository_path:repositoryPath(target) };
  }),
  jobs:pkg.rows.jobs.map(row => {
    const target = gitTargets.get(row.git_operation_id) ?? workspaceTargets.get(row.workspace_id)!;
    const auto = row.auto_review as Row | null;
    const retry = row.retry_decision as Row | null;
    return { ...row,assigned_agent_id:target.agent_id,imported_history:true,
      working_directory:row.git_operation_id ? posix.join(target.directory,'roadmapper-' + row.checkpoint_revision_id) : target.directory,
      launch_id: row.failure === 'execution_interrupted' ? 'AAAAAAAAAAAAAAAAAAAAAAAAAA' : null,
      stdout_cleanup_requested_at:null,
      auto_review: auto && ['armed','checking'].includes(String(auto.state)) ? { ...auto,state:'blocked',detail:'Imported historical authorization' } : auto,
      retry_decision: retry && ['armed','checking','paused'].includes(String(retry.state))
        ? { ...retry,state:'stopped',detail:'Imported historical authorization' } : retry };
  }),
  isolated_test_jobs:pkg.rows.isolated_test_jobs,
  // Source plans are preserved in provenance and cannot provision target execution.
  isolated_test_plans:[],
  };
}

async function insertProject(client: Client,pkg: Package,targets: Target[]) {
  const rows = relocated(pkg,targets);
  // The table names are fixed by the v1 contract; row data always goes through parameters.
  for (const table of importTables) {
    if (!rows[table].length) continue;
    try {
      await client.query(`INSERT INTO public.${table} SELECT * FROM jsonb_populate_recordset(NULL::public.${table},$1::jsonb)`,
        [JSON.stringify(rows[table])]);
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === '23505') throw new ProjectError(409,'Existing ID or duplicate data in ' + table + '.');
      if (code?.startsWith('22') || code?.startsWith('23'))
        throw new ProjectError(400,'Invalid fields or inconsistent references in ' + table + '.');
      throw error;
    }
  }
}

export function readImportOrigin(project: string) {
  return withDatabase(5000, async client => {
    if (!(await client.query('SELECT 1 FROM public.schema_migrations WHERE version=49')).rowCount) return null;
    const { rows: [row] } = await client.query(`SELECT manifest,history,targets,imported_at FROM public.native_project_imports
      WHERE project_id=$1 AND imported_at IS NOT NULL`,[project]);
    return row ?? null;
  });
}
