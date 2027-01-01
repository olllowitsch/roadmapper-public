import type { Client } from 'pg';
import { ProjectError } from './project-error.js';

// Only the MCP dispatcher constructs the object after authorizing a Permit
// action. Browser and individually approved actions retain their real session.
export type OperatorActor = string | { principal: string };

export function isPermitActor(actor: OperatorActor | undefined): actor is { principal: string } {
  return typeof actor === 'object' && actor !== null && Object.hasOwn(actor, 'principal') &&
    typeof actor.principal === 'string' && /^[0-9a-f]{64}$/.test(actor.principal);
}

export async function requireOperatorActor(client: Client, actor: OperatorActor | undefined) {
  if (isPermitActor(actor)) return;
  await requireBrowserSession(client, actor);
}

export async function requireBrowserSession(client: Client, session: string | undefined) {
  if (typeof session !== 'string' || !session ||
      !(await client.query('SELECT 1 FROM public.operator_sessions WHERE id=$1 FOR SHARE', [session])).rowCount)
    throw new ProjectError(401, 'Operator session is no longer active.');
}
