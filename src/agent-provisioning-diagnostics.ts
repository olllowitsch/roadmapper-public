import { randomUUID } from 'node:crypto';

const diagnostics = {
  invalid_content_type: [415, 'request', 'Use application/json.'],
  request_too_large: [413, 'request', 'Agent registration request is too large.'],
  invalid_json: [400, 'request', 'Send a valid JSON object for agent registration.'],
  request_read_failed: [503, 'request', 'Could not read the agent registration request. Try again.'],
  invalid_registration: [400, 'validation', 'Agent registration accepts only the name and hostname fields.'],
  invalid_name: [400, 'validation', 'Enter an agent name of 1 to 200 UTF-8 bytes without control characters.', 'name'],
  invalid_hostname: [400, 'validation', 'Enter a hostname of up to 253 characters. Separate labels with dots. Each label can have up to 63 letters, digits or hyphens and must start and end with a letter or digit.', 'hostname'],
  invalid_command: [400, 'validation', 'Use create <uuid> <name> <hostname>, rotate <uuid>, or disable <uuid>.'],
  invalid_id: [400, 'validation', 'Enter a valid agent UUID.', 'id'],
  invalid_token: [400, 'validation', 'Supply a token of 64 lowercase hexadecimal digits through stdin.', 'token'],
  session_expired: [401, 'session_check', 'Operator session is no longer active.'],
  session_check_failed: [503, 'session_check', 'Could not verify the operator session for agent registration. Try again.'],
  hostname_conflict: [409, 'registration_write', 'An agent with this hostname already exists.', 'hostname'],
  identity_conflict: [409, 'registration_write', 'An agent with this UUID, hostname or token already exists.'],
  rotation_conflict: [409, 'rotation_write', 'Rotation requires an existing agent UUID and a new, unused token.'],
  agent_missing: [404, 'disable_write', 'No agent with this UUID exists.', 'id'],
  agent_busy: [409, 'disable_write', 'This agent has active work. Pause or stop the workflow, wait for the job to finish, then disable the agent.'],
  registration_prepare_failed: [503, 'registration_prepare', 'Could not prepare the new agent identity. Try again.'],
  database_unavailable: [503, 'database_connection', 'Could not connect to the agent database. Check database availability and configuration.'],
  registration_write_failed: [503, 'registration_write', 'Could not save the agent registration. Check database availability, schema and permissions.'],
  rotation_write_failed: [503, 'rotation_write', 'Could not save the new agent token. Check database availability, schema and permissions.'],
  disable_write_failed: [503, 'disable_write', 'Could not disable the agent. Check database availability, schema and permissions.'],
  database_close_failed: [503, 'database_close', 'Could not confirm completion. Check the existing agent record before retrying.'],
} as const;

export class AgentProvisioningError extends Error {
  constructor(readonly code: keyof typeof diagnostics) {
    super(diagnostics[code][2]);
  }
}

export function reportAgentProvisioningFailure(
  operation: 'register' | 'create' | 'rotate' | 'disable' | 'command', failure: AgentProvisioningError,
) {
  const [status, phase, message, field] = diagnostics[failure.code];
  const diagnostic = {
    correlation_id: randomUUID(), code: failure.code, phase, ...(field ? { field } : {}),
  };
  // Only fixed classifications and a server-generated reference cross this boundary.
  const body = { error: message, ...diagnostic };
  console.error(JSON.stringify({ event: 'agent_provisioning_failed', operation, ...body }));
  return { status, body };
}
