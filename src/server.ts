import { expireWeeklyReserves, quotaSources } from './quota.js';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { appliedMigrations, migrationFiles, withDatabase } from './database.js';
import { allowOrigin, login, logout, operatorSessions, renewSession, requireSession, revokeSession } from './auth.js';
import { agentRegistrationFailure, handleProjectApi, json, readFields } from './project-api.js';
import { AgentProvisioningError } from './agent-provisioning-diagnostics.js';
import { handleImport, importPath } from './import-api.js';
import { agentDownload } from './agent-download.js';
import { agentPath, reportPath, handleAgent } from './agent-api.js';
import { mcpPath, projectMcpHandler } from './project-mcp.js';
import { getSystemHealth } from './health.js';
import { ProjectError, validateId } from './projects.js';
import { uiAssets } from './ui-assets.js';
import { statusSummary, uiPage, type Status } from './ui-page.js';

import { defaultInstanceName, instanceSettings, readInstanceName, saveInstanceSettings } from './instance-settings.js';
import { readInstallationBuild } from './installation-build.js';

const installationBuild = readInstallationBuild(join(__dirname, '..'));
const { version } = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8'));
const downloadAgent = agentDownload(version, join(__dirname, '..', 'downloads'));
const files = migrationFiles();
const handleProjectMcp = projectMcpHandler(version);
const port = Number(process.env.ROADMAP_PORT ?? '8081');
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error('ROADMAP_PORT must be an integer from 0 to 65535.');
  process.exit(1);
}

async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'same-origin');
  response.setHeader('Content-Security-Policy', "frame-ancestors 'none'; form-action 'self'; base-uri 'none'");
  if (await downloadAgent(request, response)) return;
  if (request.url === mcpPath) return handleProjectMcp(request, response);
  if (request.url === agentPath || request.url === reportPath) return handleAgent(request, response);
  if (request.url === importPath) return handleImport(request, response);
  const browserRead = request.method === 'GET' || request.method === 'HEAD';
  if (request.url === '/login' && (browserRead || request.method === 'POST')) {
    if (allowOrigin(request, response)) await login(request, response, installationBuild);
    return;
  }
  const browserStart = browserRead && (request.url === '/' || request.url?.startsWith('/?') === true);
  const session = await requireSession(request, response, browserStart).catch(error => {
    if (request.method !== 'POST' || request.url !== '/api/agents') throw error;
    agentRegistrationFailure(response, new AgentProvisioningError('session_check_failed'));
  });
  if (!session || !allowOrigin(request, response)) return;
  if (request.method === 'POST' && request.url === '/logout') return logout(session.id, response);
  const revoke = /^\/operator-sessions\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/revoke$/.exec(request.url ?? '');
  if (request.method === 'POST' && revoke) return revokeSession(session.id, revoke[1], response);
  if (browserRead) renewSession(session, response);
  if (browserRead && request.url === '/operator-sessions') return operatorSessions(session.id, response);

  const asset = request.method === 'GET' && request.url ? uiAssets.get(request.url) : undefined;
  if (asset) {
    try {
      const body = await readFile(asset.path);
      response.writeHead(200, {
        'content-type': asset.type,
      }).end(body);
    } catch {
      response.writeHead(500).end();
    }
    return;
  }

  const url = new URL(request.url ?? '/', 'http://localhost');
  if (request.method === 'GET' && url.pathname === '/api/codex-quota') {
    return json(response, 200, await quotaSources());
  }

  if (request.method === 'GET' && url.pathname === '/api/health') {
    const projectId = url.searchParams.get('project') ?? undefined;
    try {
      if (projectId !== undefined) validateId(projectId, 'project');
      return json(response, 200, await getSystemHealth(projectId));
    } catch (error) {
      if (error instanceof ProjectError) return json(response, error.status, { error: error.message });
      return json(response, 503, { error: 'Health observations unavailable.' });
    }
  }

  if (request.method === 'GET' && request.url === '/api/settings') {
    return json(response, 200, await instanceSettings());
  }
  if (request.method === 'PUT' && request.url === '/api/settings') {
    try {
      const body = await readFields(request, response, 'Settings');
      if (!body) return;
      const settings = await saveInstanceSettings(body.fields, session.id);
      if (settings === undefined) return json(response, 401, { error: 'Operator session is no longer active.' });
      json(response, 200, settings);
    } catch (error) {
      if (error instanceof ProjectError) return json(response, error.status, { error: error.message });
      return json(response, 503, { error: 'Could not save instance settings. Try again.' });
    }
    return;
  }

  if (await handleProjectApi(request, response, session.id)) return;
  if (!browserStart && (request.method !== 'GET' || request.url !== '/api/status')) {
    response.writeHead(404).end();
    return;
  }

  const unavailable: Status = { text: 'Unavailable', severity: 'error' };
  let title = defaultInstanceName;
  let database = unavailable;
  let migrations = unavailable;
  try {
    await withDatabase(2000, async (client) => {
      await client.query('SELECT 1');
      database = { text: 'Connected', severity: 'success' };
      const applied = await appliedMigrations(client, files);
      migrations = applied === files.length
        ? { text: `Up to date (${applied}/${files.length})`, severity: 'success' }
        : { text: `Pending (${applied}/${files.length})`, severity: 'warning' };
      if (browserStart && applied >= 25) title = await readInstanceName(client);
    });
  } catch {
    // Serve only the last confirmed state, free of connection and SQL details.
  }

  const status = migrations.severity === 'success' ? 200 : 503;
  if (request.url === '/api/status') {
    return json(response, status, {
      database, migrations, summary: statusSummary(migrations), installationBuild: installationBuild ?? null,
    });
  }
  response.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
  }).end(uiPage(title, version, database, migrations, installationBuild));
}

const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, (request, response) => {
  handle(request, response).catch(() => {
    if (response.headersSent) {
      response.destroy();
      return;
    }
    response.removeHeader('Set-Cookie');
    response.writeHead(503).end('Service unavailable.');
  });
});

server.on('error', () => {
  console.error('Cannot listen on the configured loopback port.');
  process.exitCode = 1;
});
server.listen(port, '127.0.0.1', () => {
  console.log(`Listening on http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
});

async function checkWeeklyReserves() {
  try {
    await expireWeeklyReserves();
  } catch {
    // The next sweep retries. Automatic starts always perform their own check.
  } finally {
    setTimeout(checkWeeklyReserves, 15_000).unref();
  }
}
if (files.length >= 37) setTimeout(checkWeeklyReserves, 15_000).unref();
