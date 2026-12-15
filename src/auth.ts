import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { maxPasswordBytes, verifyPassword } from './credentials.js';
import { withDatabase } from './database.js';
import { escapeHtml, installationVersionMarkup } from './html.js';
import type { InstallationBuild } from './installation-build.js';
import { readPublicInstanceName } from './instance-settings.js';

const cookieName = '__Host-roadmapper';
const cookieFlags = 'Path=/; Secure; HttpOnly; SameSite=Strict';
const cookieMaxAge = 365 * 24 * 60 * 60;
type Session = { id: string; token: string };
export const operatorOrigin = process.env.ROADMAP_ORIGIN ?? 'https://roadmapper.example.invalid';
function validOrigin(value: string): boolean {
  const url = URL.parse(value);
  return url?.protocol === 'https:' && url.origin === value;
}
if (!validOrigin(operatorOrigin)) throw new Error('ROADMAP_ORIGIN must be a canonical HTTPS origin.');

function digest(token: string): Buffer {
  return createHash('sha256').update(token).digest();
}

function setSessionCookie(response: ServerResponse, token: string, maxAge = cookieMaxAge): void {
  response.setHeader('Set-Cookie', `${cookieName}=${token}; Max-Age=${maxAge}; ${cookieFlags}`);
}

async function issueSession(response: ServerResponse): Promise<void> {
  const token = randomBytes(32).toString('base64url');
  await withDatabase(2000, (client) => client.query(
    'INSERT INTO public.operator_sessions (id, token_digest) VALUES ($1, $2)',
    [randomUUID(), digest(token)],
  ));
  setSessionCookie(response, token);
}

// Every browser mutation, including login, must carry the configured HTTPS Origin.
// Node never derives this decision from Host or a forwarding header.
export function allowOrigin(request: IncomingMessage, response: ServerResponse): boolean {
  if (['GET', 'HEAD', 'OPTIONS'].includes(request.method ?? '') || request.headers.origin === operatorOrigin) return true;
  response.writeHead(403).end();
  return false;
}

export async function activeSession(id: string): Promise<boolean> {
  const { rowCount } = await withDatabase(2000, (client) => client.query(
    'SELECT 1 FROM public.operator_sessions WHERE id = $1', [id],
  ));
  return rowCount === 1;
}

export async function requireSession(
  request: IncomingMessage, response: ServerResponse, browserStart: boolean,
): Promise<Session | undefined> {
  const token = /(?:^|;\s*)__Host-roadmapper=([\w-]{43})(?:;|$)/.exec(request.headers.cookie ?? '')?.[1];
  if (token) {
    const { rows } = await withDatabase(2000, (client) => client.query<{ id: string }>(
      'SELECT id FROM public.operator_sessions WHERE token_digest = $1', [digest(token)],
    ));
    if (rows.length) return { id: rows[0].id, token };
  }
  if (browserStart) {
    response.writeHead(303, { Location: '/login' }).end();
  } else {
    response.writeHead(401).end();
  }
}

export function renewSession(session: Session, response: ServerResponse): void {
  // Renewal only extends the browser cookie. It cannot recreate a deleted session.
  setSessionCookie(response, session.token);
}

export async function logout(id: string, response: ServerResponse): Promise<void> {
  await withDatabase(2000, (client) => client.query(
    'DELETE FROM public.operator_sessions WHERE id = $1', [id],
  ));
  setSessionCookie(response, '', 0);
  response.writeHead(303, { Location: '/login' }).end();
}

export async function operatorSessions(id: string, response: ServerResponse): Promise<void> {
  const { rows } = await withDatabase(2000, (client) => client.query<{ id: string; created_at: Date }>(
    `SELECT id, created_at FROM public.operator_sessions
     WHERE EXISTS (SELECT 1 FROM public.operator_sessions WHERE id = $1)
     ORDER BY created_at DESC, id`, [id],
  ));
  if (!rows.length) {
    response.writeHead(401).end();
    return;
  }
  const title = escapeHtml(await readPublicInstanceName());
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(`<!doctype html>
<html lang="en" class="dapp-document"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Operator sessions · ${title}</title>
<link rel="stylesheet" href="/assets/brosoft-ui/app-shell.css">
<link rel="stylesheet" href="/assets/roadmapper.css">
</head>
<body class="dapp-document__body"><div class="dapp-shell">
<header class="dapp-header">
  <div class="instance-caption"><h1 id="instance-caption">${title}</h1></div>
  <nav aria-label="Roadmapper"><a href="/">Back to Roadmapper</a></nav>
</header>
<main class="dapp-page-scroll operator-sessions"><h1 id="sessions-heading">Operator sessions</h1>
<table id="sessions-table" aria-labelledby="sessions-heading"><thead><tr><th scope="col">Session ID</th><th scope="col">Signed in (UTC)</th><th scope="col">Action</th></tr></thead>
<tbody>${rows.map((row) => `<tr><td><code>${row.id}</code></td><td>${row.created_at.toISOString()}</td>
<td>${row.id === id ? '<form class="project-actions" method="post" action="/logout"><button type="submit">Sign out (current session)</button></form>'
    : `<form class="project-actions" method="post" action="/operator-sessions/${row.id}/revoke"><button type="submit">Revoke session</button></form>`}</td></tr>`).join('')}
</tbody></table></main></div></body></html>`);
}

export async function revokeSession(id: string, target: string, response: ServerResponse): Promise<void> {
  if (id === target) return logout(id, response);
  const authorized = await withDatabase(2000, async (client) => {
    await client.query('BEGIN');
    // Lock both rows in a consistent order so concurrent revocations have a single order.
    const { rows } = await client.query<{ id: string }>(
      'SELECT id FROM public.operator_sessions WHERE id IN ($1, $2) ORDER BY id FOR UPDATE', [id, target],
    );
    const actorActive = rows.some((row) => row.id === id);
    if (actorActive) await client.query('DELETE FROM public.operator_sessions WHERE id = $1', [target]);
    await client.query('COMMIT');
    return actorActive;
  });
  if (authorized) response.writeHead(303, { Location: '/operator-sessions' }).end();
  else response.writeHead(401).end();
}

async function loginPage(response: ServerResponse, build: InstallationBuild | undefined, invalid = false): Promise<void> {
  const title = escapeHtml(await readPublicInstanceName());
  response.writeHead(invalid ? 401 : 200, { 'Content-Type': 'text/html; charset=utf-8' }).end(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign in · ${title}</title>
<style>
* { box-sizing: border-box } body { margin: 0; background: #f3f3f3; color: #242424; font: 14px/1.4 system-ui,sans-serif }
header { background: #262626; color: white; padding: .7rem 1rem; font-weight: 650; overflow-wrap: anywhere }
#installation-version { margin-inline-start: .5rem; color: #d1d1d1; font-size: .82rem; font-weight: 400 }
main { margin: 8vh auto; width: min(22rem,94%); background: white; border: 1px solid #d3d3d3; padding: 1rem }
h1 { margin: 0 0 1rem; font-size: 1.15rem } form { display: grid; gap: .5rem } input,button { font: inherit; padding: .4rem }
button { justify-self: start } [role=alert] { color: #9a3030; border-inline-start: .2rem solid; padding-inline-start: .5rem }
</style></head><body><header><span id="instance-caption">${title}</span> ${installationVersionMarkup(build)}</header><main><h1>Operator sign in</h1>
${invalid ? '<p role="alert"><span aria-hidden="true">✕</span> Sign-in failed.</p>' : ''}
<form method="post" action="/login"><label for="password">Password</label>
<input id="password" type="password" name="password" autocomplete="current-password" maxlength="256" required>
<button type="submit">Sign in</button></form></main></body></html>`);
}

async function passwordFromForm(request: IncomingMessage, response: ServerResponse): Promise<Buffer | undefined> {
  const type = request.headers['content-type']?.split(';')[0].trim();
  if (type !== 'application/x-www-form-urlencoded') {
    response.writeHead(415).end();
    return;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 4096) {
      response.writeHead(413, { Connection: 'close' }).end();
      return;
    }
    chunks.push(chunk);
  }
  const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
  const password = Buffer.from(form.get('password') ?? '');
  if (form.size !== 1 || !password.length || password.length > maxPasswordBytes) {
    response.writeHead(400).end();
    return;
  }
  return password;
}

// A single operator behind one proxy needs one bounded budget, independent of client IP.
const attempts: number[] = [];
let hashing = 0;
export async function login(request: IncomingMessage, response: ServerResponse, build?: InstallationBuild): Promise<void> {
  if (request.method !== 'POST') return loginPage(response, build);
  const password = await passwordFromForm(request, response);
  if (!password) return;
  const now = performance.now();
  while (attempts.length && attempts[0] <= now - 60_000) attempts.shift();
  if (attempts.length >= 8 || hashing >= 2) {
    password.fill(0);
    response.writeHead(429, { 'Retry-After': '60' }).end();
    return;
  }
  attempts.push(now);
  hashing++;
  try {
    if (!await verifyPassword(password)) return loginPage(response, build, true);
    await issueSession(response);
    response.writeHead(303, { Location: '/' }).end();
  } finally {
    hashing--;
    password.fill(0);
  }
}
