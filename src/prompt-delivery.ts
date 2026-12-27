import type { Client } from 'pg';
import { matrixFor, route } from './executors.js';
import type { ContextWindow } from './prompt-limits.js';

/** Migration 061 raises the prompt column from 8 KiB to the M160.50 limit. */
export async function hasLargePrompts(client: Client) {
  return !!(await client.query('SELECT 1 FROM public.schema_migrations WHERE version=61')).rowCount;
}

const unknown = (source: string): ContextWindow => ({ status: 'unknown', tokens: null, source });

// Only provider evidence counts: the verified Ollama profile, or the context
// window that Codex reported for the same agent, route and model. Claude Code
// and unknown routes stay unknown. Nothing here is a binding limit except the
// Ollama profile, which the agent enforces.
export async function contextWindow(client: Client, agent: string,
  selection: { executor?: string; provider?: string | null; model: string | null }): Promise<ContextWindow> {
  const { executor, provider } = route(selection);
  if (executor === 'ollama') {
    const cap = (await matrixFor(client, agent)).find(c => c.executor === 'ollama' && c.provider === provider);
    const profile = cap?.ollama?.status === 'ready' ? cap.ollama.profile : undefined;
    return profile && profile.model === selection.model
      ? { status: 'known', tokens: profile.context, enforced: true,
          source: 'Ollama profile num_ctx, verified by the agent against the loaded model' }
      : unknown('The Ollama profile context is currently unavailable.');
  }
  if (!selection.model) return unknown('CLI default model. Its context window is not reported before start.');
  const { rows: [row] } = await client.query<{ id: string; tokens: number; at: string | null }>(
    `SELECT j.id, (to_jsonb(j)->'session_context'->>'window')::float8 AS tokens, to_jsonb(j)->'session_context'->>'at' AS at
     FROM public.jobs j WHERE j.assigned_agent_id=$1 AND j.executor=$2 AND j.model=$4
       AND coalesce(to_jsonb(j)->'ai_profile'->>'provider','')=coalesce($3::text,'')
       AND jsonb_typeof(to_jsonb(j)->'session_context'->'window')='number'
     ORDER BY to_jsonb(j)->'session_context'->>'at' DESC NULLS LAST, j.created_at DESC LIMIT 1`,
    [agent, executor, provider, selection.model]);
  if (row && Number.isSafeInteger(row.tokens) && row.tokens > 0) return { status: 'observed', tokens: row.tokens,
    observed_at: row.at, job: row.id,
    source: `model_context_window reported by ${executor === 'codex' ? 'Codex' : executor} for ${selection.model} in an earlier job on this agent` };
  return unknown(`No context window reported for ${selection.model} on this agent. The provider limit is unknown.`);
}

/** Last reported context occupancy of a resumed session, if any. */
export async function sessionTokens(client: Client, agent: string, session: string | null) {
  if (!session) return null;
  const { rows: [row] } = await client.query<{ last: number | null }>(
    `SELECT (to_jsonb(j)->'session_context'->>'last')::float8 AS last FROM public.jobs j
     WHERE j.assigned_agent_id=$1 AND j.session_id=$2 AND jsonb_typeof(to_jsonb(j)->'session_context'->'last')='number'
     ORDER BY to_jsonb(j)->'session_context'->>'at' DESC NULLS LAST LIMIT 1`, [agent, session]);
  return row && Number.isSafeInteger(row.last) ? row.last : null;
}
