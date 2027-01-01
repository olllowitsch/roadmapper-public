// M160.60 F1: one frozen UTF-8 assignment per job.
//
// Preview, persistence, pull, spool and the CLI stdin carry the same bytes.
// The assignment is composed once, before the preview hash, and stored in
// jobs.assignment_text. Dispatch-only evidence (candidate, runtime bindings,
// output format) travels separately in definition_snapshot and never changes
// the frozen text. assignment_sha256 is the SHA-256 of its UTF-8 bytes.
import { createHash } from 'node:crypto';

export const definitionHeader = 'Checkpoint definition (JSON):\n';
export const contextHeader = 'Selected project context (JSON document array):\n';
export const taskHeader = 'Task:\n';

/**
 * Prompt field of a coherent order on the wire. The agent requires a
 * non-empty prompt, but only uses it for Shell and orders without
 * assignment_text. Sending the stored prompt a second time would double an
 * escape-heavy order (F3) without delivering anything new.
 */
export const coherentWirePrompt = 'Follow the frozen assignment_text. Its SHA-256 is assignment_sha256.';

export const assignmentDigest = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

/** HELPER task text exactly as agent/executor_workflow.go composes it from prompt and context_snapshot. */
export function helperAssignment(context: unknown, prompt: string) {
  return contextHeader + JSON.stringify(context) + '\n\n' + taskHeader + prompt;
}

/** Manual CODE and REVIEW assignment: definition, selected context and the operator instruction. */
export function manualAssignment(definition: unknown, context: unknown, prompt: string) {
  return definitionHeader + JSON.stringify(definition) + '\n\n' + helperAssignment(context, prompt);
}

// PostgreSQL jsonb returns object keys sorted by byte length, then bytewise.
// Use the same total order so an approval snapshot read back from jsonb and
// the in-memory original render identical bytes.
function keyOrder(a: string, b: string) {
  const x = Buffer.from(a, 'utf8'), y = Buffer.from(b, 'utf8');
  return x.length - y.length || Buffer.compare(x, y);
}

/** Compact JSON with deterministic key order, independent of insertion order. */
export function canonicalJson(value: unknown): string {
  if (value !== null && typeof value === 'object' && typeof (value as { toJSON?: unknown }).toJSON === 'function')
    return canonicalJson((value as { toJSON(): unknown }).toJSON());
  if (value === null || typeof value !== 'object') {
    const text = JSON.stringify(value);
    return text === undefined ? 'null' : text;
  }
  if (Array.isArray(value)) return '[' + value.map(item =>
    item === undefined || typeof item === 'function' || typeof item === 'symbol' ? 'null' : canonicalJson(item)).join(',') + ']';
  const entries = Object.entries(value).filter(([, item]) =>
    item !== undefined && typeof item !== 'function' && typeof item !== 'symbol').sort(([a], [b]) => keyOrder(a, b));
  return '{' + entries.map(([key, item]) => JSON.stringify(key) + ':' + canonicalJson(item)).join(',') + '}';
}

/**
 * Frozen Milestone REVIEW assignment. It depends only on the frozen order and
 * its snapshot hash, so the initial and every repeat REVIEW deliver the same
 * bytes. Candidate, findings and repeat evidence of each attempt are bound
 * separately as dispatch evidence.
 */
export function milestoneAssignment(order: { instructions: string }, hash: string) {
  return 'Frozen Milestone REVIEW order (canonical JSON, snapshot SHA-256 ' + hash + '):\n' +
    canonicalJson(order) + '\n\n' + taskHeader + order.instructions;
}

// Fields of definition_snapshot sent next to a coherent assignment. The
// assignment already contains the full definition and context. These carry
// the dispatch-time candidate, runtime bindings and output format only.
const dispatchKeys = ['package_execution', 'code_tests', 'review_tests', 'review_environment', 'review_base', 'code_base', 'code_revision',
  'source_review', 'expected_candidate', 'review_snapshot', 'review_format', 'assignment_sha256',
  'milestone_review_candidate', 'acceptance_exports', 'untrusted_checkpoint_review_findings', 'milestone_repeat'] as const;

export function dispatchDefinition(definition: Record<string, unknown>) {
  const dispatch: Record<string, unknown> = Object.fromEntries(dispatchKeys.map(key => [key, definition[key]]));
  // The frozen order itself is in the assignment. Keep its run and hash binding.
  const frozen = definition.milestone_review_order as { run?: unknown; hash?: unknown } | undefined;
  if (frozen && typeof frozen === 'object') dispatch.milestone_review_order = { run: frozen.run, hash: frozen.hash };
  return dispatch;
}

/** True when the stored text still matches the fingerprint bound at approval. */
export function intactAssignment(text: unknown, digest: unknown) {
  return typeof text === 'string' && typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest) &&
    assignmentDigest(text) === digest;
}
