import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { appliedMigrations, migrationDirectory, migrationFiles, withDatabase } from './database.js';
import { checkInstalledRelease, freshInstallationOnly } from './installation-build.js';

async function migrate(): Promise<void> {
  // Execute the exact bytes that passed the manifest check, even if the
  // transaction has to wait on another migration's advisory lock.
  const root = join(__dirname, '..');
  const verified = checkInstalledRelease(root);
  const freshOnly = freshInstallationOnly(root);
  const files = verified ? [...verified.keys()] : migrationFiles();
  const added = await withDatabase(10_000, async (client) => {
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    try {
      // Serialize Roadmapper migrations within this database.
      await client.query('SELECT pg_advisory_xact_lock(118986014, 1)');
      if (freshOnly) {
        const result = await client.query(`SELECT EXISTS (
          SELECT FROM pg_catalog.pg_class WHERE relnamespace = 'public'::regnamespace
        ) AS occupied`);
        if (result.rows[0].occupied) throw new Error('Installation requires an empty schema.');
      }
      const applied = await appliedMigrations(client, files);
      for (const [index, name] of files.entries()) {
        if (index < applied) continue;
        // On a fresh managed install the web role exists but has no grants
        // yet. Let 074 and 075 apply their own restricted ACLs atomically.
        if (applied === 0 && name === '074_milestone_development.sql' &&
            process.env.ROADMAP_INSTALL_WEB_GRANTS === '1') {
          await client.query('GRANT INSERT ON public.jobs TO "roadmapper-web"');
        }
        await client.query(verified ? verified.get(name)!.toString('utf8') : await readFile(join(migrationDirectory, name), 'utf8'));
        await client.query(
          'INSERT INTO public.schema_migrations (version, name) VALUES ($1, $2)',
          [index + 1, name],
        );
      }
      await client.query('COMMIT');
      return files.length - applied;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    }
  });
  console.log(`Migrations up to date (applied ${added}).`);
}

migrate().catch(() => {
  console.error('Migration failed. Check the PostgreSQL connection, schema permissions and migration history.');
  process.exitCode = 1;
});
