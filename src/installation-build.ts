import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export type InstallationBuild = { label: string; builtAt?: string };

export function readInstallationBuild(releaseDirectory: string): InstallationBuild | undefined {
  try {
    const { version, buildId, builtAt } = JSON.parse(readFileSync(join(releaseDirectory, 'release-build.json'), 'utf8'));
    if (typeof version !== 'string' ||
        !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version) ||
        typeof buildId !== 'string' || !/^[0-9a-f]{16}$/.test(buildId)) return;
    const validDate = typeof builtAt === 'string' && Number.isFinite(Date.parse(builtAt)) &&
      new Date(builtAt).toISOString() === builtAt;
    return { label: `${version} · ${buildId}`, ...(validDate ? { builtAt } : {}) };
  } catch {
    return undefined;
  }
}
