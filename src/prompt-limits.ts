// Technical size limits for AI and HELPER orders (M160.50).
//
// These values protect HTTP, PostgreSQL, the agent spool and process memory.
// They are not model context windows, token budgets or quota. A model context
// window is only reported when a provider or a verified local profile states
// it, see deliveryEstimate(). All byte values count UTF-8 or JSON-encoded bytes.
const KiB = 1024;
const MiB = 1024 * KiB;
// jobs.result (011), agent/codex.go and all structured model results.
export const resultBytes = 128 * KiB;
export function documentIssue(path: string, value: string, limit = resultBytes) {
  const size = Buffer.byteLength(value);
  if (size > limit) return `${path} has ${size} UTF-8 bytes, maximum ${limit} bytes.`;
}

/** Prompt column limit before migration 061 and for agents without accept_large_prompt. */
export const legacyPromptBytes = 8 * KiB;
/** Operator prompt, HELPER prompt or shell script and the combined task text (schema 061). */
export const promptBytes = 256 * KiB;
/** Operator context of a released package correction before migration 061. */
export const legacyPackageNoteBytes = 4800;
/** JSON snapshot of the explicitly selected project context documents. */
export const contextSnapshotBytes = 512 * KiB;
/** Frozen assignment text in UTF-8 bytes, as agent/jobs.go checks len(AssignmentText) (M160.60). */
export const assignmentBytes = 1 * MiB;
/** Agent pull reply and spool order.json (agent/jobs.go maxCodeOrder). */
export const agentOrderBytes = 2 * MiB;
/** Reserve for the pull envelope: cancellations, Git operation and storage paths. */
export const envelopeReserveBytes = 256 * KiB;
/** Largest job order the server sends, including dispatch metadata. */
export const orderBytes = agentOrderBytes - envelopeReserveBytes;
/** Pull reply limit of older agents for orders without a revision worktree (HELPER). */
export const legacyHelperReplyBytes = 256 * KiB;
/**
 * JSON may encode one UTF-8 byte of a prompt as six bytes (\u0001 etc.), and
 * clients may escape every non-ASCII character. The HTTP body therefore has to
 * hold six times the UTF-8 prompt maximum, or the documented UTF-8 contract
 * would fail at the proxy for escape-heavy input (M160.60 F3).
 */
export const jsonEscapeFactor = 6;
/** Remaining job request fields: title, IDs, selections and JSON framing. */
export const jobRequestReserveBytes = 64 * KiB;
/** HTTP body for job preview and start (server and nginx template): 1,638,400 bytes = 1600k. */
export const jobRequestBytes = jsonEscapeFactor * promptBytes + jobRequestReserveBytes;
/** Frozen Milestone REVIEW order with all checkpoint definitions. */
export const milestoneOrderBytes = 1 * MiB;
/** Milestone REVIEW definition snapshot including candidate and untrusted evidence. */
export const milestoneDefinitionBytes = 1536 * KiB;
/** Fixed sandbox, profile and REVIEW-format instructions the agent prepends. */
export const agentInstructionReserveBytes = 8 * KiB;
/** Ollama route: the agent blocks when input bytes + this reserve exceed num_ctx. */
export const ollamaReserveTokens = 4096;
/** Warn from this share of a reported context window. */
export const contextWarningShare = 0.5;

export const utf8Bytes = (text: string) => Buffer.byteLength(text, 'utf8');
export const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value) ?? '', 'utf8');

const grouped = (value: number) => value.toLocaleString('en-US');
export function sizeLabel(bytes: number) {
  if (bytes >= MiB && bytes % (MiB / 4) === 0) return grouped(bytes) + ' bytes (' + bytes / MiB + ' MiB)';
  if (bytes >= KiB && bytes % KiB === 0) return grouped(bytes) + ' bytes (' + bytes / KiB + ' KiB)';
  return grouped(bytes) + ' bytes';
}

/** Concrete diagnostic for an oversized value. Nothing is shortened or split. */
export function oversize(label: string, bytes: number, limit: number, unit = 'UTF-8') {
  return `${label} has ${grouped(bytes)} bytes ${unit}. The technical maximum is ${sizeLabel(limit)}. ` +
    'Nothing was shortened or split. Reduce the content or choose a narrower scope.';
}

/** Returns an issue for text that is empty, malformed or larger than the limit. */
export function textIssue(value: unknown, limit: number, label: string): string | undefined {
  if (typeof value !== 'string' || !value.trim() || !value.isWellFormed() || value.includes('\0'))
    return 'Enter a ' + label + ' within the size limit.';
  const bytes = utf8Bytes(value);
  if (bytes > limit) return oversize(label[0].toUpperCase() + label.slice(1), bytes, limit);
}

export type ContextWindow =
  | { status: 'known'; tokens: number; source: string; enforced: boolean }
  | { status: 'observed'; tokens: number; source: string; observed_at: string | null; job: string | null }
  | { status: 'unknown'; tokens: null; source: string }
  | { status: 'not_applicable'; tokens: null; source: string };

export type DeliveryInput = {
  /** Text Roadmapper delivers to the CLI before the agent's fixed instructions. */
  text: string;
  /** JSON order transmitted to the agent, without pull envelope. */
  order: unknown;
  window: ContextWindow;
  /** Observed context occupancy of a resumed session, if reported. */
  sessionTokens?: number | null;
  resumed?: boolean;
};

// Token counts are not computed with the provider tokenizer. Typical prose,
// code and JSON need about 3–4 UTF-8 bytes per token. Both bounds are labeled
// as an estimate and include the fixed agent instruction reserve.
export function estimateTokens(bytes: number) {
  const total = bytes + agentInstructionReserveBytes;
  return { low: Math.ceil(total / 4), high: Math.ceil(total / 3), exact: false as const,
    method: 'UTF-8 bytes ÷ 4 … ÷ 3 incl. ' + agentInstructionReserveBytes / KiB + ' KiB agent instructions; not a tokenizer count' };
}

// Three independent sizes, each against its own limit (M160.60 F3):
// - request: the encoded HTTP body of preview/start (jobRequestBytes, server and nginx),
// - order: the serialized agent order (orderBytes, agent pull and spool),
// - provider input: the UTF-8 assignment the CLI receives after the agent's
//   instructions (assignmentBytes), and for Ollama the same text JSON-encoded
//   as the relay carries it (relay_bytes against num_ctx).
export function deliveryEstimate(input: DeliveryInput) {
  const bytes = utf8Bytes(input.text);
  const relay = jsonBytes(input.text);
  const order = jsonBytes(input.order);
  const tokens = estimateTokens(bytes);
  const session = input.sessionTokens ?? null;
  const warnings: string[] = [];
  let level: 'ok' | 'warning' | 'may_exceed' | 'exceeds' | 'unknown' = 'unknown';
  let share: { low: number; high: number } | null = null;
  const window = input.window;
  if (window.tokens) {
    const low = tokens.low + (session ?? 0), high = tokens.high + (session ?? 0);
    share = { low: Math.round(low / window.tokens * 1000) / 10, high: Math.round(high / window.tokens * 1000) / 10 };
    level = low > window.tokens ? 'exceeds' : high > window.tokens ? 'may_exceed'
      : high >= window.tokens * contextWarningShare ? 'warning' : 'ok';
    const label = window.status === 'known' ? 'known' : 'last reported';
    if (level === 'exceeds') warnings.push(`The estimated prompt exceeds the ${label} model context of ${grouped(window.tokens)} tokens.`);
    else if (level === 'may_exceed') warnings.push(`The estimated prompt may exceed the ${label} model context of ${grouped(window.tokens)} tokens.`);
    else if (level === 'warning') warnings.push(`The estimated prompt uses up to ${share.high} % of the ${label} model context. Little room remains for files, tool output and answers.`);
  } else if (window.status === 'unknown') {
    warnings.push('Model context capacity unknown. Only the technical transport maximum applies.');
  }
  if (window.status === 'known' && window.enforced &&
      relay + agentInstructionReserveBytes + ollamaReserveTokens > window.tokens)
    warnings.push('Before starting the CLI the agent compares its instructions and this assignment, JSON-encoded as the relay carries them, plus a 4,096 reserve against num_ctx. It may refuse this order with context_insufficient.');
  if (input.resumed && session === null) warnings.push('The resumed session has no reported context occupancy. Its prior history is not included in the estimate.');
  if (order > orderBytes * 0.9) warnings.push(`The agent order uses ${grouped(order)} of ${grouped(orderBytes)} transport bytes.`);
  return {
    version: 1 as const,
    bytes, characters: [...input.text].length, order_bytes: order, relay_bytes: relay,
    limits: { prompt_bytes: promptBytes, context_snapshot_bytes: contextSnapshotBytes, assignment_bytes: assignmentBytes,
      order_bytes: orderBytes, request_bytes: jobRequestBytes },
    tokens, session_tokens: session, model_context: window, share_percent: share, level, warnings,
  };
}
export type DeliveryEstimate = ReturnType<typeof deliveryEstimate>;

/**
 * Mirrors the agent's Ollama budget before CLI spawn. The agent compares its
 * fixed instructions plus the assignment, JSON-encoded as the Responses relay
 * carries them, plus 4096 against num_ctx. Only the assignment is known here,
 * so this refuses exactly the orders the agent would certainly refuse.
 * relayBytes is jsonBytes(assignment text) (deliveryEstimate().relay_bytes).
 */
export function ollamaContextIssue(relayBytes: number, context: number) {
  if (relayBytes + ollamaReserveTokens > context) return `The Ollama provider input has ${grouped(relayBytes)} bytes as JSON-encoded relay text. ` +
    `With the agent's reserve of ${grouped(ollamaReserveTokens)} it exceeds the verified Ollama context of ${grouped(context)} tokens (context_insufficient). ` +
    'Nothing was shortened or split. Choose a model profile with a larger context or a narrower assignment.';
}

/** The frozen assignment is bounded in UTF-8 bytes, as the agent checks it. */
export function assignmentIssue(text: string, label = 'The rendered assignment') {
  const bytes = utf8Bytes(text);
  if (bytes > assignmentBytes) return oversize(label, bytes, assignmentBytes);
}

/**
 * Delivery check at reservation time. Older agents accept 8 KiB prompts and
 * 256 KiB HELPER replies, current agents the order maximum.
 */
export function transportIssue(order: { prompt?: unknown }, acceptLarge: boolean, helper: boolean) {
  const size = jsonBytes(order);
  const prompt = typeof order.prompt === 'string' ? utf8Bytes(order.prompt) : 0;
  if (!acceptLarge && prompt > legacyPromptBytes)
    return `This agent accepts prompts up to ${sizeLabel(legacyPromptBytes)}. The prompt has ${grouped(prompt)} bytes UTF-8. ` +
      'Update the agent to deliver it unchanged. Nothing was shortened or split.';
  if (!acceptLarge && helper && size > legacyHelperReplyBytes - 16 * KiB)
    return `This agent accepts HELPER orders up to ${sizeLabel(legacyHelperReplyBytes)}. The order has ${grouped(size)} bytes JSON. ` +
      'Update the agent to deliver it unchanged. Nothing was shortened or split.';
  if (size > orderBytes) return oversize('The job order', size, orderBytes, 'JSON');
}
