-- Existing jobs have no decision authority. One source REVIEW owns at most one retry.
ALTER TABLE public.projects ADD COLUMN automatic_code_retries bigint NOT NULL DEFAULT 0
    CHECK (automatic_code_retries BETWEEN 0 AND 9007199254740991);
ALTER TABLE public.jobs ADD COLUMN retry_decision jsonb
    CHECK (retry_decision IS NULL OR (job_type='REVIEW' AND executor='codex'
        AND retry_decision ? 'binding' AND retry_decision->>'state' IN
        ('armed','paused','checking','queued','stopped','accepted')
        AND (retry_decision ? 'child') = (retry_decision->>'state'='queued')) IS TRUE);
CREATE UNIQUE INDEX one_retry_origin ON public.jobs ((retry_decision->>'child'))
    WHERE retry_decision ? 'child';
