import type { readDashboard, DashboardTarget } from './dashboard.js';
import { jobDuration, jobStatusLabel, paintJobStatus, visualJobStatus } from './job-grid.mjs';

type Dashboard = Awaited<ReturnType<typeof readDashboard>>;

export function mountDashboard(open: (id: string, signal: AbortSignal, target?: DashboardTarget) => Promise<void>) {
  const panel = document.querySelector<HTMLElement>('#dashboard')!;
  const projects = panel.querySelector<HTMLElement>('#dashboard-projects')!;
  const archive = panel.querySelector<HTMLUListElement>('#dashboard-archive ul')!;
  const message = panel.querySelector<HTMLElement>('#dashboard-message')!;
  let controller: AbortController | undefined;
  let timer: number | undefined;
  let previous = '';

  function link(text: string, project: string, target?: DashboardTarget) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = text;
    button.dataset.destination = target?.job ?? target?.revision_id ?? project;
    button.onclick = () => {
      const signal = controller?.signal;
      if (signal && !signal.aborted) void open(project, signal, target).catch(error => {
        if (!signal.aborted) message.textContent = error.message;
      });
    };
    return button;
  }

  function render(data: Dashboard) {
    const focused = document.activeElement instanceof HTMLElement ? document.activeElement.dataset.destination : '';
    const table = document.createElement('table');
    const header = table.createTHead().insertRow();
    for (const title of ['Project', 'Accepted checkpoints', 'In progress', 'Agent health', 'Active jobs and latest 5 finished']) {
      const th = document.createElement('th');
      th.scope = 'col';
      th.textContent = title;
      header.append(th);
    }
    const body = table.createTBody();
    for (const card of data.projects) {
      const row = body.insertRow();
      const name = row.insertCell();
      name.append(link(card.name, card.id));
      if (card.readonly) name.append(' · Read-only');
      row.insertCell().textContent = card.total ? card.accepted + ' / ' + card.total : 'No checkpoints';
      const active = row.insertCell();
      for (const cp of card.active) {
        const line = document.createElement('div');
        line.append(link(cp.label, card.id, cp));
        if (cp.ready && !card.readonly) line.append(' · Awaiting personal acceptance');
        active.append(line);
      }
      if (!active.childElementCount) active.textContent = '—';
      row.insertCell().textContent = card.health;
      const jobs = row.insertCell();
      for (const job of card.jobs) {
        const line = document.createElement('div');
        const status = document.createElement('strong');
        if (job.job_type === 'REVIEW') {
          const review = visualJobStatus(job);
          const icon = document.createElement('span');
          paintJobStatus(icon, review.status, false);
          icon.setAttribute('aria-hidden', 'true');
          status.title = review.title;
          status.append(icon, ' ' + review.title);
        } else status.textContent = jobStatusLabel(job);
        line.append(status, ' · ', link(job.title || job.job_type, card.id, { ...job, job: job.id }),
          ' · ' + job.job_type + ' · ' + job.agent);
        if (job.started_at) {
          const time = document.createElement('span');
          time.textContent = jobDuration(job);
          if (job.status === 'running') time.dataset.start = job.started_at;
          line.append(' · ', time);
        }
        jobs.append(line);
      }
      if (!jobs.childElementCount) jobs.textContent = 'No jobs';
    }
    projects.replaceChildren(data.projects.length ? table : 'No active projects.');
    archive.replaceChildren(...data.archived.map(project => {
      const item = document.createElement('li');
      item.append(link(project.name, project.id));
      return item;
    }));
    if (!data.archived.length) {
      const empty = document.createElement('li');
      empty.textContent = 'No archived projects.';
      archive.append(empty);
    }
    if (focused) panel.querySelector<HTMLButtonElement>('[data-destination="' + CSS.escape(focused) + '"]')?.focus({ preventScroll: true });
  }

  async function poll(signal: AbortSignal) {
    try {
      const response = await fetch('/api/dashboard', { signal: AbortSignal.any([signal, AbortSignal.timeout(4500)]) });
      if (!response.ok) throw new Error(response.status === 401 ? 'Session expired. Reload to sign in.' : 'Dashboard unavailable.');
      const data: Dashboard = await response.json();
      if (signal.aborted) return;
      const snapshot = JSON.stringify(data);
      if (snapshot !== previous) render(data);
      previous = snapshot;
      for (const time of projects.querySelectorAll<HTMLElement>('[data-start]')) {
        time.textContent = jobDuration({ status: 'running', started_at: time.dataset.start!, finished_at: null });
      }
      message.textContent = '';
    } catch (error) {
      if (signal.aborted) return;
      previous = '';
      projects.replaceChildren();
      archive.replaceChildren();
      message.textContent = error instanceof Error ? error.message : 'Dashboard unavailable.';
    }
    if (!signal.aborted) timer = window.setTimeout(() => void poll(signal), 5000);
  }

  return (visible: boolean) => {
    controller?.abort();
    window.clearTimeout(timer);
    panel.hidden = !visible;
    if (visible) {
      if (!previous) message.textContent = 'Loading dashboard…';
      controller = new AbortController();
      void poll(controller.signal);
    }
  };
}
