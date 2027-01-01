import { stream } from './event-stream.js';
import type { ServerResponse } from 'node:http';
import { getJobs, type JobTarget } from './jobs.js';

export async function jobEvents(
  response: ServerResponse, project: string, target: JobTarget, job: string | undefined, authorized: () => Promise<boolean>,
): Promise<void> {
  return stream(response, authorized, () => getJobs(project, target, job, true), !!job);
}
