-- Agent observation before Codex and the exact M60.10 inspection queued on completion.
ALTER TABLE public.jobs ADD COLUMN review_binding jsonb
    CHECK (review_binding IS NULL OR (job_type = 'REVIEW' AND jsonb_typeof(review_binding) = 'object'));
