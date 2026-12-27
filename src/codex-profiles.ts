import type { Client } from 'pg';
import { ProjectError } from './projects.js';

export type ReviewProfile = 'restricted' | 'isolated-tests' | 'development-review' | 'administrative-review';
export type CodexProfile = ReviewProfile | 'development' | 'development-db';

export function readCodexProfile(value: unknown, kind: 'REVIEW'): ReviewProfile;
export function readCodexProfile(value: unknown, kind: 'CODE' | 'REVIEW'): CodexProfile;
export function readCodexProfile(value: unknown, kind: 'CODE' | 'REVIEW'): CodexProfile {
  if (value === 'restricted' || value === 'isolated-tests') return value;
  if (kind === 'CODE' && (value === 'development' || value === 'development-db')) return value;
  if (kind === 'REVIEW' && (value === 'development-review' || value === 'administrative-review')) return value;
  const choices = kind === 'CODE' ? 'restricted, isolated-tests, development or development-db' : 'restricted, isolated-tests, development-review or administrative-review';
  throw new ProjectError(400, `Unknown ${kind} execution profile. Use ${choices}.`);
}

// The persisted profile is a request for capability. There is no isolated test
// executor in the job protocol, so this status cannot indicate a run or a pass.
export function isolatedTestStatus(job: {
  job_type: string; executor: string; codex_profile?: string | null;
}): 'blocked_unsupported' | null {
  return job.executor !== 'shell' && (job.job_type === 'CODE' || job.job_type === 'REVIEW') &&
    job.codex_profile === 'isolated-tests' ? 'blocked_unsupported' : null;
}

export async function hasCodexProfiles(client: Client): Promise<boolean> {
  const { rows } = await client.query(
    'SELECT 1 FROM public.schema_migrations WHERE version = 22 AND name = $1', ['022_codex_profiles.sql']);
  return rows.length !== 0;
}

export async function hasDevelopmentProfile(client: Client): Promise<boolean> {
  const { rows } = await client.query(
    'SELECT 1 FROM public.schema_migrations WHERE version = 26 AND name = $1', ['026_development_profile.sql']);
  return rows.length !== 0;
}
