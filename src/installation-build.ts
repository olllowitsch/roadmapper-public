import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export type InstallationBuild = { label: string; buildId: string; builtAt?: string; commit?: string; installedCheckpoint?: string };

export function readInstallationBuild(releaseDirectory: string): InstallationBuild | undefined {
  try {
    const { version, buildId, builtAt, commit, installedCheckpoint } = JSON.parse(readFileSync(join(releaseDirectory, 'release-build.json'), 'utf8'));
    if (typeof version !== 'string' ||
        !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version) ||
        typeof buildId !== 'string' || !/^[0-9a-f]{16}$/.test(buildId)) return;
    const validDate = typeof builtAt === 'string' && Number.isFinite(Date.parse(builtAt)) &&
      new Date(builtAt).toISOString() === builtAt;
    return {
      label: `${version} · ${buildId}`, buildId,
      ...(validDate && { builtAt }),
      ...(typeof commit === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(commit) && { commit }),
      ...(typeof installedCheckpoint === 'string' && /^M[0-9]+\.[0-9]+$/.test(installedCheckpoint) && { installedCheckpoint }),
    };
  } catch {
    return undefined;
  }
}
