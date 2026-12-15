import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';

export const migrationDirectory = join(__dirname, '..', 'migrations');

export function migrationFiles(): string[] {
  const files = readdirSync(migrationDirectory).filter((name) => name.endsWith('.sql')).sort();
  if (files.length === 0 || !files.every((name, index) =>
    /^\d{3}_[a-z][a-z0-9_]*\.sql$/.test(name) &&
    Number(name.slice(0, 3)) === index + 1
  )) {
    throw new Error('Expected consecutive numbered SQL migrations.');
  }
  return files;
}

export class DatabaseConfigurationError extends Error {}

export async function withDatabase<T>(timeout: number, run: (client: Client) => Promise<T>): Promise<T> {
  const { PGHOST, PGUSER, PGDATABASE } = process.env;
  if (!PGHOST || !PGUSER || !PGDATABASE) {
    throw new DatabaseConfigurationError('Set PGHOST, PGUSER and PGDATABASE.');
  }
  const client = new Client({
    host: PGHOST,
    user: PGUSER,
    database: PGDATABASE,
    application_name: 'brosoft-roadmapper',
    connectionTimeoutMillis: 2000,
    statement_timeout: timeout,
    query_timeout: timeout + 1000,
  });
  // Request and migration failures are handled without emitting connection details.
  client.on('error', () => {});
  try {
    await client.connect();
    return await run(client);
  } finally {
    await client.end();
  }
}

export async function appliedMigrations(client: Client, files: string[]): Promise<number> {
  const relation = await client.query("SELECT to_regclass('public.schema_migrations') IS NOT NULL AS present");
  if (!relation.rows[0].present) {
    return 0;
  }
  const { rows } = await client.query<{ version: number; name: string }>(
    'SELECT version, name FROM public.schema_migrations ORDER BY version',
  );
  if (rows.length === 0 || !rows.every(({ version, name }, index) =>
    version === index + 1 && files[index] === name
  )) {
    throw new Error('Incompatible migration history.');
  }
  return rows.length;
}
