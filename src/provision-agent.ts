import { DatabaseError } from 'pg';
import { agentDigest, agentToken, insertAgent, validateAgentIdentity, writeAgentProvisioning } from './agents.js';
import { AgentProvisioningError, reportAgentProvisioningFailure } from './agent-provisioning-diagnostics.js';
import { validateId } from './projects.js';

const [action, id, name, hostname, ...extra] = process.argv.slice(2);

async function readDigest(): Promise<Buffer> {
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      size += chunk.length;
      if (size > 65) throw new Error();
      chunks.push(chunk);
    }
    const token = Buffer.concat(chunks).toString('utf8').replace(/\n$/, '');
    if (token.length !== 64 || !agentToken.test(token)) throw new Error();
    return agentDigest(token);
  } catch {
    throw new AgentProvisioningError('invalid_token');
  }
}

async function run(): Promise<void> {
  if ((action !== 'create' && action !== 'rotate' && action !== 'disable') || id === undefined ||
      extra.length || (action !== 'create' && name !== undefined)) {
    throw new AgentProvisioningError('invalid_command');
  }
  try {
    validateId(id, 'agent');
  } catch {
    throw new AgentProvisioningError('invalid_id');
  }
  if (action === 'create') {
    const identity = validateAgentIdentity(name, hostname);
    const digest = await readDigest();
    await writeAgentProvisioning('registration_write_failed', async client => {
      if (!await insertAgent(client, id, identity, digest)) throw new AgentProvisioningError('identity_conflict');
    });
  } else if (action === 'rotate') {
    const digest = await readDigest();
    await writeAgentProvisioning('rotation_write_failed', async client => {
      try {
        const result = await client.query(
          'UPDATE public.agents SET token_sha256 = $2, enabled = true, last_seen_at = NULL WHERE id = $1 AND token_sha256 <> $2',
          [id, digest]);
        if (!result.rowCount) throw new AgentProvisioningError('rotation_conflict');
      } catch (error) {
        if (error instanceof DatabaseError && error.code === '23505' && error.constraint === 'agents_token_sha256_key') {
          throw new AgentProvisioningError('rotation_conflict');
        }
        throw error;
      }
    });
  } else {
    await writeAgentProvisioning('disable_write_failed', async client => {
      const { rowCount } = await client.query('UPDATE public.agents SET enabled = false WHERE id = $1', [id]);
      if (!rowCount) throw new AgentProvisioningError('agent_missing');
    });
  }
  console.log('Agent provisioning updated.');
}

run().catch(error => {
  const operation = action === 'create' || action === 'rotate' || action === 'disable' ? action : 'command';
  reportAgentProvisioningFailure(operation,
    error instanceof AgentProvisioningError ? error : new AgentProvisioningError('registration_prepare_failed'));
  process.exitCode = 1;
});
