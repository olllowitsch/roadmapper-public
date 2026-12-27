DROP INDEX public.jobs_code_parent_per_revision;

CREATE UNIQUE INDEX jobs_code_parent_per_revision ON public.jobs (checkpoint_revision_id)
    WHERE job_type = 'CODE' AND git_operation_id IS NOT NULL AND parent_job_id IS NULL
      AND NOT (definition_snapshot ? 'package_execution');

CREATE UNIQUE INDEX jobs_code_primary_per_package
    ON public.jobs (checkpoint_revision_id, (definition_snapshot->'package_execution'->>'id'))
    WHERE job_type = 'CODE' AND parent_job_id IS NULL AND definition_snapshot ? 'package_execution';

ALTER TABLE public.jobs ADD CONSTRAINT jobs_code_package_shape CHECK (
    NOT (definition_snapshot ? 'package_execution') OR (
      job_type = 'CODE' AND git_operation_id IS NOT NULL AND
      COALESCE(definition_snapshot->'package_execution'->>'id' ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$', false)
    )
);

-- Keep the existing automatic REVIEW receipt contract for legacy CODE jobs.
ALTER TABLE public.jobs
    DROP CONSTRAINT jobs_check13,
    ADD CONSTRAINT jobs_automatic_code_receipt CHECK (
        auto_review IS NULL OR (job_type = 'CODE' AND git_operation_id IS NOT NULL AND
          auto_review->>'binding' ~ '^[0-9a-f]{64}$' AND
          CASE WHEN definition_snapshot ? 'package_execution' THEN
            auto_review->>'state' IN ('armed','blocked','paused','advanced','finished') AND
            (auto_review->>'state' NOT IN ('paused','advanced','finished') OR
              (auto_review->>'verified' = 'true' AND
                auto_review->>'output_candidate' ~ '^([a-f0-9]{40}:[a-f0-9]{40}|[a-f0-9]{64}:[a-f0-9]{64})$')) AND
            (auto_review->>'state' <> 'advanced' OR auto_review ? 'job_id')
          ELSE
            auto_review->>'state' IN ('armed','checking','queued','blocked') AND
            (auto_review->>'state' NOT IN ('checking','queued') OR auto_review ?& ARRAY['check','attempt']) AND
            (auto_review->>'state' <> 'queued' OR auto_review ? 'job_id')
          END) IS TRUE
    );
