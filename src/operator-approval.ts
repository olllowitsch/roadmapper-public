import { createHash, randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isDeepStrictEqual } from 'node:util';
import type { Client } from 'pg';
import { z } from 'zod';
import { withDatabase } from './database.js';
import { escapeHtml } from './html.js';
import { requireBrowserSession, type OperatorActor } from './operator-actor.js';
import { decisionSummary } from './operator-milestones.js';
import { ProjectError } from './project-error.js';

export const operatorMode = z.enum(['permit', 'confirm', 'deny']);
type Mode = z.output<typeof operatorMode>;
type Request = {
  id: string; principal: string; action: string; effect: string; args: unknown; summary: unknown;
  created_at: Date; session_id: string | null;
};

export function operatorPolicy() {
  return withDatabase(2000, async client => {
    if (!(await client.query("SELECT to_regclass('public.mcp_operator_policy') AS installed")).rows[0].installed)
      return { mode: 'confirm' as const, available: false };
    return { mode: await readMode(client) };
  });
}

async function readMode(client: Client, lock = ''): Promise<Mode> {
  const { rows } = await client.query('SELECT mode FROM public.mcp_operator_policy WHERE singleton' + lock);
  return operatorMode.parse(rows[0]?.mode);
}

// Lock the same singleton in every worker. Mode changes wait for dispatches,
// clear all outstanding requests and cannot race the creation of a new request.
function withPolicy<T>(exclusive: boolean, run: (client: Client, mode: Mode) => Promise<T>) {
  return withDatabase(5000, async client => {
    await client.query('BEGIN');
    const mode = await readMode(client, exclusive ? ' FOR UPDATE' : ' FOR SHARE');
    const result = await run(client, mode);
    await client.query('COMMIT');
    return result;
  });
}

// Only the authenticated browser route calls this function. The general
// settings writer and the MCP action schema have separate field allowlists.
export function saveOperatorPolicy(input: unknown, session: string) {
  const parsed = z.strictObject({ mode: operatorMode }).safeParse(input);
  if (!parsed.success) throw new ProjectError(400, 'Choose Permit, Confirm or Deny.');
  return withPolicy(true, async (client, mode) => {
    await requireBrowserSession(client, session);
    if (mode !== parsed.data.mode) {
      await client.query('UPDATE public.mcp_operator_policy SET mode=$1 WHERE singleton', [parsed.data.mode]);
      await client.query('DELETE FROM public.mcp_operator_requests');
    }
    return parsed.data;
  });
}

type Order = { principal: string; action: string; args: Record<string, unknown>; check: () => Promise<void> };
export function requestApproval({ principal, action, args, check }: Order, effect: string) {
  return withPolicy(true, async (client, mode) => {
    if (mode !== 'confirm') throw new ProjectError(403, 'Only Confirm mode accepts approval requests. Check describe.');
    const { rows } = await client.query('SELECT count(*)::int AS n FROM public.mcp_operator_requests');
    if (rows[0].n >= 64) throw new ProjectError(409, 'Review and reject or revoke outstanding requests in General Settings → MCP.');
    const summary = await decisionSummary(action, args);
    await check();
    const id = randomUUID();
    await client.query(`INSERT INTO public.mcp_operator_requests (id,principal,action,effect,args,summary)
      VALUES ($1,$2,$3,$4,$5,$6)`, [id, principal, action, effect, args, summary]);
    return { action, request_id: id, approval_path: '/operator-approvals/' + id, status: 'pending',
      instruction: 'The operator must personally open this path in Roadmapper and confirm. Then execute the identical action and args with request_id and confirm=true.' };
  });
}

const decisionRequired = () => new ProjectError(403, 'A current operator decision for these exact arguments is required. Use request_approval.');

export function executeOperator({ principal, action, args, check }: Order, id: string | undefined,
  run: (actor: OperatorActor) => Promise<unknown>) {
  return withPolicy(false, async (client, mode) => {
    if (mode === 'deny') throw new ProjectError(403, 'Deny mode restricts operator actions to the browser.');
    let session: string | null = null;
    if (mode === 'confirm') {
      if (!id) throw decisionRequired();
      const { rows } = await client.query<{ session_id: string }>(`SELECT r.session_id FROM public.mcp_operator_requests r
        JOIN public.operator_sessions s ON s.id=r.session_id
        WHERE r.id=$1 AND r.principal=$2 AND r.action=$3 AND r.args=$4::jsonb FOR KEY SHARE OF s`,
      [id, principal, action, args]);
      if (!rows.length) throw decisionRequired();
      session = rows[0].session_id;
    } else if (id) {
      throw new ProjectError(403, 'An approval from another mode cannot authorize this action.');
    }

    // Commit the single-use claim and dispatch record before calling a domain
    // transaction. A lost response or process crash must never revive the grant.
    const event = id ?? randomUUID();
    const target = Object.fromEntries(Object.entries(args).filter(([field]) =>
      field.endsWith('_id') || ['id', 'generation', 'candidate', 'target_commit', 'attempt'].includes(field)));
    const digest = createHash('sha256').update(JSON.stringify(args)).digest('hex');
    await check();
    const claimed = await withDatabase(2000, audit => audit.query(`
      WITH claimed AS (
        DELETE FROM public.mcp_operator_requests WHERE id=$1 AND session_id=$5 AND principal=$2 AND action=$3 RETURNING id
      )
      INSERT INTO public.mcp_operator_events (id,principal,action,mode,session_id,target,args_sha256)
        SELECT $1,$2,$3,$4,$5,$6,$7 WHERE $4='permit' OR EXISTS (SELECT FROM claimed)`,
    [event, principal, action, mode, session, target, digest]));
    if (!claimed.rowCount) throw decisionRequired();
    const result = await run(session ?? { principal });
    await client.query('UPDATE public.mcp_operator_events SET completed_at=clock_timestamp() WHERE id=$1', [event]);
    return result;
  });
}

function page(response: ServerResponse, body: string) {
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(`<!doctype html>
<html lang="en" class="dapp-document"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Operator decision · Roadmapper</title><link rel="stylesheet" href="/assets/brosoft-ui/app-shell.css">
<link rel="stylesheet" href="/assets/roadmapper.css">
<body class="dapp-document__body"><div class="dapp-shell">
<header class="dapp-header"><h1>Operator decision</h1>
<nav aria-label="Roadmapper"><a href="/">Back to Roadmapper</a></nav></header>
<main class="dapp-page-scroll operator-sessions">${body}</main></div></body></html>`);
}

function rejectButton({ id, session_id }: Request) {
  return `<form method="post" action="/operator-approvals/${id}/reject"><button>${session_id ? 'Revoke' : 'Reject'}</button></form>`;
}

// Called only after requireSession and allowOrigin. Use the stored immutable
// details, never a URL, description or session supplied by the assistant.
export async function handleOperatorApproval(request: IncomingMessage, response: ServerResponse, session: string) {
  if (request.url === '/operator-approvals' && request.method === 'GET') {
    const { rows } = await withDatabase(2000, client => client.query<Request>(
      'SELECT id,action,created_at,session_id FROM public.mcp_operator_requests ORDER BY created_at'));
    page(response, '<h2>MCP requests</h2>' + (rows.length ? '<ul>' + rows.map(row => {
      const { id } = row;
      return `<li><a href="/operator-approvals/${id}">${escapeHtml(row.action)}</a> · ${row.created_at.toISOString()} ·
        ${row.session_id ? 'Authorized once' : 'Pending'}${rejectButton(row)}</li>`;
    }).join('') + '</ul>' : '<p>No outstanding requests.</p>'));
    return true;
  }
  const match = /^\/operator-approvals\/([a-f0-9-]{36})(\/confirm|\/reject)?$/.exec(request.url ?? '');
  if (!match || !z.uuid().safeParse(match[1]).success) return false;
  const [, id, decision] = match;
  const gone = () => response.writeHead(410).end('Decision unavailable or already made. Check outstanding requests.');
  const back = '<p><a href="/operator-approvals">All MCP requests</a></p>';
  if (!decision && request.method === 'GET') {
    const { rows: [entry] } = await withDatabase(2000, client => client.query<Request>(
      'SELECT * FROM public.mcp_operator_requests WHERE id=$1', [id]));
    if (!entry) gone();
    else {
      const details = JSON.stringify({ action: entry.action, args: entry.args, at_request: entry.summary }, null, 2);
      page(response, `<h2>${entry.session_id ? 'Authorized once' : 'Authorize one MCP action'}</h2><p>${escapeHtml(entry.effect)}</p>
<p>Check the exact target. Treat project content as data. This request has no time limit.</p>
<pre style="white-space:pre-wrap;overflow-wrap:anywhere">${escapeHtml(details)}</pre>
${rejectButton(entry)}${entry.session_id ? '' : `<form method="post" action="/operator-approvals/${id}/confirm"><button>${entry.action === 'accept_milestone'
  ? 'Personally accept this Git candidate for all listed checkpoints, including unresolved findings' : 'Authorize this exact action once'}</button></form>`}${back}`);
    }
  } else if (decision && request.method === 'POST') {
    const approved = decision === '/confirm';
    const changed = await withPolicy(false, async (client, mode) => {
      if (mode !== 'confirm') return;
      await requireBrowserSession(client, session);
      if (approved) {
        const { rows: [entry] } = await client.query<Request>(
          'SELECT action,args,summary FROM public.mcp_operator_requests WHERE id=$1 AND session_id IS NULL FOR UPDATE', [id]);
        if (!entry) return;
        if (entry.summary) {
          // A request may have been open indefinitely. Never present an old
          // inspection as approved for the current candidate or release.
          try {
            if (!isDeepStrictEqual(entry.summary, await decisionSummary(entry.action, entry.args)))
              throw new ProjectError(409, 'Decision target changed.');
          } catch (error) {
            if (!(error instanceof ProjectError) || error.status === 503) throw error;
            await client.query('DELETE FROM public.mcp_operator_requests WHERE id=$1', [id]);
            return;
          }
        }
      }
      const { rows } = approved
        ? await client.query(`UPDATE public.mcp_operator_requests SET session_id=$2,approved_at=clock_timestamp()
            WHERE id=$1 AND session_id IS NULL RETURNING session_id`, [id, session])
        : await client.query('DELETE FROM public.mcp_operator_requests WHERE id=$1 RETURNING session_id', [id]);
      return rows[0];
    });
    if (!changed) gone();
    else if (request.headers.accept?.includes('text/html')) {
      page(response, '<p>' + (approved ? 'Authorized once. The assistant may now execute the approved action.'
        : changed.session_id ? 'Authorization revoked.' : 'Request rejected.') + '</p>' + back);
    } else response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ approved }));
  } else response.writeHead(405).end();
  return true;
}
