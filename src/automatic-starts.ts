import type { Client } from 'pg';
import { createHash } from 'node:crypto';
export async function hasAutomaticSchema(client: Client) {
  return Boolean((await client.query('SELECT 1 FROM public.schema_migrations WHERE version=32')).rowCount);
}

type Assignment = {
  role_profiles?: unknown[]; definition_snapshot: Record<string, unknown>; code_profile: string | null; review_profile: string | null;
};

export function startBinding(proof: Assignment, review: boolean) {
  // PostgreSQL returns the definition as canonical jsonb in both reads.
  // Preserve the digest of historical orders without explicit routing.
  const approval = proof.role_profiles?.[2];
  const roles = proof.role_profiles?.slice(review ? 1 : 0, approval ? 3 : 2) ?? [];
  const bound = approval || roles.some(value => value && typeof value === 'object' && 'executor' in value);
  return createHash('sha256').update(JSON.stringify([
    proof.definition_snapshot, review ? null : proof.code_profile, proof.review_profile, ...(bound ? [roles] : []),
  ])).digest('hex');
}
