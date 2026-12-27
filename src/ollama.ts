import { createHash } from 'node:crypto';
import { z } from 'zod';
import { codexEffort, codexModel } from './codex-identity.js';

export const ollamaBlocker = z.enum(['approval_required', 'private_home_required', 'cli_missing', 'cli_mismatch',
  'sandbox_unavailable', 'endpoint_unavailable', 'host_unverified', 'cloud_blocked', 'model_unavailable', 'version_unsupported',
  'ram_low', 'disk_low', 'resource_limit', 'out_of_memory', 'context_insufficient', 'tools_missing', 'busy', 'invalid_response', 'transport_timeout', 'reasoning_unsupported']);

export const ollamaFailure = z.union([ollamaBlocker, z.enum(['inference_timeout', 'sse_idle_timeout'])]);

const bytes = z.int().nonnegative();
// The order of these fields is the canonical Go ollamaProfile encoding.
// Reparse database JSONB before hashing because it reorders object keys.
const profile = z.strictObject({
  location: z.enum(['local', 'remote']), host_id: z.string().regex(/^(?!sk-)[a-z][a-z0-9_-]{0,31}$/),
  loopback_port: z.int().min(1).max(65535),
  model: codexModel.refine(m => /^[a-z0-9][a-z0-9._-]*:[a-z0-9][a-z0-9._-]*$/.test(m) && !m.includes('cloud')),
  digest: z.string().regex(/^[a-f0-9]{64}$/), context: z.int().min(65536).max(1048576),
  min_free_ram: bytes.positive(), min_free_disk: bytes.positive(), max_loaded_bytes: bytes.positive(), max_vram_bytes: bytes,
  model_and_data_approved: z.literal(true), private_no_cloud: z.literal(true),
  inference_header_timeout_seconds: z.int().min(1).max(1800).optional(),
  inference_sse_idle_timeout_seconds: z.int().min(1).max(2400).optional(),
  default_reasoning_effort: codexEffort.optional(),
}).refine(p => p.max_vram_bytes <= p.max_loaded_bytes);

export const ollamaReading = z.strictObject({
  status: z.union([z.literal('ready'), ollamaBlocker]), profile: profile.optional(),
  version: z.string().regex(/^[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}(?:[-+][0-9A-Za-z.-]{1,32})?$/).optional(),
  tools: z.boolean(), vision: z.boolean(), loaded_bytes: bytes, vram_bytes: bytes,
}).refine(r => r.status !== 'ready' || !!r.profile && !!r.version && r.tools && r.loaded_bytes > 0 &&
  r.loaded_bytes <= r.profile.max_loaded_bytes && r.vram_bytes <= Math.min(r.profile.max_vram_bytes, r.loaded_bytes));

export function ollamaProvider(p: z.infer<typeof profile>) {
  return p.location + '-' + createHash('sha256').update(JSON.stringify(p)).digest('hex').slice(0, 24);
}
