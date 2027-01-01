import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { activeSession } from './auth.js';
import { json, readFields } from './project-api.js';
import { ProjectError } from './projects.js';
import { activateImport, authorizePublication, checkMappings, clearUnpublishedReservation, inspectImport, readImportOrigin, requirements, reserveImport,
  type Target } from './project-import-data.js';
import { parseProjectPackage, type ImportAcceptanceTargets, type Package } from './project-import-contract.js';

const chunkSize = 256 * 1024;
type Phase = 'stage'|'publish'|'verify'|'cleanup';
type Order = {
  id: string; receipt: string; directory: string; phase: Phase; sha256?: string; bytes: number;
  repository?: Package['repositories'][number];
  acceptance_targets?: ImportAcceptanceTargets;
};
const pending = new Map<string, {
  agent: string; order: Order; data?: Buffer; verifier?: Buffer;
  report: (fields: Record<string, unknown>) => void;
}>();

function transfer(pkg: Package, target: Target, phase: Phase) {
  const repository = pkg.repositories.find(repo => repo.path === target.key);
  const data = repository && phase === 'stage' ? pkg.decoded.get(repository.path)! : undefined;
  const order: Order = { id: randomUUID(), receipt: target.task, directory: target.directory,
    phase, bytes: data?.length ?? 0, sha256: data && pkg.manifest.files.find(file => file.path === target.key)?.sha256, repository,
    acceptance_targets: pkg.acceptanceTargets.get(target.key) };
  if (Buffer.byteLength(JSON.stringify(order)) > 224*1024) throw new ProjectError(400,'Git inventory exceeds the target agent order limit.');
  return new Promise<void>((resolve,reject) => {
    const finish = (error?: ProjectError) => {
      clearTimeout(timer);
      clearTimeout(wait);
      pending.delete(order.id);
      if (error) reject(error);
      else resolve();
    };
    const wait = setTimeout(() => {
      if (!pending.get(order.id)?.verifier) finish(new ProjectError(409,'The target agent did not accept the import assignment.'));
    },15_000);
    const timer = setTimeout(() => finish(new ProjectError(409,'The target agent did not finish. Retry with the same package and assignments.')),150_000);
    pending.set(order.id,{ agent:target.agent_id,order,data,report(fields) {
      if (fields.status === 'ready') finish();
      else finish(new ProjectError(409,typeof fields.detail === 'string'
        ? fields.detail.slice(0,320) : 'The target agent could not prepare the workspace.'));
    } });
  });
}

export function nextProjectImport(agent: string, verifier: Buffer) {
  for (const task of pending.values()) {
    if (task.agent !== agent || task.verifier) continue;
    task.verifier = verifier;
    return task.order;
  }
}

export function receiveProjectImport(agent: string, verifier: Buffer, fields: Record<string, unknown>) {
  const task = typeof fields.import_id === 'string' ? pending.get(fields.import_id) : undefined;
  if (!task || task.agent !== agent || !task.verifier?.equals(verifier)) throw new ProjectError(409, 'Import assignment is stale or belongs to another agent.');
  if (fields.event === 'project_import_chunk') {
    const offset = fields.offset;
    if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || offset % chunkSize !== 0 ||
        !task.data || offset >= task.data.length) throw new ProjectError(400,'Invalid import pack range.');
    return { data:task.data.subarray(offset,offset+chunkSize).toString('base64') };
  }
  task.report(fields);
}

type Ticket = {
  id: string; session: string; pkg: Package; expires: number; state: 'preview'|'working'|'imported'|'failed'; detail: string;
};
let ticket: Ticket | undefined;
let uploading = false;
function expire(record: Ticket) {
  record.expires = Date.now()+300_000;
  const timer = setTimeout(() => {
    if (ticket === record && record.expires <= Date.now()) ticket = undefined;
  },300_000);
  timer.unref();
}
function display(record: Ticket) {
  return { id:record.id,state:record.state,detail:record.detail,project_id:record.pkg.manifest.source.project_id };
}

async function finish(record: Ticket, targets: Target[], publicationStarted: boolean) {
  const attempted: Target[] = [];
  try {
    for (const target of targets) {
      attempted.push(target);
      await transfer(record.pkg,target,'stage');
    }
    await authorizePublication(record.pkg,targets,record.session);
    for (const target of targets) await transfer(record.pkg,target,'publish');
    for (const target of targets) await transfer(record.pkg,target,'verify');
    await activateImport(record.pkg,targets,record.session);
    record.detail = 'Project imported. Auto-Workflow is off.';
    record.state = 'imported';
  } catch (error) {
    // A disconnected database client can lose the COMMIT reply after the commit.
    const outcome = await inspectImport(record.pkg).catch(() => undefined);
    if (outcome?.receipt?.imported_at && outcome.receipt.fingerprint === record.pkg.fingerprint) {
      record.state = 'imported';
      record.detail = 'Project imported. Auto-Workflow is off.';
    } else {
      let cleared = false;
      if (!publicationStarted && outcome?.receipt && !outcome.receipt.activation_started) {
        try {
          for (const target of attempted) await transfer(record.pkg,target,'cleanup');
          await clearUnpublishedReservation(record.pkg);
          cleared = true;
        } catch { /* Leave the reservation available for explicit recovery. */ }
      }
      record.detail = (error instanceof ProjectError ? error.message : 'Project activation failed.') +
        (cleared ? ' Private staging was cleared.' : ' Retry the same package and target assignments to check or continue the import.');
      record.state = 'failed';
    }
  } finally { expire(record); }
}

export const importConfirmation = z.strictObject({ confirm:z.literal(true), targets:z.array(z.strictObject({
  key:z.string().max(80),agent_id:z.uuid(),directory:z.string().max(1024),
})).max(128) });

function importTicket(id: string, session: string) {
  const record = ticket;
  if (!record || record.id !== id || record.session !== session || record.expires < Date.now())
    throw new ProjectError(404,'Import preview has expired. Select the package again.');
  return record;
}

export function projectImportStatus(id: string, session: string) {
  return display(importTicket(id, session));
}

export async function confirmProjectImport(id: string, session: string, input: unknown) {
  const record = importTicket(id, session);
  if (record.state === 'imported' || record.state === 'working') return display(record);
  const parsed = importConfirmation.safeParse(input);
  if (!parsed.success) throw new ProjectError(400,'Confirm the import and choose target agents and directories.');
  const targets = checkMappings(record.pkg,parsed.data.targets);
  record.state = 'working';
  record.expires = Infinity;
  try {
    const reservation = await reserveImport(record.pkg,targets,session);
    if (reservation.imported_at) {
      record.state = 'imported';
      record.detail = 'This project package has already been imported.';
      expire(record);
    } else {
      record.detail = 'Verifying Git objects and preparing target workspaces.';
      void finish(record,reservation.targets,reservation.activation_started);
    }
  } catch (error) {
    record.state = 'failed';
    expire(record);
    throw error;
  }
  return display(record);
}

// Body reading is bounded before parsing. Only the authenticated operator route can stage a package.
export async function handleNativeImport(request: IncomingMessage,response: ServerResponse,session: string): Promise<boolean> {
  const path = request.url ?? '';
  const origin = /^\/api\/projects\/([0-9a-f-]{36})\/import-origin$/.exec(path);
  if (origin && request.method === 'GET') {
    if (!z.uuid().safeParse(origin[1]).success) throw new ProjectError(400,'Invalid project ID.');
    json(response,200,await readImportOrigin(origin[1]));
    return true;
  }
  const route = /^\/api\/projects\/import(?:\/([0-9a-f-]{36}))?$/.exec(path);
  if (!route) return false;
  const [, id] = route;
  if (!id && request.method === 'POST') {
    if (uploading || ticket?.state === 'working') throw new ProjectError(409, 'A project import is already in progress.');
    uploading = true;
    try {
      const body = await readFields(request,response,'Native project package');
      if (!body) return true;
      if (!await activeSession(session)) throw new ProjectError(401,'Operator session is no longer active.');
      const pkg = parseProjectPackage(body.fields);
      const { receipt, conflict } = await inspectImport(pkg);
      const record: Ticket = { id:randomUUID(), session, pkg, expires:Date.now()+300_000,
        state:receipt?.imported_at && !conflict ? 'imported' : 'preview',detail:'' };
      ticket = record;
      expire(record);
      json(response,200,{ ...display(record), manifest:pkg.manifest, name:pkg.rows.projects[0].name,
        requirements:requirements(pkg), previous_targets:receipt?.targets ?? [], conflict });
    } finally { uploading = false; }
    return true;
  }
  const record = importTicket(id, session);
  if (request.method === 'GET') {
    json(response,200,display(record));
    return true;
  }
  if (request.method === 'POST') {
    if (record.state === 'imported' || record.state === 'working') {
      json(response,200,display(record));
      return true;
    }
    const body = await readFields(request,response,'Project import targets');
    if (!body) return true;
    if (ticket !== record) throw new ProjectError(409,'The import preview changed.');
    if (record.state !== 'preview' && record.state !== 'failed') throw new ProjectError(409,'Import is already running.');
    json(response,202,await confirmProjectImport(id, session, body.fields));
    return true;
  }
  return false;
}
