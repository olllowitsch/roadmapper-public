import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { ProjectError } from './projects.js';

type Paths = { working_directory: string; repository_path: string | null };
type Check = Paths & { check_id: string; operation: 'create' | 'update' };
type Pending = {
  order: Check;
  agent: string;
  verifier: Buffer;
  deadline: number;
  delivered: boolean;
  finish: (error?: ProjectError) => void;
};

const pending = new Map<string, Pending>();
const timeout = 15_000;
const failures = new Map<string, string>([
  ['working_directory_outside_root', 'Working directory must be below the assigned agent’s workspace root.'],
  ['working_directory_not_canonical', 'Working directory must be canonical and must not traverse symlinks.'],
  ['working_directory_unavailable', 'Working directory is missing or inaccessible on the assigned agent.'],
  ['repository_path_not_canonical', 'Repository path must be canonical and must not traverse symlinks.'],
  ['repository_path_unavailable', 'Repository path is missing or inaccessible on the assigned agent.'],
  ['repository_path_not_git', 'Repository path must point to a supported standalone local Git checkout on the assigned agent.'],
  ['check_failed', 'The assigned agent could not complete the workspace path check.'],
]);

export function canonicalWorkspacePath(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.isWellFormed() || /[\x00-\x1f\x7f]/.test(value) ||
      Buffer.byteLength(value) > 1024) throw new ProjectError(400, `Invalid ${label}.`);
  if (!posix.isAbsolute(value)) throw new ProjectError(400, `Use an absolute path for ${label}.`);
  if (value === '/') throw new ProjectError(400, `The filesystem root cannot be used for ${label}.`);
  if (posix.resolve(value) !== value) {
    throw new ProjectError(400, `Use a canonical path for ${label} without dot segments or extra slashes.`);
  }
  return value;
}

export function waitForWorkspacePathCheck(
  paths: Paths, operation: Check['operation'], agent: string, verifier: Buffer, signal?: AbortSignal,
): Promise<number> {
  if (signal?.aborted) throw new ProjectError(409, 'Workspace save was cancelled.');
  if (pending.size >= 128) throw new ProjectError(503, 'Workspace path checks are busy. Try again.');
  const order: Check = { ...paths, check_id: randomUUID(), operation };
  const deadline = performance.now() + timeout;
  return new Promise((resolve, reject) => {
    const finish = (error?: ProjectError) => {
      pending.delete(order.check_id);
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolve(deadline);
    };
    const abort = () => finish(new ProjectError(409, 'Workspace save was cancelled.'));
    const timer = setTimeout(() => finish(new ProjectError(503, check.delivered
      ? 'No workspace path check result arrived from the assigned agent in time. Try again.'
      : 'The assigned agent did not take the workspace path check. Verify that it is online and supports path checks.')), timeout);
    const check = { order, agent, verifier, deadline, delivered: false, finish };
    pending.set(order.check_id, check);
    signal?.addEventListener('abort', abort, { once: true });
  });
}

export function nextWorkspacePathCheck(agent: string, verifier: Buffer): Check | undefined {
  for (const [id, check] of pending) {
    if (check.agent !== agent || !check.verifier.equals(verifier) || performance.now() >= check.deadline) continue;
    check.delivered = true;
    // Let other pending saves proceed if a delivery or its report is lost.
    pending.delete(id);
    pending.set(id, check);
    return check.order;
  }
}

export function reportWorkspacePathCheck(agent: string, verifier: Buffer, fields: Record<string, unknown>): void {
  if (typeof fields.check_id !== 'string') throw new ProjectError(400, 'Invalid workspace path check ID.');
  const check = pending.get(fields.check_id);
  if (!check?.delivered || check.agent !== agent || !check.verifier.equals(verifier) || performance.now() >= check.deadline) {
    throw new ProjectError(409, 'Workspace path check is stale or does not belong to this agent.');
  }
  const order = check.order;
  const status = typeof fields.status === 'string' ? fields.status : '';
  const failure = failures.get(status);
  if (Object.keys(fields).some(key => !['agent_id', 'event', 'check_id', 'operation', 'working_directory', 'repository_path', 'status'].includes(key)) ||
      order.operation !== fields.operation || order.working_directory !== fields.working_directory ||
      order.repository_path !== fields.repository_path || (status !== 'ok' && !failure)) {
    check.finish(new ProjectError(503, 'The assigned agent returned an invalid workspace path check result. Try again.'));
    throw new ProjectError(400, 'Invalid workspace path check result.');
  }
  check.finish(failure ? new ProjectError(status === 'check_failed' ? 503 : 400, failure) : undefined);
}
