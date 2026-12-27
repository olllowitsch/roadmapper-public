import type { Checkpoint } from './roadmap.js';
import { durationMs, formatDuration, jobDuration, jobStatusLabel, modelDisplay, paintJobStatus, visualJobStatus, type Job } from './job-grid.mjs';
import { formatRatio } from './grid-aggregates.mjs';

const number = new Intl.NumberFormat();
const share = (cached: bigint, input: bigint) => formatRatio({ numerator: 100n * cached, denominator: input }, undefined, 1n, 1) + '%';

function usage(jobs: readonly Job[], now: number) {
  let total = 0n, duration = 0n, input = 0n, cached = 0n;
  let measured = 0, incomplete = 0, timed = 0, cacheSamples = 0, codex = 0;
  let running = false;
  for (const job of jobs) {
    const ms = durationMs(job.started_at, job.finished_at, job.status === 'running', now);
    if (ms !== null) {
      timed++;
      duration += BigInt(ms);
      running ||= job.status === 'running';
    }
    if (job.executor === 'shell') continue;
    codex++;
    const tokens = job.tokens;
    if (tokens?.total != null) {
      total += BigInt(tokens.total);
      measured++;
    }
    if (tokens?.total == null || !tokens.complete || tokens.sessionOnly) incomplete++;
    if (tokens?.input !== undefined && tokens.cached !== undefined && tokens.cached <= tokens.input) {
      input += BigInt(tokens.input);
      cached += BigInt(tokens.cached);
      cacheSamples++;
    }
  }
  return [
    (timed ? formatDuration(duration) : 'Unknown') + ' summed runtime' + (running ? ' (running included)' : ''),
    (measured ? number.format(total) : 'Unknown') + ' reported tokens' + (incomplete ? ' · ' + incomplete + ' incomplete or missing' : ''),
    cacheSamples && input ? number.format(cached) + ' cached (' + share(cached, input) +
      (cacheSamples < codex ? ', measured inputs only)' : ')') :
      cacheSamples ? '0 cached · no measured input' : 'Cache share unknown',
  ].join(' · ');
}

function label(node: HTMLElement, value: string) {
  if (node.textContent !== value) node.textContent = value;
}

function element<K extends keyof HTMLElementTagNameMap>(parent: HTMLElement, tag: K, value = '') {
  const node = document.createElement(tag);
  node.textContent = value;
  parent.append(node);
  return node;
}

function paintEvidence(container: HTMLElement, job: Job) {
  const receipt = job.package_evidence;
  if (!receipt) return;
  const heading = job.package_state === 'stale' || job.imported_history ? 'Historical CODE evidence' : 'CODE evidence';
  element(container, 'p', heading + ' · ' + (receipt.verified ? 'Verified' : 'Unverified') +
    (receipt.detail ? ' · ' + receipt.detail : ''));
  if (receipt.output_candidate) element(container, 'div', 'Candidate · ' + receipt.output_candidate).className = 'review-text';
  for (const test of receipt.report?.cases ?? []) {
    const original = job.package_execution?.core_test_ids.includes(test.id);
    element(container, 'div', (original ? 'Core test' : 'Regression test') + ' · ' + test.id +
      ' · ' + test.status.toUpperCase() + ' · ' + [test.evidence, ...test.limitations].join(' · ')).className = 'review-text';
  }
  for (const limitation of receipt.report?.limitations ?? []) element(container, 'div', limitation).className = 'review-text';
}

function group(parent: HTMLElement, title: string, dependency: string, openJob: (id: string) => void) {
  const section = element(parent, 'details');
  const summary = element(section, 'summary', title);
  if (dependency) element(section, 'p', dependency);
  const totals = element(section, 'p');
  const attempts = new Map<string, { row: HTMLElement; state: HTMLElement; icon: HTMLElement; statusText: HTMLElement; evidence: HTMLElement; evidenceKey?: string }>();
  return {
    render(jobs: readonly Job[], status: string, now: number) {
      label(summary, status ? title + ' · ' + status : title);
      label(totals, jobs.length ? usage(jobs, now) : 'No jobs yet.');
      const current = new Set(jobs.map(job => job.id));
      for (const [id, attempt] of attempts) if (!current.has(id)) {
        attempt.row.remove();
        attempts.delete(id);
      }
      for (const job of jobs) {
        let attempt = attempts.get(job.id);
        if (!attempt) {
          const row = element(section, 'div');
          row.dataset.planJob = job.id;
          const link = element(row, 'button', job.job_type + ' · ' + job.title);
          link.type = 'button';
          link.addEventListener('click', () => openJob(job.id));
          const state = element(row, 'small');
          const icon = element(state, 'span');
          icon.setAttribute('aria-hidden', 'true');
          const statusText = element(state, 'span');
          const evidence = element(row, 'div');
          attempts.set(job.id, attempt = { row, state, icon, statusText, evidence });
        }
        const identity = modelDisplay(job);
        const binding = job.package_execution;
        const correction = binding?.correction?.request.source_job;
        const history = correction ? 'Correction of ' + correction :
          binding?.recheck_job ? 'Recheck of ' + binding.recheck_job : '';
        const token = job.tokens?.total;
        const review = job.job_type === 'REVIEW' ? visualJobStatus(job) : undefined;
        attempt.icon.hidden = !review;
        if (review) paintJobStatus(attempt.icon, review.status, false);
        label(attempt.statusText, [review?.title ?? jobStatusLabel(job), job.package_state, history, job.executor, job.resolved_provider ?? job.provider, job.codex_profile, identity.text,
          jobDuration(job), job.executor === 'shell' ? '' : token == null ? 'Tokens unknown' :
            number.format(BigInt(token)) + ' tokens' + (job.tokens?.complete && !job.tokens.sessionOnly ? '' : ' (partial)'),
          job.tokens?.cached === undefined ? '' : number.format(job.tokens.cached) + ' cached' +
            (job.tokens.input && job.tokens.cached <= job.tokens.input ?
              ' (' + share(BigInt(job.tokens.cached), BigInt(job.tokens.input)) + ')' : ''),
          job.imported_history ? 'Imported history' : ''].filter(Boolean).join(' · '));
        attempt.state.title = review?.title ?? identity.title;
        const key = JSON.stringify([job.package_evidence, job.package_state, job.imported_history]);
        if (key !== attempt.evidenceKey) {
          attempt.evidenceKey = key;
          attempt.evidence.replaceChildren();
          paintEvidence(attempt.evidence, job);
        }
      }
    },
  };
}

export function checkpointProgress(panel: HTMLElement, openJob: (id: string) => void, openReview: () => void) {
  const view = panel.querySelector<HTMLElement>('#checkpoint-plan-progress')!;
  let key = '';
  let revision: string | undefined;
  let rows: readonly Job[] = [];
  let packages = new Map<string, ReturnType<typeof group>>();
  let other: ReturnType<typeof group> | undefined;
  let headline: HTMLElement;
  let reviewButton: HTMLButtonElement;
  let visible = false;

  function paint() {
    if (!visible || !other) return;
    const now = Date.now();
    const byPackage = new Map([...packages.keys()].map(id => [id, [] as Job[]]));
    const shared: Job[] = [];
    let review = false;
    for (const job of rows) {
      (byPackage.get(job.package_execution?.id ?? '') ?? shared).push(job);
      review ||= job.job_type === 'REVIEW';
    }
    let verified = 0;
    for (const [id, section] of packages) {
      const jobs = byPackage.get(id)!;
      const tip = jobs.findLast(job => job.package_state !== 'stale');
      const checked = tip?.package_evidence?.verified === true && !tip.imported_history;
      if (checked) verified++;
      section.render(jobs, !tip ? jobs.length ? 'Awaiting recheck' : 'Pending' :
        (checked ? 'Verified · ' : '') + (tip.package_state && tip.package_state !== 'armed' ? tip.package_state : jobStatusLabel(tip)), now);
    }
    const progress = packages.size ? verified + '/' + packages.size + ' packages verified · ' : '';
    label(headline, progress + (rows.length ? rows.length + (rows.length === 1 ? ' job · ' : ' jobs · ') + usage(rows, now) : 'No jobs yet.'));
    other.render(shared, String(shared.length), now);
    reviewButton.hidden = !review;
  }

  window.setInterval(() => {
    if (rows.some(job => job.status === 'running') && view.getClientRects().length) paint();
  }, 1000);

  return {
    select(checkpoint: Checkpoint | undefined) {
      const planning = checkpoint?.planning;
      visible = Boolean(planning?.proposal || planning?.plan && planning.release);
      const next = [checkpoint?.revision_id, planning?.release?.plan_hash, visible].join(':');
      view.hidden = !visible;
      if (key === next) return;
      key = next;
      if (revision !== checkpoint?.revision_id) rows = [];
      revision = checkpoint?.revision_id;
      view.replaceChildren();
      packages = new Map();
      other = undefined;
      if (!visible) return;
      element(view, 'h3', 'Checkpoint progress');
      headline = element(view, 'p');
      reviewButton = element(view, 'button', 'Review test evidence');
      reviewButton.type = 'button';
      reviewButton.addEventListener('click', openReview);
      const plan = planning?.release?.package_execution === 1 ? planning.plan?.work_packages ?? [] : [];
      for (const [index, item] of plan.entries()) {
        const dependency = index ? 'Depends on ' + plan[index - 1].id + ' · ' + plan[index - 1].title :
          'Starts from the released base.';
        packages.set(item.id, group(view, item.id + ' · ' + item.title, dependency, openJob));
      }
      other = group(view, 'Checkpoint jobs', '', openJob);
      paint();
    },
    update(jobs: readonly Job[] = []) {
      rows = [...new Map(jobs.map(job => [job.id, job])).values()];
      paint();
    },
  };
}
