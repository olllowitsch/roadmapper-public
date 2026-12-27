ALTER TABLE public.jobs ADD COLUMN session_context jsonb
    CHECK (session_context IS NULL OR (executor='codex' AND job_type IN ('CODE','REVIEW')
        AND jsonb_typeof(session_context)='object'));
