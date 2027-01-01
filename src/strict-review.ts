import { createPublicKey, verify } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const candidate = z.string().regex(/^(?:[a-f0-9]{40}:[a-f0-9]{40}|[a-f0-9]{64}:[a-f0-9]{64})$/);
const bindingFields = {
  agent: z.uuid(), job: z.uuid(), execution: z.uuid(), revision: z.uuid(),
  definition: digest, candidate,
};
const binding = z.discriminatedUnion('version', [
  z.strictObject({ ...bindingFields, version: z.literal(1) }),
  z.strictObject({ ...bindingFields, version: z.literal(2), base: candidate, source: z.enum(['base', 'candidate']) }),
]);
const profile = z.strictObject({
  uid: z.number().int().positive(), no_new_privs: z.literal(true), capabilities_empty: z.literal(true),
  interfaces: z.tuple([z.literal('lo')]), read_only: z.literal(true),
});
const receipt = z.strictObject({
  binding, profile: profile.optional(), invocation: z.string().regex(/^[a-f0-9]{32}$/), harness: digest,
  state: z.enum(['pass', 'fail', 'blocked', 'timeout', 'cancelled']),
  reason: z.string().max(440), go: z.number().int().min(0).max(5), node: z.number().int().min(0).max(512),
  node_expected: z.number().int().min(1).max(512).optional(), node_suite: digest.optional(),
  cases: z.array(z.enum(['pending', 'ready', 'cancel'])).max(3),
  inventory: z.union([digest, z.literal('')]), manifest: z.union([digest, z.literal('')]),
  logs: z.string().regex(/^(?:review-job-[\w-]+\/review-[\w-]+)?$/),
  stages: z.record(z.string().regex(/^[a-z0-9-]{1,32}$/),
    z.strictObject({ exit: z.number().int().min(-255).max(255), sha256: digest, excerpt: z.string().max(384).optional() })),
});
const local = z.enum(['unavailable', 'incomplete', 'timeout', 'cancelled', 'invalid', 'blocked']);
const singleReport = z.union([
  z.strictObject({ state: local, detail: z.string().max(512).optional() }),
  z.strictObject({
    state: z.literal('reported'),
    payload: z.string().max(32_768).regex(/^[a-zA-Z0-9+/]+={0,2}$/),
    signature: z.string().length(88).regex(/^[a-zA-Z0-9+/]+==$/),
  }),
]);
const report = z.union([singleReport, z.strictObject({
  state: z.literal('paired'), observation: candidate, base_identity: candidate,
  base: singleReport, candidate: singleReport,
})]);

export type StrictReviewReport = z.infer<typeof report>;
export type StrictReviewBinding = z.infer<typeof binding>;
type SingleStatus = z.infer<typeof receipt> | { state: z.infer<typeof local> | 'pending'; reason: string };
export type StrictReviewStatus = SingleStatus | {
  state: SingleStatus['state']; reason: string; comparison: { base: SingleStatus; candidate: SingleStatus };
};

// Read the entire marker prefix, never mentions in the criterion body. Keep
// the service roles in sync with requiredStrictReviewRoles in the agent.
export function criterionMarkers({ text }: { text: string }) {
  let personal = false;
  let service: 'M60.250' | 'M60.290' | undefined;
  const token = /\s*(?:[-*+]|\d+[.)]|\[\s*(Deferrable\s+personal|M60\.250|M60\.290)\s*\])/y;
  let match;
  while ((match = token.exec(text))) {
    if (match[1] === 'M60.290') service = 'M60.290';
    else if (match[1] === 'M60.250') service ??= 'M60.250';
    else if (match[1]) personal = true;
  }
  // Only the existing explicit opt-in can make a personal check deferrable.
  // Tolerant parsing above may add obligations, never grant permission.
  const deferrable = personal && !service && /^(?:(?:[-*+]|\d+[.)])\s+)?\[Deferrable personal\] /.test(text);
  return { deferrable, service, conflict: personal && !!service };
}

export const strictCriterion = (item: { text: string }) => !!criterionMarkers(item).service;
export const strictRequested = (snapshot: { criteria?: { text: string }[] } | null | undefined) =>
  snapshot?.criteria?.some(strictCriterion) === true;
export const strictPairRequested = (snapshot: { criteria?: { text: string }[] } | null | undefined) =>
  snapshot?.criteria?.some(item => criterionMarkers(item).service === 'M60.290') === true;

export function parseStrictReview(input: unknown) {
  return input === undefined ? undefined : report.safeParse(input).data ?? { state: 'invalid' as const };
}

const invalid = { state: 'invalid' as const, reason: 'Strict REVIEW attestation is invalid or does not bind to this execution.' };

// strictStatus verifies the signature on arrival. When reading its stored
// result, a PASS still needs the receipts for the roles required by this
// criterion. Optional service runs can have a PASS for just one role.
export const strictIdentitySql = (binding = 'j.review_binding') => `CASE WHEN ${binding} ? 'strict_test' THEN
  jsonb_build_object('job',j.id,'execution',j.execution_id,
  'agent',coalesce(${binding}->'assignment'->>'agent',j.assigned_agent_id::text),
  'revision',j.checkpoint_revision_id,'candidate',${binding}->>'candidate',
  'definition',encode(sha256(convert_to(j.definition_snapshot::text,'UTF8')),'hex'),
  'base',j.definition_snapshot->>'review_base') END AS strict_identity`;

function completePass(data: z.infer<typeof receipt>) {
  const expected = data.node_expected ?? (data.binding.version === 1 ? 18 : undefined);
  return data.state === 'pass' && !!data.profile && !!data.logs && !!data.inventory && !!data.manifest &&
    data.go === 5 && data.cases.join(',') === 'pending,ready,cancel' && data.node === expected &&
    (data.node_expected === undefined) === (data.node_suite === undefined) &&
    data.stages['strict-go']?.exit === 0 && data.stages['strict-node']?.exit === 0 &&
    Object.values(data.stages).every(stage => stage.exit === 0);
}

// A signed verdict by itself does not establish a software failure.
// Signals, timeouts and reserved infrastructure exits are technical outcomes.
function completeFailure(data: z.infer<typeof receipt>) {
  return data.state === 'fail' && !!data.profile && !!data.logs && !!data.inventory && !!data.manifest &&
    (data.binding.version === 1 || data.node_expected !== undefined && data.node_suite !== undefined) &&
    Object.entries(data.stages).some(([name, stage]) =>
      ['offline-install', 'strict-go', 'strict-node'].includes(name) &&
      stage.exit > 0 && stage.exit !== 124 && stage.exit !== 125);
}

export type StrictIdentity = Omit<StrictReviewBinding, 'version'> & { base: string };

export function strictEvidence(markers: ReturnType<typeof criterionMarkers>, status: StrictReviewStatus | undefined,
  identity: StrictIdentity | null) {
  const pair = status && typeof status === 'object' && 'comparison' in status ? status.comparison : undefined;
  const paired = markers.service === 'M60.290';
  const evidence = paired ? status : pair ? pair.candidate : status;
  if (evidence?.state !== 'pass' && evidence?.state !== 'fail') return evidence;
  if (markers.conflict) return { state: 'blocked', reason: 'Personal and service checks require separate criteria.' };
  if (!identity) return invalid;
  const { base, ...common } = identity;
  const candidate = receipt.safeParse(pair ? pair.candidate : status).data;
  if (!candidate || candidate.state !== evidence.state ||
      !(completePass(candidate) || completeFailure(candidate))) return invalid;
  if (!pair) return !paired && isDeepStrictEqual(candidate.binding, { ...common, version: 1 }) ? evidence : invalid;
  const binding = candidate.binding;
  if (binding.version !== 2 || !binding.base.startsWith(base + ':') ||
      !isDeepStrictEqual(binding, { ...common, version: 2, base: binding.base, source: 'candidate' })) return invalid;
  if (paired) {
    const original = receipt.safeParse(pair.base).data;
    if (!original || !completePass(original) || original.invocation === candidate.invocation ||
        !isDeepStrictEqual(original.binding, { ...binding, source: 'base' })) return invalid;
  }
  return evidence;
}

export function strictStatus(input: StrictReviewReport | undefined, expected: StrictReviewBinding): SingleStatus {
  if (input?.state === 'paired') return invalid;
  if (!input || input.state !== 'reported') {
    const state = input?.state ?? 'unavailable';
    return { state, reason: input?.detail ?? {
      unavailable: 'Separate strict REVIEW service or compatible agent unavailable.',
      incomplete: 'Separate strict REVIEW service did not return a complete response.',
      timeout: 'Separate strict REVIEW test timed out.',
      cancelled: 'Separate strict REVIEW test cancelled.',
      invalid: 'Strict REVIEW attestation is malformed.',
      blocked: 'Development REVIEW prerequisites are unavailable.',
    }[state] };
  }
  try {
    const trusted = JSON.parse(process.env.ROADMAP_STRICT_REVIEW_KEYS || '{}')[expected.agent];
    if (!trusted?.key || !digest.safeParse(trusted.harness).success) return invalid;
    const raw = Buffer.from(input.payload, 'base64');
    const key = createPublicKey({ key: Buffer.from(trusted.key, 'base64'), format: 'der', type: 'spki' });
    if (key.asymmetricKeyType !== 'ed25519' || !verify(null, raw, key, Buffer.from(input.signature, 'base64'))) return invalid;
    const data = receipt.safeParse(JSON.parse(raw.toString('utf8'))).data;
    if (!data || data.harness !== trusted.harness || Object.keys(data.stages).length > 32 ||
        !isDeepStrictEqual(data.binding, expected)) return invalid;
    if ((data.node_expected === undefined) !== (data.node_suite === undefined)) return invalid;
    // Only version 1 predates the signed suite definition and used a fixed count.
    const legacyNodeCount = data.binding.version === 1 && data.node_expected === undefined ? 18 : undefined;
    const nodeExpected = data.node_expected ?? legacyNodeCount;
    if (data.state === 'pass' && nodeExpected === undefined) {
      return { ...invalid, reason: 'Version 2 strict REVIEW PASS is missing the signed Node test plan.' };
    }
    if (data.state !== 'pass' && data.node !== 0 && data.node !== legacyNodeCount) return invalid;
    if (data.state === 'pass' && !completePass(data)) return invalid;
    if (data.state === 'fail' && !completeFailure(data)) return invalid;
    return data;
  } catch {
    return invalid;
  }
}

export function strictPairStatus(input: StrictReviewReport | undefined, expected: Omit<StrictReviewBinding, 'version' | 'candidate'>,
  baseCommit: string | null, observed: string | null, planned: string | null, completed: boolean,
  scope: 'both' | 'candidate' | 'attempted' = 'both'): StrictReviewStatus {
  if (input?.state === 'invalid') return invalid;
  if (input?.state !== 'paired') {
    return { state: 'unavailable', reason: 'Separate strict REVIEW service or compatible agent unavailable for both Git trees.' };
  }
  if (!baseCommit || !input.base_identity.startsWith(baseCommit + ':') ||
      input.base_identity.length !== input.observation.length ||
      (planned && planned !== input.observation) || (observed && observed !== input.observation)) return invalid;
  const common = { ...expected, version: 2 as const, base: input.base_identity, candidate: input.observation };
  const base = strictStatus(input.base, { ...common, source: 'base' });
  const candidate = strictStatus(input.candidate, { ...common, source: 'candidate' });
  if ('invocation' in base && 'invocation' in candidate && base.invocation === candidate.invocation) return invalid;
  const attempted = (value: typeof input.base) => value.state !== 'unavailable' || Boolean(value.detail);
  const baseAttempted = attempted(input.base), candidateAttempted = attempted(input.candidate);
  const singleRole = scope === 'candidate' && (candidateAttempted || !baseAttempted) ? 'candidate'
    : scope === 'attempted' && baseAttempted !== candidateAttempted ? (baseAttempted ? 'base' : 'candidate') : undefined;
  const candidateBlocker = base.state === 'unavailable' && ['blocked', 'incomplete', 'invalid', 'timeout', 'cancelled'].includes(candidate.state);
  const selected = singleRole ?? (base.state !== 'pass' && !candidateBlocker ? 'base' : 'candidate');
  const proof = selected === 'base' ? base : candidate;
  const outcome = { state: !singleRole && selected === 'base' && proof.state === 'fail' ? 'blocked' as const : proof.state,
    reason: (selected === 'base' ? 'Base · ' : 'Candidate · ') + proof.reason };
  const confirmed = <T extends { state: SingleStatus['state']; reason: string }>(result: T) =>
    (result.state === 'pass' || result.state === 'fail') && (!completed || !observed)
      ? { state: 'incomplete' as const, reason: 'The REVIEW execution did not confirm the tested candidate. ' + result.reason }
      : result;
  return { ...confirmed(outcome), comparison: { base: confirmed(base), candidate: confirmed(candidate) } };
}
