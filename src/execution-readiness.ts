const profiles = {
  CODE: ['restricted', 'isolated-tests', 'development', 'development-db'],
  REVIEW: ['restricted', 'isolated-tests', 'development-review', 'administrative-review'],
} as const;

export const executionProblems = {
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
  if (!Array.isArray(value) || value.length > 8) return [];
  const entries = new Map<string, Probe | null>();
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const { job_type, profile, code, age_ms, cli_version } = item;
    if ((job_type !== 'CODE' && job_type !== 'REVIEW') || ![...profiles[job_type as keyof typeof profiles]].some(p => p === profile)) continue;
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
