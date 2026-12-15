import type { Client } from 'pg';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { withDatabase } from './database.js';
import { saveHealth } from './health.js';
import { AgentProvisioningError } from './agent-provisioning-diagnostics.js';

export type Agent = {
  id: string;
  name: string;
  hostname: string;
  agent_version: string;
  enabled: boolean;
  last_seen_at: string | null;
  online: boolean;
};

export const agentToken = /^[0-9a-f]{64}$/;
export function agentDigest(token: string): Buffer {
  return createHash('sha256').update(token, 'ascii').digest();
}

export function validateAgentIdentity(name: unknown, hostname: unknown): { name: string; hostname: string } {
  const label = typeof name === 'string' ? name.trim() : '';
  if (!label || !label.isWellFormed() || Buffer.byteLength(label) > 200 || /[\x00-\x1f\x7f]/.test(label)) {
    throw new AgentProvisioningError('invalid_name');
  }
  const host = typeof hostname === 'string' ? hostname.toLowerCase() : '';
  if (!host || host.length > 253 ||
      !host.split('.').every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part))) {
    throw new AgentProvisioningError('invalid_hostname');
  }
  return { name: label, hostname: host };
}

export async function insertAgent(
  client: Client, id: string, identity: { name: string; hostname: string }, digest: Buffer,
): Promise<boolean> {
  const result = await client.query(
    `INSERT INTO public.agents (id, name, hostname, token_sha256) VALUES ($1, $2, $3, $4)
     ON CONFLICT DO NOTHING`,
    [id, identity.name, identity.hostname, digest],
  );
  return result.rowCount === 1;
}

export async function writeAgentProvisioning(
  failure: 'registration_write_failed' | 'rotation_write_failed' | 'disable_write_failed',
  write: (client: Client) => Promise<void>,
): Promise<void> {
  let phase: typeof failure | 'database_unavailable' | 'database_close_failed' = 'database_unavailable';
  try {
    await withDatabase(2000, async client => {
      phase = failure;
      await client.query('BEGIN');
      try {
        // PostgreSQL can include the verifier in constraint DETAIL or log bound parameters.
        // Keep primary errors and SQL statements available while protecting this write.
        await client.query(`
          SET LOCAL log_error_verbosity = terse;
          SET LOCAL log_parameter_max_length = 0;
          SET LOCAL log_parameter_max_length_on_error = 0
        `);
        await write(client);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      }
      phase = 'database_close_failed';
    });
  } catch (error) {
    if (error instanceof AgentProvisioningError) throw error;
    throw new AgentProvisioningError(phase);
  }
}

export async function createAgent(value: unknown): Promise<{ id: string; token: string }> {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => key !== 'name' && key !== 'hostname')) {
    throw new AgentProvisioningError('invalid_registration');
  }
  const { name, hostname } = value as Record<string, unknown>;
  const identity = validateAgentIdentity(name, typeof hostname === 'string' ? hostname.trim() : hostname);
  const id = randomUUID();
  const token = randomBytes(32).toString('hex');
  const digest = agentDigest(token);
  await writeAgentProvisioning('registration_write_failed', async client => {
    if (await insertAgent(client, id, identity, digest)) return;
    const { rowCount } = await client.query('SELECT 1 FROM public.agents WHERE hostname = $1', [identity.hostname]);
    throw new AgentProvisioningError(rowCount ? 'hostname_conflict' : 'identity_conflict');
  });
  return { id, token };
}

export function listAgents(): Promise<Agent[]> {
  return withDatabase(2000, client => readAgents(client));
}

export async function readAgents(client: Client, ids?: string[], observedAt?: Date): Promise<Agent[]> {
  const { rows } = await client.query<Agent>(
    `SELECT id, name, hostname, agent_version, enabled, last_seen_at,
       COALESCE(enabled AND last_seen_at > COALESCE($2::timestamptz, statement_timestamp()) - interval '30 seconds', false) AS online
     FROM public.agents WHERE $1::uuid[] IS NULL OR id = ANY($1)
     ORDER BY name, hostname, id`, [ids ?? null, observedAt ?? null]);
  return rows;
}

export function withAgent<T>(
  id: string, token: string, heartbeat: { version: string; os: string; health?: unknown } | undefined, run: (client: Client) => Promise<T>,
): Promise<{ result: T } | undefined> {
  return withDatabase(2000, async client => {
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    try {
      const values = [id, agentDigest(token)];
      const authenticated = heartbeat
        ? await client.query(
          `UPDATE public.agents SET agent_version = $3, os_info = $4,
             last_seen_at = GREATEST(last_seen_at, clock_timestamp())
           WHERE id = $1 AND token_sha256 = $2 AND enabled`, [...values, heartbeat.version, heartbeat.os])
        : await client.query(
          'SELECT id FROM public.agents WHERE id = $1 AND token_sha256 = $2 AND enabled FOR SHARE', values);
      const confirmed = authenticated.rowCount === 1 ? { result: await run(client) } : undefined;
      if (confirmed && heartbeat?.health !== undefined && heartbeat.os.startsWith('linux/')) {
        await saveHealth(client, id, heartbeat.version, heartbeat.health);
      }
      await client.query('COMMIT');
      return confirmed;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    }
  });
}
