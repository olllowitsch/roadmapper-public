import { randomUUID, createHash } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { z } from 'zod';
import { ProjectError, validateId } from './projects.js';
import { exportSnapshot, sha256, type ExportRepository } from './project-export-data.js';

const mib = 1024 * 1024;
const packLimit = 64 * mib;
const chunkLimit = 256 * 1024;
const retention = 5 * 60_000;
const oid = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const inventory = z.strictObject({
  format: z.enum(['sha1', 'sha256']),
  head: oid,
  refs: z.array(z.strictObject({ name: z.string().regex(/^refs\/(heads|tags)\/[^\x00-\x20\x7f]+$/), object: oid })).max(8192),
  worktrees: z.array(z.strictObject({ revision: z.uuid(), head: oid, index: oid, tree: oid })).max(2048),
  witness: digest,
});
type Inventory = z.infer<typeof inventory>;
type File = { path: string; data: Buffer; sha256: string };
type Ticket = {
  id: string; project: string; session: string;
  state: 'collecting' | 'ready' | 'failed';
  detail: string; files?: File[]; source?: { project_id: string; schema: number; instance_name: string | null }; expires: number;
};
let ticket: Ticket | undefined;
const queued = new Map<string, {
  order: ExportRepository & { id: string; verify: boolean };
  verifier?: Buffer;
  report: (fields: Record<string, unknown>) => void;
}>();

function collect(repository: ExportRepository, allowance: number, verify = false): Promise<{ observation: Inventory; data: Buffer }> {
  const order = { ...repository, id: randomUUID(), verify };
  const chunks: Buffer[] = [];
  const hash = createHash('sha256');
  let length = 0;
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      queued.delete(order.id);
      clearTimeout(wait);
      clearTimeout(timeout);
    };
    const fail = (detail: string) => {
      cleanup();
      reject(new ProjectError(409, detail));
    };
    const wait = setTimeout(() => {
      if (!queued.get(order.id)?.verifier) fail('The assigned agent did not accept the Git export. Check its availability and version.');
    }, 15_000);
    const timeout = setTimeout(() => fail('The assigned agent did not complete Git export in time.'), 120_000);
    queued.set(order.id, {
      order,
      report(fields) {
        if (typeof fields.error === 'string') {
          return fail('Git export failed: ' + fields.error.slice(0, 300));
        }
        if (typeof fields.chunk === 'string') {
          const chunk = Buffer.from(fields.chunk, 'base64');
          if (verify || fields.sequence !== chunks.length || chunk.length === 0 || chunk.length > chunkLimit ||
              chunk.toString('base64') !== fields.chunk || length + chunk.length > allowance) {
            fail('The Git pack is invalid or exceeds the project export limit.');
            throw new ProjectError(409, 'Invalid Git export chunk.');
          }
          chunks.push(chunk);
          hash.update(chunk);
          length += chunk.length;
          return;
        }
        const parsed = inventory.safeParse(fields.inventory);
        const validPack = () => length >= 32 && chunks[0]?.subarray(0, 4).toString('ascii') === 'PACK' &&
          fields.sha256 === hash.digest('hex');
        if (!parsed.success || (verify ? length !== 0 : !validPack())) {
          return fail('The Git export receipt could not be verified.');
        }
        cleanup();
        resolve({ observation: parsed.data, data: Buffer.concat(chunks, length) });
      },
    });
  });
}

export function nextProjectExport(agent: string, verifier: Buffer) {
  for (const task of queued.values()) {
    if (task.order.agent !== agent || task.verifier) continue;
    task.verifier = verifier;
    const { agent: _, ...order } = task.order;
    return order;
  }
}

export function reportProjectExport(agent: string, verifier: Buffer, fields: Record<string, unknown>) {
  const task = typeof fields.export_id === 'string' ? queued.get(fields.export_id) : undefined;
  if (!task || task.order.agent !== agent || !task.verifier?.equals(verifier)) {
    throw new ProjectError(409, 'Git export request is stale or assigned to another agent.');
  }
  task.report(fields);
}

function file(path: string, data: Buffer): File {
  return { path, data, sha256: sha256(data) };
}

async function finish(record: Ticket, snapshot: Awaited<ReturnType<typeof exportSnapshot>>) {
  try {
    const files = [file('project.json', snapshot.data)];
    let allowance = packLimit;
    const metadata = [];
    for (const [index, repository] of snapshot.repositories.entries()) {
      const suffix = `git/${index + 1}.pack`;
      const { observation, data } = await collect(repository, allowance);
      allowance -= data.length;
      files.push(file(suffix, data));
      metadata.push({ ...repository, ...observation, path: suffix });
    }
    const midpoint = await exportSnapshot(record.project);
    if (midpoint.stamp !== snapshot.stamp) throw new ProjectError(409, 'Project data changed during export. Retry once it is idle.');
    for (const [index, repository] of snapshot.repositories.entries()) {
      const { observation } = await collect(repository, 0, true);
      const { format, head, refs, worktrees, witness } = metadata[index];
      if (JSON.stringify(observation) !== JSON.stringify({ format, head, refs, worktrees, witness })) {
        throw new ProjectError(409, 'Git branches, tags or candidate files changed during export. Retry once they are stable.');
      }
    }
    if ((await exportSnapshot(record.project)).stamp !== snapshot.stamp) {
      throw new ProjectError(409, 'Project data changed during export. Retry once it is idle.');
    }
    files.push(file('git.json', Buffer.from(JSON.stringify(metadata))));
    record.files = files;
    record.source = { project_id: record.project, schema: snapshot.version, instance_name: snapshot.instance };
    record.detail = 'Project export verified and ready to download.';
    record.state = 'ready';
  } catch (error) {
    record.detail = error instanceof ProjectError ? error.message : 'Project export failed. No package is available.';
    record.state = 'failed';
  } finally {
    record.expires = Date.now() + retention;
    const cleanup = setTimeout(() => { if (ticket === record) ticket = undefined; }, retention);
    cleanup.unref();
  }
}

export async function beginProjectExport(project: string, session: string, input: unknown) {
  validateId(project, 'project');
  if (!z.strictObject({ acknowledge_sensitive_content: z.literal(true) }).safeParse(input).success) {
    throw new ProjectError(400, 'Confirm that Git history and job text can contain sensitive data.');
  }
  if (ticket?.state === 'collecting') throw new ProjectError(409, 'A project export is already in progress.');
  const record: Ticket = { id: randomUUID(), project: project.toLowerCase(), session, state: 'collecting',
    detail: 'Collecting project data and checking the assigned Git repositories.', expires: Infinity };
  ticket = record;
  try {
    const snapshot = await exportSnapshot(record.project);
    void finish(record, snapshot);
  } catch (error) {
    ticket = undefined;
    throw error;
  }
  return { id: record.id, state: record.state, detail: record.detail };
}

function exportTicket(project: string, id: string, session: string) {
  const record = ticket;
  if (!record || record.id !== id || record.project !== project.toLowerCase() || record.session !== session || record.expires < Date.now()) {
    throw new ProjectError(404, 'Project export not found or expired.');
  }
  return record;
}

export function projectExportStatus(project: string, id: string, session: string) {
  const { state, detail } = exportTicket(project, id, session);
  return { id, state, detail };
}

export function getProjectExport(project: string, id: string, session: string, response: ServerResponse, download: boolean) {
  if (!download) return projectExportStatus(project, id, session);
  const record = exportTicket(project, id, session);
  if (!record.files) throw new ProjectError(409, record.detail);
  const files = record.files;
  const manifest = {
    format: 'roadmapper-project-export', version: 1,
    source: record.source,
    export_id: id, exported_at: new Date(record.expires - retention).toISOString(),
    files: files.map(({ path, data, sha256 }) => ({ path, bytes: data.length, sha256 })),
  };
  response.writeHead(200, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'Content-Disposition': `attachment; filename="roadmapper-project-${record.project}.json"`,
  });
  function* stream() {
    yield '{"manifest":' + JSON.stringify(manifest) + ',"files":{';
    for (const [index, item] of files.entries()) {
      yield (index ? ',' : '') + JSON.stringify(item.path) + ':"';
      // Split at a multiple of three so base64 padding occurs only on the last block.
      for (let offset = 0; offset < item.data.length; offset += 192 * 1024) {
        yield item.data.subarray(offset, offset + 192 * 1024).toString('base64');
      }
      yield '"';
    }
    yield '}}';
  }
  const body = Readable.from(stream());
  response.on('close', () => body.destroy());
  body.pipe(response);
}
