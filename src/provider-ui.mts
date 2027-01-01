import type { Approval, Routing, Selection } from './provider-policy.js';
type Preferences = Awaited<ReturnType<typeof import('./ai-profiles.js').getPreferences>>;
type Policy = Approval['policy'];
type Profile = Policy['CODE']['profiles'][number];
const name = (p: Pick<Profile, 'executor' | 'provider' | 'model'>) =>
  [p.executor, p.provider ?? 'CLI default', p.model ?? 'default model'].join(' / ');

export function routingText(r: Routing) {
  return [r.switched ? 'Approved provider switch · fresh session' : 'Provider policy', ...r.attempts.map(a =>
    [name(a), a.reason ?? 'selected', a.measurement.source, 'quota ' + a.measurement.status,
      a.measurement.status === 'unknown' && 'unknown policy ' + a.unknown,
      a.measurement.queried_at && new Date(a.measurement.queried_at).toLocaleString(),
      a.api_microusd > 0 && 'API ceiling ' + a.api_microusd + ' of ' + a.max_api_microusd + ' µUSD',
    ].filter(Boolean).join(' · ')),
    r.billing + ' · API reservation ' + r.api_microusd + ' µUSD · approval ' + r.approval].join(' → ');
}

export function editProviders(panel: HTMLElement, data: Preferences, selected: (role: 'CODE' | 'REVIEW') => Selection, save: (policy: Policy | null) => void, changed: () => void) {
  panel.replaceChildren();
  panel.oninput = changed;
  panel.hidden = !data.providers;
  if (!data.providers) return;
  const { approval, sources, used } = data.providers;
  const empty = () => ({ profiles: [], min_quality: 0, required_features: [] });
  const draft: Policy = structuredClone(approval?.policy ?? { agent_id: data.catalog.agent_id, CODE: empty(), REVIEW: empty(),
    limits: { tokens: null, seconds: null, api_microusd: 0, local_min_memory_bytes: 1, local_max_cpu_percent: 100 } });
  function add<K extends keyof HTMLElementTagNameMap>(parent: HTMLElement, tag: K, text = '') {
    const node = document.createElement(tag);
    node.textContent = text;
    parent.append(node);
    return node;
  }
  function button(parent: HTMLElement, text: string, action: () => void) {
    const node = add(parent, 'button', text);
    node.type = 'button';
    node.onclick = action;
    return node;
  }
  function number(parent: HTMLElement, label: string, initial: number | null, change: (value: number) => void,
    max = Number.MAX_SAFE_INTEGER, clear?: () => void) {
    const input = add(add(parent, 'label', label), 'input');
    input.type = 'number';
    input.min = '0';
    input.max = String(max);
    input.value = initial === null ? '' : String(initial);
    input.required = !clear;
    input.oninput = () => clear && !input.value ? clear() : change(input.valueAsNumber);
  }
  function check(parent: HTMLElement, label: string, checked: boolean, update: (value: boolean) => void) {
    const input = add(add(parent, 'label', label), 'input');
    input.type = 'checkbox';
    input.checked = checked;
    input.onchange = () => update(input.checked);
  }
  add(panel, 'p', 'Approve or disable the policy separately. Save AI defaults only saves profiles.');
  add(panel, 'h4', 'Provider quotas and switching · ' + (approval ? 'Enabled' : 'Off'));
  add(panel, 'p', 'Account slot · ' + data.catalog.name + ' · ' + data.catalog.agent_id +
    '. Reopen project defaults for current measurements.');
  for (const s of sources) {
    const local = 'memory_available' in s;
    add(panel, 'p', ['role' in s && s.role, s.executor + '/' + (s.provider ?? 'CLI default'), s.source,
      s.status, s.reason, s.queried_at && 'Measured ' + new Date(s.queried_at).toLocaleString(),
      s.valid_until && 'Valid until ' + new Date(s.valid_until).toLocaleString(),
      local && 'RAM available ' + (s.memory_available ?? 'unknown') + ' bytes · CPU ' + (s.cpu_percent ?? 'unknown') + '%',
      !local && !s.windows.length && 'Reserve ' + s.reserve_percent + '%',
      ...s.windows.map(w => w.minutes + ' min · ' + w.remaining_percent + '% left · reserve ' + w.reserve_percent +
        '% · reset ' + (w.resets_at ? new Date(w.resets_at * 1000).toLocaleString() : 'unknown'))].filter(Boolean).join(' · '));
  }
  const blocked = sources.find(s => s.limit_id);
  if (blocked) check(panel, 'I verified the Claude quota reset with the provider', false, value => {
    draft.confirmed_claude_reset = value ? blocked.limit_id : undefined;
  });
  add(panel, 'p', 'CODE and REVIEW so far · ' + used.tokens + ' tokens' + (used.tokens_incomplete ? ' (incomplete)' : '') +
    ' · ' + used.seconds + ' seconds' + (used.time_incomplete ? ' (incomplete)' : '') + ' · API reserved ' + used.api_microusd + ' µUSD');
  add(panel, 'p', 'Limits apply at each new job. Leave token or time limits empty for unlimited. API costs use the maximum charge per job. 1 USD = 1,000,000 µUSD.');
  const limits = draft.limits;
  for (const key of ['tokens','seconds'] as const) number(panel, 'Project ' + key, limits[key], v => limits[key] = v,
    Number.MAX_SAFE_INTEGER, () => limits[key] = null);
  number(panel, 'Project API ceiling (µUSD)', limits.api_microusd, v => limits.api_microusd = v);
  number(panel, 'Minimum free local RAM (bytes)', limits.local_min_memory_bytes, v => limits.local_min_memory_bytes = v);
  number(panel, 'Maximum local CPU usage (%)', limits.local_max_cpu_percent, v => limits.local_max_cpu_percent = v, 100);
  add(panel, 'p', 'Use named providers only. Add the chosen executor, provider, model and effort above to each role in priority order. The first entry must match the request to allow fallback. Empty roles are blocked. Only approve included subscriptions with extra usage disabled.');
  for (const role of ['CODE','REVIEW'] as const) {
    const rule = draft[role];
    add(panel, 'h3', role);
    number(panel, role + ' minimum quality (0–100)', rule.min_quality, v => rule.min_quality = v, 100);
    const features = add(panel, 'section');
    add(features, 'h4', 'Additional required capabilities');
    for (const feature of ['confirmation','commands','turns','context','resume','extended'] as const)
      check(features, feature, rule.required_features.includes(feature), v => rule.required_features = v
        ? [...rule.required_features, feature] : rule.required_features.filter(f => f !== feature));
    const list = add(panel, 'ol');
    function render(modified = true) {
      if (modified) changed();
      list.replaceChildren();
      for (const [i,p] of rule.profiles.entries()) {
        const row = add(list, 'li', [name(p), p.reasoning_effort, p.billing].filter(Boolean).join(' · '));
        check(row, 'Approve project data for ' + role + ' with ' + name(p), p.data_approved, v => p.data_approved = v);
        number(row, 'Quality (0–100)', p.quality, v => p.quality = v, 100);
        if (p.billing !== 'local') {
          number(row, 'Reserve (%)', p.reserve_percent, v => p.reserve_percent = v, 100);
          check(row, 'Allow unknown quota', p.unknown === 'allow', v => p.unknown = v ? 'allow' : 'block');
        }
        if (p.billing === 'api') number(row, 'Approved per job (µUSD)', p.max_api_microusd, v => p.max_api_microusd = v);
        if (i) button(row, 'Move up', () => { rule.profiles.splice(i - 1, 0, ...rule.profiles.splice(i, 1)); render(); });
        button(row, 'Remove', () => { rule.profiles.splice(i, 1); render(); });
      }
    }
    render(false);
    button(panel, 'Add selected profile to ' + role, () => {
      const current = selected(role);
      const cap = data.catalog.executors.find(c => c.executor === current.executor && c.provider === current.provider);
      rule.profiles.push({ ...current, billing: cap?.billing?.kind ?? 'included', quality: 0, max_api_microusd: 0,
        data_approved: false, reserve_percent: 0, unknown: 'block' });
      render();
    });
  }
  add(panel, 'p', 'Approval replaces the project-wide weekly pause with a Codex-only guard. Policy changes invalidate pending orders and active run approvals. Running jobs finish on their assigned provider.');
  button(panel, 'Approve provider policy', () => {
    for (const input of panel.querySelectorAll('input')) if (!input.reportValidity()) return;
    save(draft);
  }).disabled = draft.agent_id !== data.catalog.agent_id;
  if (approval) button(panel, 'Disable provider policy', () => save(null));
}
