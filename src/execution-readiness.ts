import { decide, execution } from './result-decision.js';
import { testRuntime } from './test-requirements.js';
const profiles = {
  VALIDATE: ['restricted'],
  CODE: ['restricted', 'isolated-tests', 'development', 'development-db'],
  REVIEW: ['restricted', 'isolated-tests', 'development-review', 'administrative-review'],
} as const;

export const executionProblems = {
  workspace_inaccessible: ['Workspace', 'Check traversal, read access and CODE write access on the assigned private worktree.'],
  binding_changed: ['Workspace', 'Verify the assigned revision, Git metadata and bound candidate before retrying.'],
  runner_util_linux: ['Test tools', 'Check the service account’s access to trusted setpriv and prlimit executables.'],
  runner_toolchain_contract: ['Test tools', 'Check the installed runner manifest and the pinned Node, npm and Bubblewrap paths.'],
  runner_npm_path: ['Test tools', 'Check the pinned npm resources and their read-only mounts in the REVIEW runner.'],
  runner_bwrap_path: ['Sandbox', 'Check the trusted Bubblewrap executable and its parent directories.'],
  runner_unavailable: ['Test tools', 'Check the installed manager, policy ownership and service read access.'],
  scratch_unavailable: ['Workspace', 'Check private temporary storage, free space and Unix socket creation in the service.'],
  cache_unavailable: ['Test tools', 'Prepare the authorized lockfile generation and verify read-only access from the service.'],
  runtime_unavailable: ['Test tools', 'Verify the required runtime version and its isolated functional probe.'],
  fixture_unavailable: ['Test tools', 'Verify the project grant and the sealed fixture digest.'],
  executor_unavailable: ['Executor', 'Check the executor login, approval and installed CLI in the service account.'],
  binary_missing: ['CLI', 'Install Codex on the agent service PATH.'],
  binary_inaccessible: ['CLI', 'Check that the service account can traverse the Codex installation and execute the binary.'],
  binary_launch_failed: ['CLI', 'Check binary permissions, its interpreter and libraries under the agent service.'],
  home_invalid: ['Configuration', 'Set up the private Codex home owned by the agent service account.'],
  profile_invalid: ['Configuration', 'Check the installed Codex version and the CLI configuration for this profile.'],
  profile_conflict: ['Configuration', 'Correct inherited settings that conflict with the selected execution profile.'],
  profile_external_tools: ['Configuration', 'Disable external tools in the effective configuration for this profile.'],
  login_required: ['Login', 'Sign in to Codex using the agent service account and its configured home.'],
  login_check_failed: ['Login', 'Check Codex authentication in the agent service context and restore the service login.'],
  sandbox_apparmor: ['Sandbox', 'Check the Ubuntu AppArmor rule for the installed Bubblewrap executable and retry under the agent service.'],
  sandbox_apparmor_userns_restricted: ['Sandbox', 'User namespaces were denied with the AppArmor restriction enabled. Check the Bubblewrap rule and the agent service namespace settings.'],
  sandbox_userns_denied: ['Sandbox', 'Check unprivileged user namespaces and the agent service namespace restrictions.'],
  sandbox_bwrap_failed: ['Sandbox', 'Check the installed Bubblewrap executable and its mounts under the agent service.'],
  sandbox_timeout: ['Sandbox', 'Check whether the CLI or Bubblewrap stalls under the agent service.'],
  sandbox_isolation_failed: ['Sandbox', 'Check effective namespace and filesystem isolation under the agent service.'],
  sandbox_probe_failed: ['Sandbox', 'Check the Codex sandbox command and the service sandbox prerequisites.'],
  sandbox_export_integrity: ['Sandbox', 'Check the private REVIEW export and its integrity diagnostics.'],
  supervisor_launch_failed: ['Supervisor', 'Check access to the agent executable and service process restrictions.'],
  development_disabled: ['Profile', 'Provision and enable the development toolchain on the designated test host.'],
  database_broker_unavailable: ['Test tools', 'Check the authorized PostgreSQL test broker and its socket.'],
  browser_unavailable: ['Test tools', 'Install or repair the managed Chromium bundle and its runtime dependencies.'],
  registry_or_cache: ['Test tools', 'Check the allowed npm registry sources and prepare the offline cache for this candidate.'],
  test_environment_unavailable: ['Test tools', 'Check the candidate test profile and provision its mandatory runtimes, offline cache and fixtures.'],
  test_channel_unavailable: ['Test tools', 'Select a profile with access to the required common offline test runner.'],
} as const;

export type ExecutionProblem = keyof typeof executionProblems;
export function isExecutionProblem(code: unknown): code is ExecutionProblem {
  return typeof code === 'string' && Object.hasOwn(executionProblems, code);
}

export function executionDiagnostic(code: ExecutionProblem) {
  const [phase, action] = executionProblems[code];
  return { code, phase, action };
}

export const executionDiagnosticPrefix = 'Execution preflight · ';
export function storedExecutionProblem(value?: Buffer | null) {
  const text = value?.toString('utf8');
  if (!text?.startsWith(executionDiagnosticPrefix) || !text.endsWith('\n')) return undefined;
  const code = text.slice(executionDiagnosticPrefix.length, -1);
  return isExecutionProblem(code) ? code : undefined;
}

type Probe = { job_type: keyof typeof profiles; profile: string; code: ExecutionProblem | 'ready'; age_ms: number; cli_version?: string };
const lifetime = 180_000;

export function parseExecutionReadiness(value: unknown): Probe[] {
  if (!Array.isArray(value) || value.length > 9) return [];
  const entries = new Map<string, Probe | null>();
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const { job_type, profile, code, age_ms, cli_version } = item;
    if ((job_type !== 'CODE' && job_type !== 'REVIEW' && job_type !== 'VALIDATE') || ![...profiles[job_type as keyof typeof profiles]].some(p => p === profile)) continue;
    if ((code !== 'ready' && !isExecutionProblem(code)) || !Number.isSafeInteger(age_ms) || age_ms < 0 ||
        age_ms > 86_400_000) continue;
    const version = typeof cli_version === 'string' && /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(cli_version) ? cli_version : undefined;
    if (code === 'ready' && !version) continue;
    const key = job_type + '/' + profile;
    entries.set(key, entries.has(key) ? null : { job_type, profile, code, age_ms, cli_version: version });
  }
  return [...entries.values()].filter(probe => probe !== null);
}

export function readExecutionReadiness(value: unknown, received: Date | null, now: Date, currentAgent: boolean) {
  return parseExecutionReadiness(value).flatMap(({ age_ms, job_type, profile, code, cli_version }) => {
    if (!received || !Number.isFinite(+received)) return [];
    const checked_at = new Date(+received - age_ms);
    const age = +now - +checked_at;
    if (age < 0) return [];
    const status = !currentAgent || age >= lifetime ? 'Stale' : code === 'ready' ? 'Ready' : 'Blocked';
    return [{ executor: 'codex' as const, job_type, profile, status, checked_at, cli_version: cli_version ?? null,
      scope: 'service_probe' as const, diagnostic: code === 'ready' ? null : executionDiagnostic(code) }];
  });
}

const digest = /^[a-f0-9]{64}$/;
const runtimeName = (name: string) => testRuntime.safeParse(name).success;
const causes = /^(runtime_(missing|not_declared|not_executable|version|failed|writable|digest_mismatch|unusable|unverified)|smoke_missing|sockets_denied|cache_(missing|digest_mismatch|writable)|generation_not_approved|fixture_(not_approved|foreign_project|missing|digest_mismatch)|invalid_(profile|policy|lockfile|export|wheelhouse|module_cache)|profile_inaccessible|namespace_unavailable|bwrap_missing|filesystem_unavailable|candidate_changed|registry_not_allowed|tsc_not_locked)$/;

function testRoute(value: any) {
  if (!value || typeof value.executor !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(value.executor) ||
      value.executor.startsWith('sk-') || value.executor === 'shell' ||
      !['CODE', 'REVIEW', 'VALIDATE'].includes(value.job_type) ||
      !profiles[value.job_type as keyof typeof profiles].some(p => p === value.profile) ||
      (value.executor !== 'codex' && !['restricted', 'isolated-tests'].includes(value.profile))) return;
  return { executor: String(value.executor), job_type: String(value.job_type), profile: String(value.profile) };
}

export function parseTestProbe(value: any) {
  const route = testRoute(value);
  if (!route || typeof value.binding !== 'string' || !digest.test(value.binding) ||
      !Number.isSafeInteger(value.age_ms) || value.age_ms < 0 || value.age_ms > 86400000 ||
      !['ready', 'no_profile'].includes(value.code) && !isExecutionProblem(value.code)) return;
  const candidate = typeof value.candidate === 'string' && digest.test(value.candidate) ? value.candidate : undefined;
  if (value.code === 'ready' && !candidate) return;
  const names = (input: unknown) => Array.isArray(input) ? [...new Set(input.filter(
    (v): v is string => typeof v === 'string' && runtimeName(v)))] : [];
  if (value.code === 'ready' && (value.cause || names(value.required).some(r => !names(value.available).includes(r)))) return;
  if (value.code === 'no_profile' && (value.cause || candidate || value.required?.length)) return;
  return { ...route, ...([1,2].includes(value.environment_inputs) && {environment_inputs:Number(value.environment_inputs)}), ...(value.development_tests === 1 && {development_tests:1}), ...(value.acceptance_exports === 1 && { acceptance_exports: 1 }), ...(value.milestone_exports === 1 && { milestone_exports: 1 }),
    ...(value.verification_only === true && { verification_only:true }),
    ...(value.result_contract === 2 && { result_contract: 2 }), ...(value.package_runner === 2 && { package_runner: 2 }), binding: String(value.binding), age_ms: Number(value.age_ms), code: String(value.code), candidate,
    required: names(value.required), available: names(value.available), caches: names(value.caches),
    cause: typeof value.cause === 'string' && causes.test(value.cause) ? String(value.cause) : undefined,
    resource: typeof value.resource === 'string' && runtimeName(value.resource) ? String(value.resource) : undefined };
}

export function parseLastTest(value: any) {
  const route = testRoute(value);
  if (!route || typeof value.candidate !== 'string' || !digest.test(value.candidate) ||
      typeof value.receipt !== 'string' || !digest.test(value.receipt) ||
      !Number.isInteger(value.exit) || value.exit < 0 || value.exit > 255 ||
      typeof value.finished_at !== 'string' || !Number.isFinite(Date.parse(value.finished_at))) return;
  const modern = value.execution_version !== undefined || value.execution_reason !== undefined;
  const proof = execution.safeParse({ version: value.execution_version, reason: value.execution_reason,
    exit_code: value.exit, receipt_sha256: value.receipt }).data;
  if (modern ? !proof : [124,125].includes(value.exit)) return;
  return { ...route, ...(proof && { execution_version: proof.version, execution_reason: proof.reason,
    decision: decide(proof.reason === 'test' ? value.exit ? 'test_failed' : undefined : proof.reason) }),
    candidate: String(value.candidate), receipt: String(value.receipt), exit: Number(value.exit),
    finished_at: new Date(value.finished_at).toISOString(), scope: 'historical' as const };
}

export function readTestProbe(input: unknown, received: Date | null, now: Date, current: boolean) {
  const sample = parseTestProbe(input);
  if (!sample || !received || !Number.isFinite(+received)) return null;
  const { age_ms, binding, code, ...fields } = sample;
  const checked_at = new Date(+received - age_ms);
  const age = +now - +checked_at;
  return { ...fields, checked_at, scope: 'workspace_probe' as const,
    status: !current || age < 0 || age >= lifetime ? 'Stale' : code === 'ready' ? 'Ready' :
      code === 'no_profile' ? 'No profile' : 'Blocked',
    diagnostic: isExecutionProblem(code) ? executionDiagnostic(code) : null };
}

// The binding is recomputed under the existing agent/project/job locks.
// A probe never contains a prompt, an execution ID or a launch capability.
export type ProbeGate = { supported?: boolean; sample: ReturnType<typeof parseTestProbe>; request?: object };
export function checkWorkspaceProbe(gate: ProbeGate, binding: string, request: {
  executor: string; job_type: string; codex_profile: string | null;
  package_input?: string;
  milestone_review?: { chain: unknown[] };
  definition_snapshot?: { acceptance_exports?: unknown; [key:string]:unknown };
}) {
  if (gate.supported === false) return 'Update the assigned agent to support workspace preflight before dispatch.';
  // The agent rejects oversized chains before accepting a challenge.
  if (request.milestone_review && request.milestone_review.chain.length > 256)
    return 'Milestone REVIEW exceeds the private export limit of 256 sealed commits.';
  const sample = gate.sample;
  if (!sample || sample.binding !== binding || sample.age_ms >= lifetime || sample.executor !== request.executor ||
      sample.job_type !== request.job_type || sample.profile !== (request.codex_profile ?? 'restricted')) {
    gate.request = { ...request, binding };
    return 'pending';
  }
  if (request.package_input !== undefined && sample.code === 'ready' && !sample.package_runner)
    return 'Update the assigned agent to run CODE package checks on the private Git export through the common offline runner.';
  if (!isExecutionProblem(sample.code)) {
    if (request.milestone_review && request.definition_snapshot?.acceptance_exports && !sample.acceptance_exports)
      return 'Update the assigned agent to verify the sealed acceptance export receipts.';
    if (request.milestone_review && request.milestone_review.chain.length > 1 && !sample.milestone_exports)
      return 'Update the assigned agent to provide verified read-only predecessor exports for Milestone REVIEW.';
    return 'ready';
  }
  const problem = executionDiagnostic(sample.code);
  return [problem.code, sample.resource, sample.cause, problem.action].filter(Boolean).join(' · ');
}
