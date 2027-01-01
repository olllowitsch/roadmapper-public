import type { QuotaSource } from './quota.js';
import { readPreference, writePreference } from './ui-storage.mjs';

export function mountQuota() {
  const selector = document.querySelector<HTMLSelectElement>('#quota-source')!;
  const label = document.querySelector<HTMLElement>('#quota-value')!;
  let selected = readPreference('quota-source');
  let draft: string | undefined;
  let sources: QuotaSource[] = [];
  let unavailable = false;
  let serverClockOffset = 0;
  const percent = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
  const date = (milliseconds: number) => new Date(milliseconds).toLocaleString();

  function render() {
    const source = sources.find(s => s.id === (selected ?? (sources.length === 1 ? sources[0].id : '')));
    const checked = source?.queried_at ? Date.parse(source.queried_at) : null;
    const week = source?.windows.filter(w => w.minutes === 10080) ?? [];
    const reset = week.length === 1 && week[0].resets_at ? week[0].resets_at * 1000 : null;
    const now = Date.now() + serverClockOffset;
    const details = source ? [source.name + ' · ' + source.hostname, 'Bucket codex'] : [];
    if (checked !== null) details.push('Queried ' + date(checked));
    let value = 'unknown';
    if (unavailable || source?.status === 'error') value = 'unknown (query failed)';
    else if ((checked !== null && now - checked >= 10 * 60_000) || (reset !== null && reset <= now)) value = 'stale';
    else if (source?.status === 'ok' && week.length === 1 && reset !== null) {
      value = percent.format(100 - week[0].used_percent) + '% left · resets ' + date(reset);
    }
    label.textContent = 'Codex week: ' + value;
    details.push(value.includes('% left') ? 'Current · ' + label.textContent : label.textContent);
    for (const w of source?.windows ?? []) {
      details.push(`Observed ${w.slot}: ${w.minutes} min, ${percent.format(w.used_percent)}% used, reset ` +
        (w.resets_at === null ? 'unknown' : date(w.resets_at * 1000)));
    }
    label.title = details.join('\n');
  }

  selector.addEventListener('change', () => {
    draft = selector.value;
  });
  async function refresh() {
    try {
      const response = await fetch('/api/codex-quota', { signal: AbortSignal.timeout(8000) });
      if (!response.ok) throw new Error();
      const next: QuotaSource[] = await response.json();
      if (next.length !== sources.length || next.some((s, i) =>
        s.id !== sources[i].id || s.name !== sources[i].name || s.hostname !== sources[i].hostname)) {
        selector.replaceChildren(new Option('Select quota source', ''),
          ...next.map(s => new Option(s.name + ' · ' + s.hostname, s.id)));
      }
      const serverTime = Date.parse(response.headers.get('Date') ?? '');
      serverClockOffset = Number.isFinite(serverTime) ? serverTime - Date.now() : 0;
      sources = next;
      selector.value = draft ?? selected ?? (sources.length === 1 ? sources[0].id : '');
      unavailable = false;
    } catch { unavailable = true; }
    render();
    window.setTimeout(refresh, 15_000);
  }
  void refresh();
  return {
    dirty: () => draft !== undefined,
    save() {
      if (draft !== undefined) writePreference('quota-source', selected = draft);
      draft = undefined;
      render();
    },
    cancel() {
      draft = undefined;
      selector.value = selected ?? (sources.length === 1 ? sources[0].id : '');
      render();
    },
  };
}
