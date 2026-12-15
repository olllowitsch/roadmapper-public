import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { exactObject, packetLimit, parseJson, scopeOf, uuidPattern, validatePacket } from './import-contract.js';
import { json } from './project-api.js';
import { ProjectError } from './projects.js';
import { applyImport } from './readonly-import.js';

export const importPath = '/api/import/readonly';

type Credential = { sourceId: string; projectId: string; digest: Buffer };

function loadCredentials(path: string | undefined): Credential[] {
  if (path === undefined) return [];
  try {
    if (!isAbsolute(path)) throw new Error();
    const file = statSync(path);
    if (!file.isFile() || file.size > 32 * 1024 || (file.mode & 0o077) !== 0) throw new Error();
    const config = parseJson(readFileSync(path, 'utf8'));
    if (!Array.isArray(config) || !config.length || config.length > 64) throw new Error();
    const pairs = new Set<string>();
    const digests = new Set<string>();
    return config.map(entry => {
      const { source_id, project_id, token_sha256 } = exactObject(entry, ['source_id', 'project_id', 'token_sha256'], 'credential');
      if (typeof source_id !== 'string' || !uuidPattern.test(source_id) ||
          typeof project_id !== 'string' || !uuidPattern.test(project_id) ||
          typeof token_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(token_sha256)) throw new Error();
      const pair = source_id + '/' + project_id;
      if (pairs.has(pair) || digests.has(token_sha256)) throw new Error();
      pairs.add(pair);
      digests.add(token_sha256);
      return { sourceId: source_id, projectId: project_id, digest: Buffer.from(token_sha256, 'hex') };
    });
  } catch {
    throw new Error('Invalid ROADMAP_IMPORT_CREDENTIALS_FILE configuration.');
  }
}

const credentials = loadCredentials(process.env.ROADMAP_IMPORT_CREDENTIALS_FILE);

function authenticate(request: IncomingMessage): Credential | undefined {
  const token = /^Bearer ([\w-]{43})$/i.exec(request.headers.authorization ?? '')?.[1];
  if (!token) return;
  const digest = createHash('sha256').update(token).digest();
  return credentials.find(credential => timingSafeEqual(credential.digest, digest));
}

async function readPacket(request: IncomingMessage, response: ServerResponse): Promise<Buffer | undefined> {
  if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json' ||
      request.headers['content-encoding'] !== undefined) {
    json(response, 415, { error: 'Use uncompressed application/json.' });
    return;
  }
  function tooLarge(): undefined {
    response.setHeader('Connection', 'close');
    json(response, 413, { error: 'Import packet exceeds 2 MiB.' });
  }
  if (Number(request.headers['content-length']) > packetLimit) return tooLarge();
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > packetLimit) return tooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

export async function handleImport(request: IncomingMessage, response: ServerResponse): Promise<void> {
  if (!credentials.length) return json(response, 404, { error: 'Import unavailable.' });
  if (request.method !== 'POST') {
    response.setHeader('Allow', 'POST');
    return json(response, 405, { error: 'Use POST.' });
  }
  // The backend binds to loopback. The HTTPS proxy overwrites this header.
  if (request.headers['x-forwarded-proto'] !== 'https') {
    return json(response, 403, { error: 'Import requires HTTPS.' });
  }
  const credential = authenticate(request);
  if (!credential) {
    response.setHeader('WWW-Authenticate', 'Bearer');
    return json(response, 401, { error: 'Import authentication required.' });
  }
  try {
    const body = await readPacket(request, response);
    if (!body) return;
    let decoded: string;
    try {
      decoded = new TextDecoder('utf-8', { fatal: true }).decode(body);
    } catch {
      return json(response, 400, { error: 'Import requires valid UTF-8.' });
    }
    const input = parseJson(decoded);
    const { sourceId, projectId } = scopeOf(input);
    if (credential.sourceId !== sourceId || credential.projectId !== projectId) {
      return json(response, 403, { error: 'Import credentials do not allow this source and project.' });
    }
    const packet = validatePacket(input);
    const result = await applyImport(packet, createHash('sha256').update(body).digest('hex'));
    return json(response, 200, { result, packet_number: packet.packet_number });
  } catch (error) {
    if (error instanceof ProjectError) return json(response, error.status, { error: error.message });
    return json(response, 503, { error: 'Import temporarily unavailable.' });
  }
}
