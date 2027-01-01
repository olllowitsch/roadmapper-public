import { changeAgent, agentDigest, agentToken, insertAgent, validateAgentIdentity, writeAgentProvisioning } from './agents.js';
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
  } else {
    const interrupted = await changeAgent(id, action === 'rotate' ? await readDigest() : null);
    if (interrupted.length) console.log('Controller orders cancelled without verification: ' + interrupted.join(', ') +
      '. Process termination is unknown. Check the host and preserve private files before reuse or discard.');
  }
  console.log('Agent provisioning updated.');
}

run().catch(error => {
  const operation = action === 'create' || action === 'rotate' || action === 'disable' ? action : 'command';
  reportAgentProvisioningFailure(operation,
    error instanceof AgentProvisioningError ? error : new AgentProvisioningError('registration_prepare_failed'));
  process.exitCode = 1;
});
