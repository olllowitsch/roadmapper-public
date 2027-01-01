import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export type InstallationBuild = { label: string; buildId: string; schema?: number; builtAt?: string; commit?: string; tree?: string; installedCheckpoint?: string };

export const releaseVersion = '4.0.0';
export const releaseSchema = 76;

// The public source export and all stages built from it carry this profile.
// The self-contained package must carry a valid profile. Internal development
// stages without a bundled Node runtime keep their own lifecycle.
export function freshInstallationOnly(root: string): boolean {
  const path = join(root, 'config/installation.json');
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat && !existsSync(join(root, 'bin/node'))) return false;
  if (!stat?.isFile()) throw new Error('Missing or unsafe public installation profile.');
  const profile = JSON.parse(readFileSync(path, 'utf8'));
  if (!profile || Object.keys(profile).length !== 3 || profile.version !== releaseVersion ||
      profile.schema !== releaseSchema || profile.mode !== 'fresh')
    throw new Error('Invalid public installation profile.');
  return true;
}

// Check the copied files before staging and when starting a self-contained
// installation. Development fixtures also exercise partial migration histories.
export function checkReleaseFiles(root: string): Map<string, Buffer> {
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
  if (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version !== releaseVersion ||
      lock.version !== releaseVersion || lock.packages?.['']?.version !== releaseVersion)
    throw new Error('Release version mismatch.');
  const directory = join(root, 'migrations');
  const files = readdirSync(directory).filter(name => name.endsWith('.sql')).sort();
  if (!lstatSync(directory).isDirectory() || files.length !== releaseSchema)
    throw new Error('Expected the complete schema 076 migration set.');
  const sql = new Map<string, Buffer>();
  const manifest = files.map(name => {
    const path = join(directory, name);
    if (!lstatSync(path).isFile()) throw new Error('Expected a regular SQL file.');
    const bytes = readFileSync(path);
    sql.set(name, bytes);
    return createHash('sha256').update(bytes).digest('hex') + '  ' + name + '\n';
  }).join('');
  const pin = join(root, 'ansible/roles/roadmapper_install/files/schema-076.sha256');
  if (createHash('sha256').update(manifest).digest('hex') !== '27db09b6dc53d80a33684a5017130c3b59b1988a6230e7111311ebc167295ec2' ||
      !lstatSync(pin).isFile() || readFileSync(pin, 'utf8') !== manifest)
    throw new Error('Schema 076 migration integrity mismatch.');
  return sql;
}

export function checkInstalledRelease(root: string): Map<string, Buffer> | undefined {
  const bundled = existsSync(join(root, 'bin/node'));
  if (!freshInstallationOnly(root) && !existsSync(join(root, 'src/migrate.ts'))) return;
  const sql = checkReleaseFiles(root);
  if (bundled && readInstallationBuild(root)?.schema !== releaseSchema) throw new Error('Invalid release metadata.');
  return sql;
}

export function readInstallationBuild(releaseDirectory: string): InstallationBuild | undefined {
  try {
    const { version, schema, buildId, builtAt, commit, tree, installedCheckpoint } = JSON.parse(readFileSync(join(releaseDirectory, 'release-build.json'), 'utf8'));
    if (typeof version !== 'string' ||
        (version === releaseVersion && schema !== releaseSchema) ||
        !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version) ||
        typeof buildId !== 'string' || !/^[0-9a-f]{16}$/.test(buildId)) return;
    const validDate = typeof builtAt === 'string' && Number.isFinite(Date.parse(builtAt)) &&
      new Date(builtAt).toISOString() === builtAt;
    const validCommit = typeof commit === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(commit);
    return {
      label: `${version} · ${buildId}`, buildId,
      ...(version === releaseVersion && { schema }),
      ...(validDate && { builtAt }),
      ...(validCommit && { commit }),
      ...(validCommit && typeof tree === 'string' && tree.length === commit.length && /^[a-f0-9]+$/i.test(tree) && { tree }),
      ...(typeof installedCheckpoint === 'string' && /^M[0-9]+\.[0-9]+$/.test(installedCheckpoint) && { installedCheckpoint }),
    };
  } catch {
    return undefined;
  }
}
