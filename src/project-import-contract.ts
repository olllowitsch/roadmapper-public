import { planHash, validatePlan } from './checkpoint-plans.js';
import { posix } from 'node:path';
import { z } from 'zod';
import { ProjectError } from './projects.js';
import { planExportRepositories, sha256 } from './project-export-data.js';

export const importTables = ['projects','project_contexts','milestones','checkpoints','project_versions','checkpoint_versions',
  'checkpoint_revisions','workspaces','backlog_revisions','git_operations','checkpoint_acceptances','product_releases',
  'jobs','job_outputs','isolated_test_plans','isolated_test_jobs'] as const;
export type ImportTable = typeof importTables[number];
export type Row = Record<string, unknown>;

const mib = 1024 * 1024;
const filePath = /^(?:project\.json|git\.json|git\/(?:[1-9]|1[0-6])\.pack)$/;
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const oid = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const uuid = z.uuid();
const branch = z.string().max(255).regex(/^[^\x00-\x20\x7f]+$/);
const manifestSchema = z.strictObject({
  format: z.literal('roadmapper-project-export'), version: z.literal(1),
  source: z.strictObject({ project_id: uuid, schema: z.literal([48, 50, 53, 54]), instance_name: z.string().max(200).nullable().optional() }),
  export_id: uuid, exported_at: z.iso.datetime(),
  files: z.array(z.strictObject({ path: z.string().regex(filePath), bytes: z.int().positive().max(64*mib), sha256: hash })).min(2).max(18),
});
const repositorySchema = z.strictObject({
  agent: uuid, directory: z.string().max(1024), repository: z.string().max(1024),
  main: z.record(branch, z.array(oid)), tags: z.record(branch, oid), objects: z.record(oid, z.enum(['commit','tree'])),
  revisions: z.record(uuid, z.strictObject({ base: oid.nullable(), required: z.boolean() })),
  format: z.enum(['sha1','sha256']), head: oid, witness: hash,
  refs: z.array(z.strictObject({ name: z.string().max(512).regex(/^refs\/(heads|tags)\/[^\x00-\x20\x7f]+$/), object: oid })).max(8192),
  worktrees: z.array(z.strictObject({ revision: uuid, head: oid, index: oid, tree: oid })).max(2048),
  path: z.string().regex(/^git\/(?:[1-9]|1[0-6])\.pack$/),
});
export type ImportRepository = z.infer<typeof repositorySchema>;
export type ImportAcceptanceTargets = Record<string, { tree: string; base: string }>;

function fail(detail: string): never { throw new ProjectError(400, detail); }
function decode(data: Buffer) { return new TextDecoder('utf-8', { fatal: true }).decode(data); }

function parseData(data: Buffer): Record<ImportTable | 'agent_refs', Row[]> {
  // Retain exact PostgreSQL JSON integers even when larger than a JavaScript safe integer.
  const nativeJSON = JSON as typeof JSON & { rawJSON(value: string): unknown };
  const rows = JSON.parse(decode(data), (_key: string, value: unknown, context?: {source?:string}) =>
    typeof value === 'number' && !Number.isSafeInteger(value) && /^-?\d+$/.test(context?.source ?? '')
      ? nativeJSON.rawJSON(context!.source!) : value) as unknown;
  const keys = [...importTables, 'agent_refs'];
  if (!rows || typeof rows !== 'object' || Object.keys(rows).length !== keys.length) fail('Invalid project table inventory.');
  const result = rows as Record<ImportTable | 'agent_refs', Row[]>;
  for (const table of keys as (ImportTable | 'agent_refs')[]) {
    if (!Array.isArray(result[table]) || result[table].some(row => !row || typeof row !== 'object' || Array.isArray(row))) {
      fail('Invalid project table: ' + table);
    }
  }
  return result;
}

export type Package = ReturnType<typeof parseProjectPackage>;

export function parseProjectPackage(input: unknown) {
  const shape = z.strictObject({ manifest: manifestSchema, files: z.record(z.string().regex(filePath), z.string()) }).safeParse(input);
  if (!shape.success) fail('Unsupported project package version, schema or file inventory.');
  const { manifest, files } = shape.data;
  const decoded = new Map<string, Buffer>();
  let total = 0;
  for (const item of manifest.files) {
    const encoded = Object.hasOwn(files, item.path) ? files[item.path] : undefined;
    if (decoded.has(item.path) || !encoded || encoded.length !== Math.ceil(item.bytes/3)*4) fail('Invalid package file: ' + item.path);
    const data = Buffer.from(encoded, 'base64');
    if (data.length !== item.bytes || data.toString('base64') !== encoded || sha256(data) !== item.sha256)
      fail('Package checksum or size mismatch: ' + item.path);
    if (item.path.endsWith('.json') ? data.length > 32*mib : (total += data.length) > 64*mib) fail('Project package exceeds its file limits.');
    decoded.set(item.path, data);
  }
  if (Object.keys(files).length !== decoded.size || !decoded.has('project.json') || !decoded.has('git.json'))
    fail('The package file set does not match the manifest.');
  let rows: ReturnType<typeof parseData>, repositories: ImportRepository[];
  try {
    rows = parseData(decoded.get('project.json')!);
    repositories = z.array(repositorySchema).max(16).parse(JSON.parse(decode(decoded.get('git.json')!)));
  } catch (error) {
    if (error instanceof ProjectError) throw error;
    return fail('Invalid project data or Git inventory.');
  }
  if (new Set(repositories.map(repo => repo.path)).size !== repositories.length || repositories.length + 2 !== decoded.size ||
      repositories.some(repo => !decoded.get(repo.path)?.subarray(0,4).equals(Buffer.from('PACK')))) fail('Git packs do not match the inventory.');
  const acceptanceTargets = validateRelations(rows, repositories, manifest.source.project_id);
  const fingerprint = sha256(JSON.stringify([manifest.source.project_id, manifest.version, manifest.source.schema,
    manifest.files.map(({ path, sha256 }) => [path, sha256]).sort((a,b) => a[0].localeCompare(b[0]))]));
  return { manifest, rows, repositories, acceptanceTargets, decoded, fingerprint };
}

function validateRelations(rows: ReturnType<typeof parseData>, repos: ImportRepository[], project: string) {
  const ids = new Map<string, Map<unknown, Row>>();
  for (const table of ['projects','project_contexts','milestones','checkpoints','project_versions','checkpoint_versions',
    'checkpoint_revisions','workspaces','git_operations','checkpoint_acceptances','product_releases','jobs','agent_refs'] as const) {
    const members = new Map(rows[table].map(row => [row.id, row]));
    if (members.size !== rows[table].length || rows[table].some(row => !uuid.safeParse(row.id).success))
      fail('Invalid or duplicate ID in ' + table + '.');
    ids.set(table, members);
  }
  if (rows.agent_refs.some(row => Object.keys(row).some(key => key !== 'id' && key !== 'name') || typeof row.name !== 'string'))
    fail('Invalid source agent descriptors.');
  if (rows.projects.length !== 1 || rows.projects[0].id !== project || typeof rows.projects[0].name !== 'string')
    fail('Project identity differs from the manifest.');
  function references(table: keyof typeof rows, ...pairs: [string, string, boolean?][]) {
    for (const row of rows[table]) for (const [key, into, optional] of pairs)
      if (!(optional && row[key] == null) && !ids.get(into)?.has(row[key])) fail('Invalid project reference: ' + table + '.' + key);
  }
  for (const table of ['project_contexts','milestones','project_versions','workspaces','git_operations','product_releases','jobs','backlog_revisions'] as const)
    references(table, ['project_id','projects']);
  references('checkpoints',['milestone_id','milestones']);
  references('checkpoint_versions',['checkpoint_id','checkpoints'],['project_version_id','project_versions']);
  references('checkpoint_revisions',['checkpoint_version_id','checkpoint_versions']);
  references('workspaces',['agent_id','agent_refs']);
  for (const row of rows.checkpoint_revisions) {
    if (row.development_plan == null && row.plan_release == null) continue;
    if (typeof row.acceptance_criteria !== 'string') fail('Missing criteria for checkpoint plan.');
    const plan = validatePlan(row.development_plan, String(row.id), row.acceptance_criteria, 'stored');
    if (row.plan_release == null) continue;
    const release = row.plan_release as Row;
    if (release.revision_id !== row.id || release.plan_hash !== planHash(plan, String(row.id)) ||
        !ids.get('workspaces')!.has(release.workspace_id) || !oid.safeParse(release.base_commit).success ||
        !hash.safeParse(release.target_fingerprint).success) fail('Invalid checkpoint plan release binding.');
  }
  references('git_operations',['revision_id','checkpoint_revisions'],['workspace_id','workspaces'],['agent_id','agent_refs'],['replaces_operation_id','git_operations',true]);
  references('checkpoint_acceptances',['git_operation_id','git_operations']);
  references('product_releases',['project_version_id','project_versions'],['workspace_id','workspaces'],['agent_id','agent_refs']);
  references('jobs',['checkpoint_revision_id','checkpoint_revisions'],['workspace_id','workspaces'],['assigned_agent_id','agent_refs'],
    ['parent_job_id','jobs',true],['git_operation_id','git_operations',true]);
  references('job_outputs',['job_id','jobs']);
  references('isolated_test_jobs',['job_id','jobs'],['workspace_id','workspaces'],['revision_id','checkpoint_revisions']);
  references('isolated_test_plans',['workspace_id','workspaces'],['agent_id','agent_refs']);
  references('backlog_revisions',['milestone_id','milestones',true],['checkpoint_id','checkpoints',true]);
  if (rows.jobs.some(row => !['completed','failed','cancelled'].includes(String(row.status))) ||
      rows.git_operations.some(row => !['succeeded','failed'].includes(String(row.status))) ||
      rows.product_releases.some(row => row.state !== 'published') ||
      rows.checkpoint_acceptances.some(row => !['completed','ready','stale','inspect_failed'].includes(String(row.state))) ||
      rows.isolated_test_jobs.some(row => ['queued','running'].includes(String(row.status))))
    fail('The package contains an unfinished execution, Git operation or acceptance.');

  const bySource = new Map<string, ImportRepository>();
  const assignedRepos = new Set<ImportRepository>();
  const acceptanceTargets = new Map<string, ImportAcceptanceTargets>();
  for (const repo of repos) {
    const key = sourceKey(repo.agent, repo.repository);
    if (!ids.get('agent_refs')!.has(repo.agent) || bySource.has(key) || !posix.isAbsolute(repo.directory) ||
        posix.dirname(repo.repository) !== repo.directory ||
        repo.repository !== posix.normalize(repo.repository) || repo.directory !== posix.normalize(repo.directory))
      fail('Invalid Git source assignment.');
    bySource.set(key, repo);
    const refs = new Map(repo.refs.map(ref => [ref.name, ref.object]));
    const worktrees = new Map(repo.worktrees.map(tree => [tree.revision, tree]));
    if (refs.size !== repo.refs.length || worktrees.size !== repo.worktrees.length || !Object.keys(repo.main).length)
      fail('Invalid Git references or worktrees.');
    for (const name of Object.keys(repo.main)) if (!refs.has('refs/heads/' + name)) fail('A configured Git main branch is missing.');
    for (const [revision, entry] of Object.entries(repo.revisions)) {
      if (!ids.get('checkpoint_revisions')!.has(revision) || (entry.required && !worktrees.has(revision)))
        fail('An expected revision worktree is missing.');
    }
    for (const tree of repo.worktrees)
      if (!Object.hasOwn(repo.revisions,tree.revision) || refs.get('refs/heads/roadmapper/' + tree.revision) !== tree.head)
        fail('A worktree does not match its revision branch.');
    for (const name of refs.keys()) if (name.startsWith('refs/heads/roadmapper/') && !Object.hasOwn(repo.revisions, name.slice(22)))
      fail('A development branch does not match its revision.');
  }

  function gitFor(row: Row, directory: unknown) {
    const repo = bySource.get(sourceKey(row.agent_id,row.repository_path));
    if (!repo || repo.directory !== directory || !Object.hasOwn(repo.main,String(row.main_branch))) return fail('Missing Git assignment for project history.');
    assignedRepos.add(repo);
    return repo;
  }
  const object = (repo: ImportRepository, value: unknown, type: 'commit' | 'tree') => {
    if (value != null && (typeof value !== 'string' || repo.objects[value] !== type)) fail('A history object is missing from the Git inventory.');
  };
  for (const row of rows.workspaces) if (row.repository_path !== null) gitFor(row,row.working_directory);
  for (const row of rows.git_operations) {
    const repo = gitFor(row,row.workspace_directory);
    if (!Object.hasOwn(repo.revisions,String(row.revision_id))) fail('An operation revision is missing from Git history.');
    object(repo,row.base_commit,'commit'); object(repo,row.expected_base,'commit');
  }
  for (const row of rows.product_releases) {
    const repo = gitFor(row,row.workspace_directory);
    object(repo,row.target_commit,'commit');
    if (repo.tags[String(row.git_tag)] !== row.target_commit || !repo.main[String(row.main_branch)].includes(String(row.target_commit)))
      fail('Published Git tag and release do not match.');
  }
  for (const row of rows.checkpoint_acceptances) {
    const op = ids.get('git_operations')!.get(row.git_operation_id)!;
    const repo = gitFor(op,op.workspace_directory);
    for (const key of ['base_commit','candidate_head','target_commit']) object(repo,row[key],'commit');
    for (const key of ['candidate_tree','target_tree']) object(repo,row[key],'tree');
    if (row.state === 'completed') {
      if (row.base_commit !== op.base_commit) fail('The acceptance base does not match the linked Git operation.');
      if (!repo.main[String(op.main_branch)].includes(String(row.target_commit)))
        fail('An accepted commit is missing from Git main history.');
    }
    if (row.target_commit != null) {
      const { target_commit: commit, target_tree: tree, base_commit: base } = row;
      if (typeof commit !== 'string' || typeof tree !== 'string' || typeof base !== 'string')
        fail('A recorded acceptance commit is missing its tree or base.');
      const targets = acceptanceTargets.get(repo.path) ?? {};
      const previous = targets[commit];
      if (previous && (previous.tree !== tree || previous.base !== base))
        fail('An acceptance commit has conflicting recorded trees or bases.');
      targets[commit] = { tree, base };
      acceptanceTargets.set(repo.path, targets);
    }
  }
  if (assignedRepos.size !== repos.length) fail('The package contains an unassigned Git repository.');
  for (const job of rows.jobs) {
    if (!job.git_operation_id) continue;
    const op = ids.get('git_operations')!.get(job.git_operation_id)!;
    if (job.checkpoint_revision_id !== op.revision_id || job.workspace_id !== op.workspace_id) fail('A job does not match its Git operation.');
    const repo = gitFor(op,op.workspace_directory);
    const snapshot = job.definition_snapshot as Row | null;
    object(repo,snapshot?.code_base,'commit'); object(repo,snapshot?.review_base,'commit');
    for (const candidate of [snapshot?.expected_candidate,(job.review_binding as Row | null)?.candidate,(job.auto_review as Row | null)?.output_candidate]) {
      if (candidate == null) continue;
      const pair = typeof candidate === 'string' ? candidate.split(':') : [];
      if (pair.length !== 2) fail('Invalid job candidate identity.');
      object(repo,pair[0],'commit'); object(repo,pair[1],'tree');
    }
  }
  for (const expected of planExportRepositories(rows as Parameters<typeof planExportRepositories>[0])) {
    const repo = bySource.get(sourceKey(expected.agent,expected.repository))!;
    if (Object.keys(expected.revisions).length !== Object.keys(repo.revisions).length ||
        Object.entries(expected.revisions).some(([id, revision]) =>
          repo.revisions[id]?.base !== revision.base || repo.revisions[id]?.required !== revision.required)) {
      fail('Git worktree requirements do not match the recorded revision operations.');
    }
  }
  return acceptanceTargets;
}

export const sourceKey = (agent: unknown, path: unknown) => String(agent) + ':' + String(path);
