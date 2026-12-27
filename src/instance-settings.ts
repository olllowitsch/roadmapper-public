import type { Client } from 'pg';
import { withDatabase } from './database.js';
import { stopRunsForReserveChange } from './development-runs.js';
import { ProjectError } from './projects.js';
import { defaultWeeklyReserve, lockWeeklyReserve, readWeeklyReservePercent, stopSourcesAtNewReserve } from './quota.js';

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

async function hasStaticReserve(client: Client) {
  return Boolean((await client.query('SELECT 1 FROM public.schema_migrations WHERE version=47')).rowCount);
}

export function instanceSettings() {
  return withDatabase(2000, async client => {
    const schema = await client.query("SELECT to_regclass('public.instance_settings') IS NOT NULL AS ready");
    if (!schema.rows[0].ready) return { instance_name: defaultInstanceName, weekly_reserve_percent: null };
    const { rows } = await client.query<{ instance_name: string; weekly_reserve_percent: number | null }>(`
      SELECT COALESCE(s.instance_name, $1) AS instance_name,
        CASE WHEN EXISTS (SELECT 1 FROM public.schema_migrations WHERE version=47)
          THEN COALESCE((to_jsonb(s)->>'weekly_reserve_percent')::smallint, $2) END AS weekly_reserve_percent
      FROM (VALUES (true)) AS settings(singleton)
      LEFT JOIN public.instance_settings s USING (singleton)`, [defaultInstanceName, defaultWeeklyReserve]);
    return rows[0];
  });
}

export async function saveInstanceSettings(input: unknown, sessionId: string) {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw new ProjectError(400, 'Invalid fields in settings.');
  const fields = input as Record<string, unknown>;
  const keys = Object.keys(fields);
  if (!keys.length || keys.some(key => key !== 'instance_name' && key !== 'weekly_reserve_percent'))
    throw new ProjectError(400, 'Invalid fields in settings.');
  const name = typeof fields.instance_name === 'string' ? fields.instance_name.trim() : null;
  if (Object.hasOwn(fields, 'instance_name') && (!name || !name.isWellFormed() ||
      /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(name) || Buffer.byteLength(name) > 200)) {
    throw new ProjectError(400, 'Enter a single-line instance name of 1 to 200 UTF-8 bytes.');
  }
  if (!Object.hasOwn(fields, 'weekly_reserve_percent')) {
    const { rowCount } = await withDatabase(2000, client => client.query(
      `INSERT INTO public.instance_settings (instance_name)
       SELECT $1 FROM public.operator_sessions WHERE id = $2 FOR KEY SHARE
       ON CONFLICT (singleton) DO UPDATE SET instance_name = EXCLUDED.instance_name`, [name, sessionId]));
    return rowCount ? { instance_name: name } : undefined;
  }
  const reserve = fields.weekly_reserve_percent;
  if (typeof reserve !== 'number' || !Number.isInteger(reserve) || reserve < 0 || reserve > 100)
    throw new ProjectError(400, 'Enter a whole weekly reserve percentage from 0 to 100.');
  return withDatabase(2000, async client => {
    await client.query('BEGIN');
    if (!await hasStaticReserve(client)) throw new ProjectError(409, 'Fixed weekly quota reserve requires migration 047.');
    await lockWeeklyReserve(client, true);
    const previous = await readWeeklyReservePercent(client);
    const { rows } = await client.query<{ instance_name: string; weekly_reserve_percent: number }>(
      `INSERT INTO public.instance_settings AS s (instance_name, weekly_reserve_percent)
       SELECT COALESCE($1, $4), $3 FROM public.operator_sessions WHERE id = $2 FOR KEY SHARE
       ON CONFLICT (singleton) DO UPDATE SET instance_name = COALESCE($1, s.instance_name),
         weekly_reserve_percent = EXCLUDED.weekly_reserve_percent
       RETURNING instance_name, weekly_reserve_percent`, [name, sessionId, reserve, defaultInstanceName]);
    if (rows.length && previous !== reserve) {
      await stopSourcesAtNewReserve(client, previous, reserve);
      await stopRunsForReserveChange(client);
    }
    await client.query('COMMIT');
    return rows[0];
  });
}
