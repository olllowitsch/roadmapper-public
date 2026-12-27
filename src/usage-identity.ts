import type { TurnEvidence } from './turn-evidence.js';
import type { parseStartResolution } from './ai-profiles.js';

type BoundResolution = ReturnType<typeof parseStartResolution> & { execution_id: string };

export function usageIdentity(execution: string | null, resolved: BoundResolution | null, observed: TurnEvidence | null) {
  const identity = (evidence: 'observed' | 'resolved' | 'mixed' | 'partial' | 'unknown',
    model?: string, reasoning_effort?: string) =>
    ({ evidence, model: model ?? null, reasoning_effort: reasoning_effort ?? null });
  if (execution && observed?.execution_id === execution && observed.samples.length) {
    const models = new Set(observed.samples.flatMap(sample => sample.model ?? []));
    const efforts = new Set(observed.samples.flatMap(sample => sample.reasoning_effort ?? []));
    if (models.size > 1 || efforts.size > 1) return identity('mixed');
    const pair = observed.samples.find(sample => sample.model && sample.reasoning_effort);
    if (pair && observed.status === 'observed' && !observed.incomplete &&
        observed.samples.length === observed.turns) return identity('observed', pair.model, pair.reasoning_effort);
    // A partial observation may describe a pair in one turn, or just one field.
    // Never combine fields from different turns or backfill from start resolution.
    const sample = pair ?? observed.samples[0];
    return identity('partial', sample.model, sample.reasoning_effort);
  }
  if (execution && resolved?.execution_id === execution) {
    const model = 'value' in resolved.model ? resolved.model.value : undefined;
    const effort = 'value' in resolved.reasoning_effort ? resolved.reasoning_effort.value : undefined;
    if (model || effort) return identity(model && effort ? 'resolved' : 'partial', model, effort);
  }
  return identity('unknown');
}
