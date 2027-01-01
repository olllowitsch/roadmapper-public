import { createHash, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isAbsolute } from 'node:path';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler, isJsonContentType } from '@modelcontextprotocol/server';
import { operatorOrigin } from './auth.js';
import { json } from './project-api.js';
import { createProjectMcp } from './project-mcp-tools.js';
import { ProjectError } from './projects.js';

export const mcpPath = '/mcp';
const credentialFile = process.env.ROADMAP_MCP_CREDENTIAL_FILE;
const maxRequestBodySize = 2 * 1024 * 1024;
const utf8 = new TextDecoder('utf-8', { fatal: true });

class McpRequestError extends Error {
  constructor(readonly status: 400 | 413, message: string) {
    super(message);
  }
}

async function readMcpJson(request: IncomingMessage): Promise<unknown> {
  const tooLarge = () => new McpRequestError(413, `Payload Too Large: Request body must not exceed ${maxRequestBodySize} bytes`);
  if (Number(request.headers['content-length']) > maxRequestBodySize) throw tooLarge();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxRequestBodySize) throw tooLarge();
    chunks.push(chunk);
  }
  let text: string;
  try {
    text = utf8.decode(Buffer.concat(chunks));
  } catch {
    throw new McpRequestError(400, 'Parse error: MCP request body is not valid UTF-8.');
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new McpRequestError(400, 'Parse error: Invalid JSON');
  }
}

async function authenticated(authorization: string | undefined): Promise<boolean> {
  const token = /^Bearer ([\w-]{43})$/i.exec(authorization ?? '')?.[1];
  if (!token || !credentialFile || !isAbsolute(credentialFile)) return false;

  try {
    // Read the verifier on each request so removal or atomic replacement revokes access.
    const file = await open(credentialFile, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || (info.mode & 0o077) !== 0 || ![64, 65].includes(info.size)) return false;
      const buffer = Buffer.alloc(66);
      const { bytesRead } = await file.read(buffer);
      const verifier = buffer.subarray(0, bytesRead).toString('latin1');
      if (!/^[0-9a-f]{64}\n?$/.test(verifier)) return false;
      return timingSafeEqual(Buffer.from(verifier.slice(0, 64), 'hex'), createHash('sha256').update(token).digest());
    } finally {
      await file.close();
    }
  } catch {
    return false;
  }
}

export function projectMcpHandler(version: string) {
  const handle = toNodeHandler(createMcpHandler(({ requestInfo }) => {
    const authorization = requestInfo?.headers.get('authorization') ?? '';
    // The scheme is case-insensitive. Keep the audit identity distinct from
    // the stored verifier and never use client-supplied identity metadata.
    const principal = createHash('sha256').update(authorization.replace(/^bearer /i, 'Bearer ')).digest('hex');
    return createProjectMcp(version, async () => {
      if (!await authenticated(authorization)) throw new ProjectError(401, 'The MCP bearer is no longer authorized.');
    }, undefined, principal);
  }, {
    maxRequestBodySize,
  }), { maxRequestBodySize });

  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    // The existing Nginx proxy overwrites the forwarded scheme; Node binds to loopback.
    if (request.headers['x-forwarded-proto'] !== 'https' ||
        (request.headers.origin !== undefined && request.headers.origin !== operatorOrigin)) {
      response.writeHead(403).end();
      return;
    }
    if (!await authenticated(request.headers.authorization)) {
      response.writeHead(401, { 'WWW-Authenticate': 'Bearer realm="Roadmapper MCP"' }).end();
      return;
    }
    if (request.method !== 'POST' || !isJsonContentType(request.headers['content-type'] ?? null)) {
      await handle(request, response);
      return;
    }

    // The SDK's default Node decoder replaces invalid bytes before tool validation.
    let body: unknown;
    try {
      body = await readMcpJson(request);
    } catch (error) {
      if (response.destroyed) return;
      const { status, message } = error instanceof McpRequestError ? error
        : { status: 400, message: 'Parse error: the request body could not be read' };
      if (status === 413) response.setHeader('Connection', 'close');
      json(response, status, { jsonrpc: '2.0', id: null, error: { code: status === 413 ? -32000 : -32700, message } });
      return;
    }
    await handle(request, response, body);
  };
}
