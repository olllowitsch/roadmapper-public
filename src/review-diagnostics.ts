import { z } from 'zod';
import { ProjectError } from './projects.js';

const reasons = {
  test_exit: ['test', 'Test returned a nonzero exit code'],
  test_signal: ['test', 'Test process ended on a signal'],
  runner_resource_changed: ['infrastructure', 'Verified offline cache or fixture changed or became inaccessible'],
  runner_unavailable: ['infrastructure', 'Private test returned the reserved infrastructure exit 125'],
  runner_start: ['infrastructure', 'Private runner could not start or confirm its namespaces'],
  runner_util_linux: ['infrastructure', 'Private runner requires trusted system setpriv and prlimit executables'],
  runner_bwrap_start: ['infrastructure', 'Bubblewrap could not start the private runner. Check the Agent toolchain and service profile'],
  runner_bwrap_path: ['infrastructure', 'Trusted Bubblewrap missing or unsafe. Check the Agent toolchain installation'],
  runner_toolchain_contract: ['infrastructure', 'Agent toolchain contract missing trusted tools or out of date. Rerun the pinned installer'],
  runner_npm_path: ['infrastructure', 'npm resources cannot be mounted safely. Check the pinned Node/npm installation'],
  namespace_unavailable: ['infrastructure', 'Private namespaces are unavailable on this host'],
  cli_sandbox_pid_unavailable: ['infrastructure', 'CLI sandbox preflight could not read the supervisor PID namespace'],
  cli_sandbox_start: ['infrastructure', 'CLI sandbox preflight process could not start'],
  cli_sandbox_timeout: ['infrastructure', 'CLI sandbox preflight timed out'],
  cli_sandbox_signal: ['infrastructure', 'CLI sandbox preflight process ended on a signal'],
  cli_sandbox_exit: ['infrastructure', 'CLI sandbox preflight returned a nonzero exit code'],
  cli_sandbox_incomplete: ['infrastructure', 'CLI sandbox preflight did not complete successfully'],
  runner_interrupted: ['infrastructure', 'Private runner was interrupted'],
  invalid_request: ['infrastructure', 'Invalid private test request'],
  database_unavailable: ['infrastructure', 'Temporary PostgreSQL database unavailable'],
  request_budget: ['infrastructure', 'Private test script exceeds 131072 bytes or framed request exceeds 262144 bytes'],
  output_budget: ['infrastructure', 'Private test output exceeds 4194304 bytes'],
  runtime_node: ['infrastructure', 'Node runtime unavailable'],
  runtime_tsc: ['infrastructure', 'No usable locked TypeScript version'],
  runtime_temp: ['infrastructure', 'Private temporary output unavailable'],
  runtime_python: ['infrastructure', 'Python runtime unavailable'],
  runtime_blender: ['infrastructure', 'Blender or its embedded Python unavailable'],
  runtime_openblas: ['infrastructure', 'Approved OpenBLAS library unavailable or unloadable'],
  runtime_chromium: ['infrastructure', 'Managed Chromium or Playwright unavailable'],
  runtime_npm: ['infrastructure', 'Offline npm runtime or fixture unavailable'],
  runtime_go: ['infrastructure', 'Approved Go toolchain unavailable'],
  runtime_postgresql: ['infrastructure', 'PostgreSQL 16 binaries unavailable'],
  copy_timeout: ['timeout', 'Preparing the private test copy timed out'],
  test_timeout: ['timeout', 'Private test timed out'],
  copy_failed: ['integrity', 'Private test copy could not be verified'],
  prior_integrity_failure: ['integrity', 'An earlier private test left verification incomplete'],
  monitor_setup: ['integrity', 'Source monitoring could not start'],
  monitor_read: ['integrity', 'Source monitor could not be read completely'],
  monitor_lost: ['integrity', 'Source monitor lost a watch'],
  monitor_overflow: ['integrity', 'Source monitor event queue overflowed'],
  source_event: ['integrity', 'Source tree changed during the test'],
  source_missing: ['integrity', 'An expected source file is missing'],
  source_unreadable: ['integrity', 'An expected source file could not be verified'],
  source_mode: ['integrity', 'An expected source file changed mode'],
  source_hash: ['integrity', 'An expected source file changed contents'],
  source_metadata: ['integrity', 'An expected source file was replaced or touched'],
  verification_incomplete: ['integrity', 'Source verification did not finish'],
  export_binding: ['integrity', 'Export verification did not confirm the bound sources'],
  copy_cleanup: ['cleanup', 'Private test copy cleanup could not be confirmed'],
  database_cleanup: ['cleanup', 'Temporary PostgreSQL cleanup could not be confirmed'],
  process_cleanup: ['cleanup', 'Private test process cleanup could not be confirmed'],
  export_cleanup: ['cleanup', 'Private REVIEW export cleanup could not be confirmed'],
} as const;

const exit = z.number().int().min(0).max(255);
const safePath = z.string().max(180).regex(/^[A-Za-z0-9._ -]+(?:\/[A-Za-z0-9._ -]+)*$/)
  .refine(path => path === '.' || path.split('/').every(part =>
    part !== '.' && part !== '..' && !/credential|secret|^\.env|\.(?:key|pem)$/i.test(part)));
const event = z.string().max(24).regex(/^IN_(?:CREATE|DELETE|MOVED_FROM|MOVED_TO|ATTRIB|MODIFY|CLOSE_WRITE|DELETE_SELF|MOVE_SELF|UNMOUNT|IGNORED|Q_OVERFLOW)$|^0x[0-9a-f]{1,8}$/);
const diagnostics = z.array(z.strictObject({
  source: z.enum(['base', 'candidate', 'exports', 'request']),
  kind: z.enum(['test', 'infrastructure', 'timeout', 'integrity', 'cleanup']),
  reason: z.enum(Object.keys(reasons) as [keyof typeof reasons, ...(keyof typeof reasons)[]]),
  path: safePath.optional(),
  event: event.optional(),
  exit,
  process_exit: exit.optional(),
  signal: z.number().int().min(1).max(64).optional(),
}).refine(entry => entry.kind === reasons[entry.reason][0] &&
    (entry.process_exit === undefined || entry.signal === undefined))).min(1).max(32);

export function parseReviewDiagnostics(value: unknown) {
  if (value === undefined) return null;
  const parsed = diagnostics.safeParse(value);
  if (!parsed.success) throw new ProjectError(400, 'Invalid private REVIEW test diagnostics.');
  return parsed.data;
}

export function reviewDiagnosticsForDisplay(value: unknown) {
  const parsed = diagnostics.safeParse(value);
  return parsed.success ? parsed.data.map(entry => ({
    ...entry,
    detail: entry.source === 'exports' && entry.reason === 'source_event'
      ? 'Private REVIEW export changed' : reasons[entry.reason][1],
  })) : undefined;
}

export function reviewDiagnosticsWithholdEvidence(entries: ReturnType<typeof parseReviewDiagnostics>) {
  return entries?.some(entry => entry.kind === 'integrity' || entry.kind === 'cleanup' || entry.kind === 'timeout' ||
    entry.reason === 'runner_interrupted') ?? false;
}
