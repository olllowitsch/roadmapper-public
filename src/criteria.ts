import type { Client } from 'pg';
// Read-only decoding of historical acceptance records.
type Decision = { criterion: string; operator: 'operator'; session: string; at: string };
type Snapshot = { revision: string; hash: string; head: string; tree: string; target: string };
type Evidence = { job: string; attempt: number };
type Audit = Snapshot & {
  check: number; at: string; review?: Evidence; decision?: Decision;
  verdicts: Record<string, string>; automatic: boolean;
};
export type CriteriaState = {
  history: Audit[];
  snapshot?: Snapshot;
  review?: Evidence;
  manual?: string[];
  pending?: Decision;
  verdicts?: Record<string, string>;
  verified?: number;
  automatic?: boolean;
  review_blocked?: true;
  changed?: boolean;
  stopped?: boolean;
};

export async function hasCriteria(client: Client) {
  return !!(await client.query('SELECT 1 FROM public.schema_migrations WHERE version=30')).rowCount;
}
