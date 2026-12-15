import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { appliedMigrations, migrationDirectory, migrationFiles, withDatabase } from './database.js';

async function migrate(): Promise<void> {
  const files = migrationFiles();
  const added = await withDatabase(10_000, async (client) => {
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    try {
      // Serialize Roadmapper migrations within this database.
      await client.query('SELECT pg_advisory_xact_lock(118986014, 1)');
      const applied = await appliedMigrations(client, files);
      for (const [index, name] of files.entries()) {
        if (index < applied) continue;
        await client.query(await readFile(join(migrationDirectory, name), 'utf8'));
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
