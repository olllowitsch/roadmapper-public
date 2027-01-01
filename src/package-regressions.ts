import { resultBytes } from './prompt-limits.js';
import { testRuntimes } from './test-requirements.js';
import type { CheckpointPlan } from './checkpoint-plans.js';
import { z } from 'zod';

// The containing document owns the byte budget. Preserve submitted evidence.
export const packageText = z.string().min(1).refine(value =>
  !!value.trim() && !value.includes('\0') && value.isWellFormed());

// Only test for blank input. The original bytes plus a single LF are hashed
// by the common manager, including indentation and final whitespace.
export const packageScript = z.string().refine(value =>
  value.trim().length > 0 && value.isWellFormed() && !value.includes('\0') && Buffer.byteLength(value) < resultBytes);

export const packageRegression = z.strictObject({
  test_runtimes: testRuntimes, work_package_id: z.string(), criterion_id: z.string(),
  action: packageText, expected_result: packageText, evidence: packageText,
});

export type PackageRegression = z.infer<typeof packageRegression> & {
  id: string; version: 1; reason: string; review_job_id: string; candidate: string;
};

export type PackageReviewPlan = {
  package_ids: string[];
  core_plan?: { plan_hash: string; core_tests: CheckpointPlan['core_tests']; source?: 'released_definition' };
  milestone?: { plan_hash: string; core_tests: CheckpointPlan['core_tests'] };
  regressions: PackageRegression[];
  // M150.100: additional REVIEW checks that disproved a criterion earlier.
  carried_tests?: import('./self-check.js').CarriedTest[];
};
