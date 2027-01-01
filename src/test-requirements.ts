import type { CheckpointPlan } from './checkpoint-plans.js';
import type { PackageRegression } from './package-regressions.js';
import type { ProbeGate } from './execution-readiness.js';
import { z } from 'zod';

export const testRuntime = z.enum(['node', 'npm', 'tsc', 'go', 'python', 'postgresql', 'chromium', 'blender', 'openblas']);
export const testRuntimes = z.array(testRuntime).min(1).max(testRuntime.options.length)
  .refine(names => new Set(names).size === names.length, 'Declare each test runtime once.').optional();

type Package = { verification_phase?: string; verification: string; test_runtimes?: string[] };
type Check = { phase?: string; action: string; preconditions?: string; expected_result?: string; evidence?: string; test_runtimes?: string[] };

// Text can flag a conflict or an undeclared service for clarification. Only
// structured declarations or a mandatory, probed project profile provide it.
// Mentions are clarification hints, never runtime grants. Treat even a bare
// list as unresolved. Do not try to recognize every possible verb or infer
// that a following exclusion negates the preceding list of tools.
const services = [
  ['chromium', /\b(?:chromium|playwright|headless chrome)\b/i],
  ['postgresql', /\b(?:postgres(?:ql)?|psql|initdb|pg_ctl)\b/i],
] as const;
const subject = /\b(?:format\w*|parser\w*|syntax|documentation|dokumentation|labels?|strings?|mentions?|erwähn\w*|example\w*|beispiel\w*)\b/i;
// Bind a negative to the service list itself. An unrelated object between
// the negative and the first service (e.g. "ohne Mocks") leaves it open.
const serviceName = `(?:${services.map(([, tool]) => tool.source).join('|')})`;
const serviceList = String.raw`${serviceName}(?:\s+(?:server\s+)?(?:and|or|und|oder|noch)\s+${serviceName})*`;
const prefix = /\b(?:without|ohne|never|weder|no|kein(?:e[rmns]?)?|nicht|not)\s+(?:(?:start(?:ing)?|run(?:ning)?|use|using|launch(?:ing)?|a|the|live|real)\s+)*/i;
const suffix = /\s+(?:(?:is|are|ist|sind)\s+)?(?:excluded|ausgeschlossen|nicht (?:starten|ausführen|verwenden)|(?:must |do )?not (?:start|run|use))\b/i;
const excludedServices = new RegExp(`${prefix.source}${serviceList}|${serviceList}${suffix.source}`, 'gi');

function serviceChecks(text: string) {
  const unresolved = new Set<string>();
  const prose = text.replace(/\b[\w.-]+\.(?:[cm]?js|tsx?|sh)\b/gi, '')
    .replace(excludedServices, ';');
  for (const clause of prose.split(/[;\n.!?]|,\s+|\b(?:but|aber|jedoch|instead)\b/i)) {
    for (const part of clause.split(/\b(?:and|und)\b/i)) {
      if (subject.test(part)) continue;
      for (const [name, tool] of services) if (tool.test(part)) unresolved.add(name);
    }
  }
  return unresolved;
}

export function declaredRuntimes(rows: { test_runtimes?: string[] }[], additional: string[] = []) {
  return [...new Set([...additional, ...rows.flatMap(row => row.test_runtimes ?? [])])].sort();
}

export function packageRequirements(item: Package, checks: Check[], additional: string[] = []) {
  checks = checks.filter(row => row.phase !== 'VALIDATE');
  const local = item.verification_phase !== 'VALIDATE';
  const declared = declaredRuntimes(local ? [item, ...checks] : checks, additional);
  const referenced = serviceChecks(local ? item.verification : '');
  for (const row of checks) {
    for (const field of [row.preconditions, row.action, row.expected_result, row.evidence]) {
      if (field) for (const name of serviceChecks(field)) referenced.add(name);
    }
  }
  return { declared, needsProfile: [...referenced].filter(name => !declared.includes(name)).sort() };
}

export function packageReadinessIssue(requirements: ReturnType<typeof packageRequirements>, sample: ProbeGate['sample']) {
  const missing = [...requirements.declared, ...requirements.needsProfile].filter(name =>
    sample?.code !== 'ready' || !sample.required.includes(name) || !sample.available.includes(name));
  if (missing.length) return `Missing mandatory test runtimes: ${missing.join(', ')}. Declare test_runtimes in the plan or an authorized package correction, or provide a bound .roadmapper/test-profile.json with mandatory runtimes. Check agent and runner versions.`;
}

export const planTestSetup = `Specify reproducible process preconditions. Have the test establish and assert them inside its private invocation before exercising the target (for example a child PATH, locale, synthetic fixture or injected failure). Specify observations and cleanup. CODE and REVIEW defaults can differ. Distinguish required infrastructure and actual platform defaults under test from process inputs. Never assume a coincidental runner default or simulate a missing required runtime.`;

// Allow the model to share a single invocation only within the same
// package assignment. An identical command alone never proves equivalence.
export function equivalentChecks(verification: string | undefined, rows: (CheckpointPlan['core_tests'][number] | PackageRegression)[]) {
  const leaders = new Map<string, string>();
  const entries: [string, string][] = [];
  let packageUsed = false;
  for (const row of rows) {
    const key = JSON.stringify([row.criterion_id, row.work_package_id, row.action, row.expected_result, row.evidence,
      'preconditions' in row ? [row.preconditions, row.kind] : [row.reason, row.review_job_id, row.candidate],
      row.test_runtimes?.toSorted()]);
    const leader = leaders.get(key);
    if (leader) entries.push([row.id, leader]);
    else if (!packageUsed && 'preconditions' in row && verification === row.action) {
      entries.push([row.id, '@package']);
      leaders.set(key, '@package');
      packageUsed = true;
    } else leaders.set(key, row.id);
  }
  return Object.fromEntries(entries);
}
