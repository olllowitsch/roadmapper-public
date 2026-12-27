-- NULL deliberately leaves every existing release and CODE job unarmed.
ALTER TABLE public.git_operations ADD COLUMN auto_code jsonb
    CHECK (auto_code IS NULL OR (replaces_operation_id IS NULL AND
        auto_code->>'binding' ~ '^[0-9a-f]{64}$' AND
        auto_code->>'state' IN ('armed','queued','blocked') AND
        (auto_code->>'state' <> 'queued' OR auto_code ? 'job_id')) IS TRUE);

ALTER TABLE public.jobs ADD COLUMN auto_review jsonb
    CHECK (auto_review IS NULL OR (job_type = 'CODE' AND git_operation_id IS NOT NULL AND
        auto_review->>'binding' ~ '^[0-9a-f]{64}$' AND
        auto_review->>'state' IN ('armed','checking','queued','blocked') AND
        (auto_review->>'state' NOT IN ('checking','queued') OR auto_review ?& ARRAY['check','attempt']) AND
        (auto_review->>'state' <> 'queued' OR auto_review ? 'job_id')) IS TRUE);

-- A report can only belong to one CODE, even after its REVIEW has started.
CREATE UNIQUE INDEX one_review_source_per_check ON public.jobs
    (git_operation_id, (auto_review->>'attempt')) WHERE auto_review ? 'attempt';
