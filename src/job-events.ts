import { once } from 'node:events';
import type { ServerResponse } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { getJobs } from './jobs.js';

type Detail = { stdout: string | null; stderr: string | null };

export async function jobEvents(
  response: ServerResponse, project: string, revision: string, job: string | undefined, authorized: () => Promise<boolean>,
): Promise<void> {
  const stop = new AbortController();
  const close = () => stop.abort();
  response.once('close', close);
  try {
    let current = await getJobs(project, revision, job, true);
    if (!await authorized() || stop.signal.aborted) {
      response.writeHead(401).end();
      return;
    }
    response.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'X-Accel-Buffering': 'no',
    });
    response.write('retry: 1000\n\n');
    let previousJson = '';
    let previousOutput: Detail | undefined;
    let lastWrite = performance.now();
    while (!stop.signal.aborted) {
      const currentJson = JSON.stringify(current);
      if (currentJson !== previousJson) {
        let data = currentJson;
        if (job) {
          const { stdout, stderr, ...metadata } = current as Detail;
          const changed = (next: string | null, old: string | null | undefined) => {
            if (next === old) return undefined;
            if (old && next?.startsWith(old)) return { append: next.slice(old.length) };
            return { text: next ?? '' };
          };
          data = JSON.stringify({
            ...metadata, stdout: changed(stdout, previousOutput?.stdout), stderr: changed(stderr, previousOutput?.stderr),
          });
          previousOutput = { stdout, stderr };
        }
        if (!response.write(`data: ${data}\n\n`)) {
          await once(response, 'drain', { signal: AbortSignal.any([stop.signal, AbortSignal.timeout(5000)]) });
        }
        previousJson = currentJson;
        lastWrite = performance.now();
      } else if (performance.now() - lastWrite >= 12000) {
        if (!response.write(': heartbeat\n\n')) break;
        lastWrite = performance.now();
      }
      await delay(job ? 350 : 650, undefined, { signal: stop.signal });
      current = await getJobs(project, revision, job, true);
      if (!await authorized()) break;
    }
  } catch (error) {
    if (!response.headersSent && !stop.signal.aborted) throw error;
  } finally {
    response.off('close', close);
    if (response.headersSent && !response.destroyed) response.end();
  }
}
