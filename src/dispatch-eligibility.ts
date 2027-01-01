// M160.60 F2: one dispatch eligibility policy for HELPER, CODE and REVIEW on
// fixed and policy-selected routes.
//
// Gates: enqueue (requireCapability, chooseProvider/fixedProviderIssue),
// reservation (providerIssue, executionBinding) and launch (the same checks
// under the launch lock). The rules shared by every gate:
// - A changed or withdrawn provider approval refuses an unlaunched order with
//   an audited terminal reason. No alternate route is chosen at dispatch.
// - A route that is no longer advertised, or no longer offers the required
//   role, profile, feature or model, refuses an unlaunched order with an
//   audited reason (codex_profile_unsupported plus diagnostic).
// - An agent heartbeat without any advertised route (empty matrix) or a
//   missing heartbeat is a visible, resumable wait. Nothing is reserved.
// - Once a launch ID is stored, eligibility loss never refuses or replaces
//   it. The launch replay waits (HTTP 425) and keeps the same launch ID, so a
//   lost reply or an agent restart cannot cause a second spawn.
// This module only projects the visible wait for queued jobs. It takes no
// locks and never changes state.

export type RouteCapability = {
  executor: string; provider: string | null; roles: readonly string[];
  validate_version?: number; status?: string; ollama?: { status: string };
};

export type QueuedJob = {
  job_type: string; executor: string; provider: string | null; status: string;
  cancel_requested: boolean; launched: boolean; reserved: boolean;
  /** Versioned executor contract or provider-policy receipt: route loss refuses before launch. */
  bound: boolean; approval_changed: boolean;
};

export type AgentView = { enabled: boolean; online: boolean; matrix: readonly RouteCapability[] | null };

const label = (job: Pick<QueuedJob, 'executor' | 'provider'>) => job.executor + '/' + (job.provider ?? 'default');

/** Readiness of an advertised route, independent of the job's model and profile. */
export function routeState(cap: RouteCapability | undefined): string | null {
  if (!cap) return 'not advertised';
  if (cap.executor === 'claude' && cap.status !== 'ready') return 'Claude Code · ' + (cap.status ?? 'not ready');
  if (cap.executor === 'ollama' && cap.ollama?.status !== 'ready') return 'Ollama · ' + (cap.ollama?.status ?? 'profile unavailable');
  return null;
}

/** Visible reason why a queued order is not dispatched now, or null. */
export function dispatchWait(job: QueuedJob, agent: AgentView): string | null {
  if (job.status !== 'queued' || job.cancel_requested) return null;
  const retained = job.launched ? ' The stored launch ID is retained and replayed when the route is eligible again. No second process is started.' : '';
  if (!agent.enabled) return 'The assigned agent is disabled. The order waits until it is enabled again.' + retained;
  if (!agent.online) return 'Waiting for a heartbeat from the assigned agent.' + retained;
  if (job.executor === 'shell') return null;
  if (agent.matrix === null) return job.executor === 'codex' ? null
    : 'The assigned agent does not report executor capabilities. Update the agent.';
  if (job.approval_changed && !job.launched)
    return 'Provider approval changed. The next dispatch refuses this order with an audited reason. No other route is chosen.';
  if (!agent.matrix.length) return 'The agent currently advertises no executor route. The order waits and resumes when ' +
    label(job) + ' is advertised again. Nothing was reserved or started.' + retained;
  const cap = agent.matrix.find(c => c.executor === job.executor && c.provider === job.provider);
  const state = routeState(cap);
  if (cap && !state && !cap.roles.includes(job.job_type)) return dispatchLoss(job, label(job) + ' no longer offers ' + job.job_type, retained);
  if (cap && !state && job.job_type === 'VALIDATE' && cap.validate_version !== 1)
    return dispatchLoss(job, label(job) + ' lacks VALIDATE executor contract v1', retained);
  if (!state) return null;
  return dispatchLoss(job, 'Route ' + label(job) + ' · ' + state, retained);
}

function dispatchLoss(job: QueuedJob, reason: string, retained: string) {
  if (job.launched) return reason + '.' + retained;
  return job.bound ? reason + '. The next dispatch refuses this order with an audited reason. No other route is chosen.'
    : reason + '. The order waits until the route is advertised again.';
}
