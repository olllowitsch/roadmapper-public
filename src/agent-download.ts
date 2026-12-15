import { open } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';

export function agentArchiveName(version: string): string {
  return `roadmapper-agent-${version}-linux-amd64.tar.gz`;
}

export function agentDownload(version: string, directory: string) {
  const archive = agentArchiveName(version);
  const assets = new Map([
    [`/downloads/${archive}`, { name: archive, type: 'application/gzip' }],
    [`/downloads/${archive}.sha256`, { name: archive + '.sha256', type: 'text/plain; charset=utf-8' }],
  ]);
  return async (request: IncomingMessage, response: ServerResponse): Promise<boolean> => {
    const asset = assets.get(request.url ?? '');
    if (!asset || (request.method !== 'GET' && request.method !== 'HEAD')) return false;

    const file = await open(join(directory, asset.name), 'r').catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
    if (!file) {
      response.writeHead(404).end();
      return true;
    }

    try {
      const { size } = await file.stat();
      response.writeHead(200, {
        'Content-Type': asset.type,
        'Content-Length': size,
        'Content-Disposition': `attachment; filename="${asset.name}"`,
      });
      if (request.method === 'HEAD') response.end();
      else await pipeline(file.createReadStream({ autoClose: false }), response).catch(() => response.destroy());
    } finally {
      await file.close();
    }
    return true;
  };
}
