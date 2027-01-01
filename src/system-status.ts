import { join } from 'node:path';
import { appliedMigrations, migrationFiles, withDatabase } from './database.js';
import { readInstallationBuild } from './installation-build.js';
import { defaultInstanceName, readInstanceName } from './instance-settings.js';
import { statusSummary, type Status } from './ui-page.js';

export const installationBuild = readInstallationBuild(join(__dirname, '..'));

export async function systemStatus(browserStart = false, files = migrationFiles()) {
  const unavailable: Status = { text: 'Unavailable', severity: 'error' };
  let title = defaultInstanceName;
  let database = unavailable;
  let migrations = unavailable;
  try {
    await withDatabase(2000, async client => {
      await client.query('SELECT 1');
      database = { text: 'Connected', severity: 'success' };
      const applied = await appliedMigrations(client, files);
      migrations = applied === files.length
        ? { text: `Up to date (${applied}/${files.length})`, severity: 'success' }
        : { text: `Pending (${applied}/${files.length})`, severity: 'warning' };
      if (browserStart && applied >= 25) title = await readInstanceName(client);
    });
  } catch {
    // Serve only the last confirmed state, free of connection and SQL details.
  }
  return {
    title, status: migrations.severity === 'success' ? 200 : 503,
    body: { database, migrations, summary: statusSummary(migrations), installationBuild: installationBuild ?? null },
  };
}
