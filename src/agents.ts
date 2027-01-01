import { capabilities } from './executors.js';
import { DatabaseError, type Client } from 'pg';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { migrationFiles, withDatabase } from './database.js';
import { stopRunsForDisabledAgent } from './development-runs.js';
import { pauseOfflineSource, quotaSourceOffline } from './quota.js';
import { saveHealth } from './health.js';
import { AgentProvisioningError } from './agent-provisioning-diagnostics.js';
import { isPermitActor, type OperatorActor } from './operator-actor.js';

export type Agent = {
  id: string;
  name: string;
  hostname: string;
  agent_version: string;
  enabled: boolean;
  last_seen_at: string | null;
  online: boolean;
  executors?: import('./executors.js').Matrix;
  administrative_test_capability?: boolean;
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
        // A release shipping audit support must not provision against an unmigrated database.
        if (migrationFiles().includes('029_agent_lifecycle.sql')) {
          const audit = await client.query(`SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.agents'::regclass
            AND tgname = 'agent_lifecycle' AND tgenabled IN ('O', 'A')`);
          if (!audit.rowCount) throw new AgentProvisioningError(failure);
        }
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

async function identifyOperator(client: Client, session: string): Promise<void> {
  const { rowCount } = await client.query(
    `SELECT set_config('roadmapper.operator_session', id::text, true)
       FROM public.operator_sessions WHERE id = $1 FOR KEY SHARE`, [session]);
  if (!rowCount) throw new AgentProvisioningError('session_expired');
}

export async function createAgent(value: unknown, session: string): Promise<{ id: string; token: string }> {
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
    await identifyOperator(client, session);
    if (await insertAgent(client, id, identity, digest)) return;
    const { rowCount } = await client.query('SELECT 1 FROM public.agents WHERE hostname = $1', [identity.hostname]);
    throw new AgentProvisioningError(rowCount ? 'hostname_conflict' : 'identity_conflict');
  });
  return { id, token };
}

export function activeAgentJobs(client: Client, id: string) {
  return client.query(`SELECT id FROM public.jobs WHERE assigned_agent_id=$1
    AND (status='running' OR (status='queued' AND
      (launch_id IS NOT NULL OR (execution_id IS NOT NULL AND NOT managed_execution))))`, [id]);
}

// Only the two-argument local provisioning command has emergency powers.
// An explicitly missing actor must fail closed even when called from JS.
export async function changeAgent(id: string, digest: Buffer | null, ...authorization: [] | [actor: OperatorActor]) {
  const local = authorization.length === 0;
  const [actor] = authorization;
  let interrupted: string[] = [];
  await writeAgentProvisioning(digest ? 'rotation_write_failed' : 'disable_write_failed', async client => {
    if (!local) {
      if (typeof actor === 'string' && actor) await identifyOperator(client, actor);
      else if (digest !== null || !isPermitActor(actor)) throw new AgentProvisioningError('session_expired');
    }
    try {
      const result = digest
        ? await client.query(
          `UPDATE public.agents SET token_sha256 = $2, enabled = true, last_seen_at = NULL
           WHERE id = $1 AND token_sha256 <> $2 AND (enabled OR $3)`, [id, digest, local])
        : await client.query('UPDATE public.agents SET enabled = false WHERE id = $1', [id]);
      if (!result.rowCount) throw new AgentProvisioningError(digest ? 'rotation_conflict' : 'agent_missing');
      if (!digest) {
        // UPDATE waits for withAgent's reservation/launch/report transaction.
        // Read again under that lock. A grant can precede started, and a
        // legacy delivery needs no grant at all. A conflict rolls back the
        // disable and its lifecycle event together.
        const active = await activeAgentJobs(client, id);
        if (active.rowCount && !local) throw new AgentProvisioningError('agent_busy');
        await stopRunsForDisabledAgent(client, id, !!active.rowCount);
        if (active.rowCount) {
          // Local emergency revocation closes the controller order only.
          // Retain received output and the execution identity. No synthetic
          // exit, result, agent report, completion handler or Git cleanup.
          const cancelled = await client.query(`UPDATE public.jobs j SET status='cancelled',
            cancel_requested_at=coalesce(cancel_requested_at,clock_timestamp()),
            finished_at=greatest(started_at,clock_timestamp()),
            stdout=(SELECT string_agg(content,''::bytea ORDER BY sequence_number) FROM public.job_outputs
              WHERE job_id=j.id AND stream='stdout'),
            stderr=(SELECT string_agg(content,''::bytea ORDER BY sequence_number) FROM public.job_outputs
              WHERE job_id=j.id AND stream='stderr'),
            stdout_truncated=true, stderr_truncated=true
            WHERE id=ANY($1::uuid[]) AND status IN ('queued','running') RETURNING id`, [active.rows.map(row => row.id)]);
          interrupted = cancelled.rows.map(row => row.id);
        }
      }
    } catch (error) {
      if (error instanceof DatabaseError && error.code === '23505' && error.constraint === 'agents_token_sha256_key') {
        throw new AgentProvisioningError('rotation_conflict');
      }
      throw error;
    }
  });
  return interrupted;
}

export function listAgents(): Promise<Agent[]> {
  return withDatabase(2000, client => readAgents(client));
}

export async function readAgents(client: Client, ids?: string[], observedAt?: Date): Promise<Agent[]> {
  const { rows } = await client.query<Agent>(
    `SELECT id, name, hostname, agent_version, enabled, last_seen_at, executors,
       COALESCE(enabled AND last_seen_at > COALESCE($2::timestamptz, statement_timestamp()) - interval '30 seconds', false) AS online,
       (to_jsonb(agents)->>'administrative_test_capability')::boolean AS administrative_test_capability
     FROM public.agents WHERE $1::uuid[] IS NULL OR id = ANY($1)
     ORDER BY name, hostname, id`, [ids ?? null, observedAt ?? null]);
  for (const agent of rows) {
    agent.executors = capabilities.safeParse(agent.executors).data;
    if (!agent.executors?.length) delete agent.executors;
    if (agent.administrative_test_capability == null) delete agent.administrative_test_capability;
  }
  return rows;
}

export function withAgent<T>(
  id: string, token: string, heartbeat: { version: string; os: string; health?: unknown } | undefined, run: (client: Client) => Promise<T>, readOnly = false,
): Promise<{ result: T } | undefined> {
  return withDatabase(2000, async client => {
    await client.query(readOnly ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN ISOLATION LEVEL READ COMMITTED');
    try {
      const values = [id, agentDigest(token)];
      const authenticated = heartbeat
        ? await client.query(
          `WITH previous AS (
             SELECT id, last_seen_at FROM public.agents
             WHERE id=$1 AND token_sha256=$2 AND enabled FOR NO KEY UPDATE
           )
           UPDATE public.agents a SET agent_version=$3, os_info=$4,
             last_seen_at=GREATEST(previous.last_seen_at, clock_timestamp())
           FROM previous WHERE a.id=previous.id RETURNING previous.last_seen_at AS previous_seen`, [...values, heartbeat.version, heartbeat.os])
        : await client.query(
          'SELECT id FROM public.agents WHERE id = $1 AND token_sha256 = $2 AND enabled' + (readOnly ? '' : ' FOR SHARE'), values);
      if (heartbeat && authenticated.rowCount && quotaSourceOffline(authenticated.rows[0].previous_seen, Date.now())) {
        await pauseOfflineSource(client, id);
      }
      // Dispatch must see resource pressure reported by this very poll.
      if (authenticated.rowCount && heartbeat?.health !== undefined && heartbeat.os.startsWith('linux/')) {
        await saveHealth(client, id, heartbeat.version, heartbeat.health);
      }
      const confirmed = authenticated.rowCount === 1 ? { result: await run(client) } : undefined;
      await client.query('COMMIT');
      return confirmed;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    }
  });
}
