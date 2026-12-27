// M150.100: proportional, criterion-oriented CODE self-check and a core check
// plan that CODE and every independent REVIEW of the same release share.
//
// The plan is derived once from the released definition fields that already
// exist (acceptance criteria, practical test, review instructions). The first
// CODE or REVIEW job of a Git operation stores it. Later jobs reuse that stored
// plan verbatim after checking its binding and hash. Released M170 plans keep
// their own core tests. A CODE self-check never counts as acceptance evidence.
import { createHash } from 'node:crypto';

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export type Criterion = { id: string; text: string };
export type CoreCheckCase = {
  id: string; criterion_id: string; preconditions: string; action: string; expected_result: string; evidence: string;
  kind: 'functional' | 'negative';
};
export type Aspect = 'state' | 'authorization' | 'recovery' | 'stop' | 'binding' | 'concurrency';
export type CoreCheckPlan = {
  version: 1; source: 'released_definition';
  revision: string; criteria_snapshot: string; definition_sha256: string;
  complexity: 'simple' | 'complex'; aspects: Aspect[];
  core_tests: CoreCheckCase[]; plan_hash: string;
};
export type CarriedTest = {
  id: string; criterion_id: string; reason: string; preconditions: string; action: string; expected_result: string;
  source_review: string;
};
export type SelfCheckMode = 'initial' | 'correction' | 'package';

export const coreCaseLimit = 100;
export const carriedLimit = 50;

// Detection is deliberately simple and transparent. It only adds negative
// cases and stricter instructions. It never removes or rewrites a criterion.
const aspectPatterns: [Aspect, RegExp][] = [
  ['state', /zustand|übergang|statuswechsel|state machine|state transition|transition|workflow|lebenszyklus|lifecycle/i],
  ['authorization', /autoris|authori[sz]|berechtig|permission|zugriffsrecht|forbidden|\b40[13]\b/i],
  ['recovery', /recovery|wiederanlauf|wiederherstell|neustart|restart|resume|fortsetz|rollback/i],
  ['stop', /\bstop|\babbruch|abbrech|\bcancel|timeout|zeitüberschreitung/i],
  ['binding', /bindung|gebunden|\bbinding|\bstale\b|veraltet|fingerprint/i],
  ['concurrency', /konkurrier|gleichzeitig|parallel|concurren|\brace\b|wettlauf|\block(?:s|ed|ing)?\b|sperre/i],
];

export function detectAspects(definition: Record<string, unknown>): Aspect[] {
  // Exclusions describe what must not be built. They do not raise complexity.
  const text = ['goal', 'scope', 'expected_result', 'acceptance_criteria', 'practical_test', 'review_instructions']
    .map(key => typeof definition[key] === 'string' ? definition[key] : '').join('\n');
  return aspectPatterns.filter(([, pattern]) => pattern.test(text)).map(([aspect]) => aspect);
}

export function complexityOf(aspects: Aspect[]): 'simple' | 'complex' {
  return aspects.some(aspect => aspect === 'state' || aspect === 'authorization' || aspect === 'recovery') ? 'complex' : 'simple';
}

// Sentences or lines of a free-text field. Short fragments such as list
// numbers are merged into the following step.
export function steps(text: unknown): string[] {
  if (typeof text !== 'string') return [];
  const parts = text.split(/\r?\n+|(?<=[.!?])\s+(?=[\p{Lu}\p{N}"„(])/u).map(part => part.trim()).filter(Boolean);
  const merged: string[] = [];
  let carry = '';
  for (const part of parts) {
    const value = carry ? carry + ' ' + part : part;
    if (value.replace(/[^\p{L}\p{N}]/gu, '').length < 12) { carry = value; continue; }
    merged.push(value);
    carry = '';
  }
  if (carry && merged.length) merged[merged.length - 1] += " " + carry;
  else if (carry) merged.push(carry);
  return merged;
}

const tokens = (text: string) => new Set((text.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? []));

// Deterministic assignment to the released criterion with the largest word
// overlap. Ties go to the earliest criterion. A failed case can only lower
// that criterion's verdict, never raise one.
export function bestCriterion(text: string, criteria: Criterion[], pattern?: RegExp): Criterion {
  if (pattern) {
    const match = criteria.find(item => pattern.test(item.text));
    if (match) return match;
  }
  const words = tokens(text);
  let best = criteria[0], score = -1;
  for (const item of criteria) {
    let shared = 0;
    for (const word of tokens(item.text)) if (words.has(word)) shared++;
    if (shared > score) { best = item; score = shared; }
  }
  return best;
}

const short = (text: string, limit = 240) => text.length > limit ? text.slice(0, limit - 1) + '…' : text;
const negativeText = /negativ|darf nicht|dürfen nicht|must not|nicht zur|ablehn|abgelehnt|reject|verweiger|ungültig|invalid|without|ohne\b/i;

const negativeCases: Record<Exclude<Aspect, 'state' | 'authorization'> | 'invalid', { action: string; expected: string; pattern: RegExp }> = {
  invalid: {
    action: 'Attempt actions that are invalid in the current state or not authorized: wrong state, missing or foreign authorization, missing confirmation, repeated submission.',
    expected: 'Each invalid action is rejected with a clear error. State, bindings, evidence and stored data remain unchanged.',
    pattern: /ungültig|invalid|autoris|authori[sz]|berechtig|zustand|state|übergang|transition/i,
  },
  recovery: {
    action: 'Interrupt the flow at an intermediate step and restart or resume it (process restart, retry, recovery).',
    expected: 'The flow resumes or fails safely. No duplicate effect, no lost state and no silently accepted intermediate result.',
    pattern: aspectPatterns[2][1],
  },
  stop: {
    action: 'Stop or cancel during an active step, including a timeout.',
    expected: 'The work ends in a defined state. No later step proceeds on stopped work and the stop is reported.',
    pattern: aspectPatterns[3][1],
  },
  binding: {
    action: 'Use an old or superseded binding: earlier revision, candidate, snapshot, hash or session.',
    expected: 'The stale binding is refused or shown as historical. It cannot produce current evidence or acceptance.',
    pattern: aspectPatterns[4][1],
  },
  concurrency: {
    action: 'Run two conflicting actions concurrently or in quick succession.',
    expected: 'Exactly one consistent outcome. The other action is rejected or serialized without partial state.',
    pattern: aspectPatterns[5][1],
  },
};

const definitionDigest = (definition: Record<string, unknown>) => digest([
  definition.acceptance_criteria ?? null, definition.practical_test ?? null, definition.review_instructions ?? null]);

function planDigest(plan: Omit<CoreCheckPlan, 'plan_hash'>) {
  // Fixed member order: PostgreSQL jsonb reorders object keys on read-back.
  return digest([plan.version, plan.source, plan.revision, plan.criteria_snapshot, plan.definition_sha256,
    plan.complexity, plan.aspects, plan.core_tests.map(test => [test.id, test.criterion_id, test.kind, test.preconditions,
      test.action, test.expected_result, test.evidence])]);
}

/**
 * Proportional core check plan for a released definition without an M170 plan.
 * Excluded criteria (separate service receipts, marked personal judgment) get
 * no derived case, so a case result can never reinterpret their verdict.
 */
export function deriveCorePlan(definition: Record<string, unknown>, snapshot: { revision: string; hash: string; criteria: Criterion[] },
  excluded: Set<string> = new Set()): CoreCheckPlan | undefined {
  const criteria = snapshot.criteria.filter(item => !excluded.has(item.id));
  if (!criteria.length || criteria.length > coreCaseLimit) return;
  const aspects = detectAspects(definition);
  const complexity = complexityOf(aspects);
  const used = new Set<string>();
  const unique = (base: string) => {
    let id = base.slice(0, 60), n = 1;
    while (used.has(id)) id = base.slice(0, 60) + '-' + ++n;
    used.add(id);
    return id;
  };
  const scopeOf = (item: Criterion) => 'Released definition of revision ' + snapshot.revision + '. Candidate in the bound worktree. Behavior of criterion ' + item.id + ': ' + short(item.text);
  const cases = criteria.map((item): CoreCheckCase => ({
    id: unique('CT-' + item.id), criterion_id: item.id, kind: 'functional',
    preconditions: 'Released definition of revision ' + snapshot.revision + '. Candidate in the bound worktree.',
    action: 'Check the implementation against this criterion with a positive check and, where meaningful, a negative check or edge case: ' + item.text,
    expected_result: 'Criterion ' + item.id + ' holds as written, without narrowing or extending it.',
    evidence: 'Executed command or precise source observation with its observed result, exit status and limitations.',
  }));
  const negatives: CoreCheckCase[] = [];
  if (complexity === 'complex') {
    for (const key of ['invalid', ...aspects.filter(aspect => aspect in negativeCases)] as (keyof typeof negativeCases)[]) {
      const template = negativeCases[key];
      const item = bestCriterion(template.action, criteria, template.pattern);
      negatives.push({ id: unique('CT-NEG-' + key + '-' + item.id), criterion_id: item.id, kind: 'negative',
        preconditions: scopeOf(item), action: template.action, expected_result: template.expected,
        evidence: 'Executed negative test with the attempted action, the observed rejection or end state and the unchanged data.' });
    }
  }
  negatives.splice(Math.max(0, coreCaseLimit - cases.length));
  // Practical test and review instruction steps fill the remaining capacity.
  // Overflowing steps join the last step so no released text is dropped.
  const room = Math.max(0, coreCaseLimit - cases.length - negatives.length);
  const sources = [
    ...steps(definition.practical_test).map(text => ({ prefix: 'CT-PT-', text, label: 'Practical test step' })),
    ...steps(definition.review_instructions).map(text => ({ prefix: 'CT-RI-', text, label: 'Review instruction' })),
  ];
  const kept = sources.slice(0, room);
  if (room && sources.length > room) kept[room - 1] = { ...kept[room - 1],
    text: sources.slice(room - 1).map(item => item.text).join(' ') };
  const textual = kept.map(({ prefix, text, label }): CoreCheckCase => {
    const item = bestCriterion(text, criteria);
    return { id: unique(prefix + digest([prefix, text]).slice(0, 12)), criterion_id: item.id,
      kind: negativeText.test(text) ? 'negative' : 'functional', preconditions: scopeOf(item),
      action: label + ': ' + text,
      expected_result: 'The step behaves as released. A negative step is refused without side effects.',
      evidence: 'Executed step with command or user action, observed result and any limitation.' };
  });
  const plan = { version: 1 as const, source: 'released_definition' as const, revision: snapshot.revision,
    criteria_snapshot: snapshot.hash, definition_sha256: definitionDigest(definition), complexity, aspects,
    core_tests: [...cases, ...textual, ...negatives] };
  return { ...plan, plan_hash: planDigest(plan) };
}

/**
 * The first stored plan of the Git operation wins. A stored plan must still
 * match the released definition and its own hash, otherwise nothing is queued.
 */
export function bindCorePlan(stored: unknown, derived: CoreCheckPlan | undefined): { plan?: CoreCheckPlan; error?: string } {
  if (stored === undefined || stored === null) return { plan: derived };
  const plan = stored as CoreCheckPlan;
  if (!derived || plan.version !== 1 || !Array.isArray(plan.core_tests) || plan.revision !== derived.revision ||
      plan.criteria_snapshot !== derived.criteria_snapshot || plan.definition_sha256 !== derived.definition_sha256)
    return { error: 'The stored core check plan no longer matches the released definition. Nothing was queued.' };
  const { plan_hash, ...content } = plan;
  if (planDigest(content) !== plan_hash) return { error: 'The stored core check plan fails its hash check. Nothing was queued.' };
  return { plan };
}

type ReportTests = { job: string; carried?: CarriedTest[];
  additional?: { id: string; criterion_id: string; status: string; reason: string; preconditions: string; action: string; expected_result: string }[] };

/**
 * Additional REVIEW checks that disproved a criterion stay assigned as
 * regressions. Earlier carried checks stay even after they pass. Only released
 * criteria qualify. A case never becomes a new acceptance criterion.
 */
export function carriedTests(reports: ReportTests[], criteria: Set<string>, reserved: Set<string>) {
  const kept = new Map<string, CarriedTest>();
  for (const report of reports) {
    for (const test of report.carried ?? []) if (!kept.has(test.id)) kept.set(test.id, test);
    for (const test of report.additional ?? []) {
      if (test.status === 'pass' || kept.has(test.id)) continue;
      const { id, criterion_id, reason, preconditions, action, expected_result } = test;
      kept.set(id, { id, criterion_id, reason, preconditions, action, expected_result, source_review: report.job });
    }
  }
  const result = [...kept.values()].filter(test => criteria.has(test.criterion_id) && !reserved.has(test.id));
  if (result.length > carriedLimit) return { error: `More than ${carriedLimit} carried REVIEW checks. Consolidate them in a revised definition.` };
  return { tests: result };
}

/** Proportional self-check order for CODE. It never grants or implies a verdict. */
export function selfCheckInstructions(mode: SelfCheckMode, complexity: 'simple' | 'complex', aspects: Aspect[],
  plan: 'core_check_plan' | 'released_plan' | 'none', carried = 0) {
  const target = plan === 'core_check_plan' ? 'each case of core_check_plan' : plan === 'none' ? 'each acceptance criterion'
    : mode === 'package' ? 'each case of core_tests and regression_tests' : 'each case of the released development_plan core_tests';
  const lines = [
    `Scope: ${mode === 'package' ? 'assigned work package' : mode === 'correction' ? 'targeted correction' : 'released checkpoint'}, ${complexity} checkpoint.`,
    `1. Before implementing, read ${mode === 'package' ? 'the work package, its relevant criteria and its assigned tests' : 'every acceptance criterion, the practical test and the review instructions'}. Map ${target} to the implementation, a positive test and, where meaningful, a negative test or edge case.`,
  ];
  if (complexity === 'complex') lines.push(`2. This checkpoint involves state, authorization or recovery logic (${aspects.join(', ')}). Before implementing, write a short transition or decision matrix with valid and invalid actions, restart or recovery, stop, stale bindings and concurrent actions where relevant. Cover the negative cases with executed tests.`);
  else lines.push('2. Keep the check scope concise. Run targeted checks for the changed area. Run a full suite only when the change warrants it.');
  if (mode === 'correction') lines.push(`3. Correction: reproduce the reported finding first, fix it and keep the reproduction as a regression check. Rerun the core cases of the affected criteria${carried ? ` and every carried REVIEW check (${carried})` : ''} plus targeted regression tests for touched areas instead of redundant full runs.`);
  else if (mode === 'package') lines.push('3. Apply these rules only within the assigned package scope. Execute its assigned core and regression tests yourself. Preserve predecessor artifacts.');
  else lines.push('3. Execute every core case yourself.');
  lines.push(
    '4. Keep every core case unchanged. Add implementation-specific or previously overlooked checks under a new ID with criterion, reason and evidence.',
    '5. Before finishing, review the change as an independent reviewer would: search for cases that disprove it, fix defects you find and rerun the affected checks.',
    '6. Report per criterion and per case ID the command or observation, the exit status or observed result, and limitations. Report failed, skipped or unexecutable checks as such. Do not claim PASS for any check you did not execute.',
    '7. This self-check is not acceptance evidence. The independent REVIEW verifies the same plan independently and may search beyond it. FAIL, BLOCKED, unverified, MANUAL_REQUIRED and the operator decision remain unchanged.',
    '8. Requirements outside the released definition are change proposals. Report them separately. Do not implement them or treat them as acceptance criteria.',
  );
  return lines.join('\n');
}
