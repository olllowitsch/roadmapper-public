import type { Client } from 'pg';
import { withDatabase } from './database.js';
import { exactObject } from './import-contract.js';
import { ProjectError } from './projects.js';

export const defaultInstanceName = 'Brosoft Roadmapper';

export async function readInstanceName(client: Client): Promise<string> {
  const { rows } = await client.query<{ instance_name: string }>(
    'SELECT instance_name FROM public.instance_settings WHERE singleton',
  );
  return rows[0]?.instance_name ?? defaultInstanceName;
}

export async function readPublicInstanceName(): Promise<string> {
  try {
    return await withDatabase(2000, readInstanceName);
  } catch {
    // The sign-in page remains available during database outages and upgrades.
    return defaultInstanceName;
  }
}

export async function saveInstanceName(input: unknown, sessionId: string): Promise<string | undefined> {
  const fields = exactObject(input, ['instance_name'], 'settings');
  const name = typeof fields.instance_name === 'string' ? fields.instance_name.trim() : '';
  if (!name || !name.isWellFormed() || /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(name) ||
      Buffer.byteLength(name) > 200) {
    throw new ProjectError(400, 'Enter a single-line instance name of 1 to 200 UTF-8 bytes.');
  }
  const { rowCount } = await withDatabase(2000, (client) => client.query(
    `INSERT INTO public.instance_settings (instance_name)
     SELECT $1 FROM public.operator_sessions WHERE id = $2 FOR KEY SHARE
     ON CONFLICT (singleton) DO UPDATE SET instance_name = EXCLUDED.instance_name`,
    [name, sessionId],
  ));
  return rowCount ? name : undefined;
}
