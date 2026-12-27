import type { CheckpointPlan } from './checkpoint-plans.js';
import { z } from 'zod';

export const packageText = (length: number) => z.string().trim().min(1).max(length)
  .refine(value => !value.includes('\0') && value.isWellFormed());

export const packageRegression = z.strictObject({
  work_package_id: z.string(), criterion_id: z.string(),
  action: packageText(1500), expected_result: packageText(1000), evidence: packageText(1500),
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
