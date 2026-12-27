import { z } from 'zod';
import { codexModel, codexEffort } from './codex-identity.js';

const fields = ['model', 'reasoning_effort'] as const;
const maxSamples = 32;
const sample = z.strictObject({
  turn: z.int().positive(),
  model: codexModel.refine(value =>
    !/(?:^|[/:])(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|akia[0-9a-z]{16}$|eyJ[a-z0-9_-]+\.)/i.test(value)).optional(),
  reasoning_effort: codexEffort.optional(),
});
const evidence = z.strictObject({
  version: z.literal(1),
  turns: z.int().nonnegative(),
  incomplete: z.boolean(),
  samples: z.array(sample).max(maxSamples),
});

// Optional identity cannot reject a valid finish report. An invalid shape
// contributes no evidence and none of its contents enter persistent storage.
export function parseTurnEvidence(input: unknown) {
  if (!input || typeof input !== 'object' || !('samples' in input) ||
      !Array.isArray(input.samples) || input.samples.length > maxSamples) return null;
  const parsed = evidence.safeParse(input);
  if (!parsed.success) return null;
  const data = parsed.data;
  if (data.samples.some((entry, index) => entry.turn <= (data.samples[index - 1]?.turn ?? 0) ||
      entry.turn > data.turns || (!entry.model && !entry.reasoning_effort))) return null;
  return { ...data, incomplete: data.incomplete || data.samples.length !== data.turns ||
    data.samples.some(entry => !entry.model || !entry.reasoning_effort) };
}

export function bindTurnEvidence(data: NonNullable<ReturnType<typeof parseTurnEvidence>>, execution: string,
  resolved?: Partial<Record<typeof fields[number], { value?: string }>>) {
  return {
    ...data, execution_id: execution, source: 'cli_turn' as const,
    status: !data.samples.length ? 'unknown' as const : data.incomplete ? 'incomplete' as const : 'observed' as const,
    changes: fields.filter(field => new Set(data.samples.flatMap(entry => entry[field] ?? [])).size > 1),
    differs_from_resolved: fields.filter(field => resolved?.[field]?.value &&
      data.samples.some(entry => entry[field] && entry[field] !== resolved[field]?.value)),
  };
}

export type TurnEvidence = ReturnType<typeof bindTurnEvidence>;
