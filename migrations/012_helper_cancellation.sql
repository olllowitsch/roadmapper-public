ALTER TABLE public.jobs
    ADD COLUMN cancel_requested_at timestamptz,
    ADD COLUMN managed_execution boolean NOT NULL DEFAULT false,
    ADD COLUMN launch_id text CHECK (launch_id ~ '^[A-Z2-7]{26,64}$'),
    ADD CHECK (NOT managed_execution OR (execution_id IS NOT NULL AND job_type = 'HELPER')),
    ADD CHECK (launch_id IS NULL OR managed_execution),
    DROP CONSTRAINT jobs_codex_result,
    ADD CONSTRAINT jobs_codex_result CHECK (
        (session_id IS NULL OR (started_at IS NOT NULL AND status IN ('completed', 'failed', 'cancelled')))
        AND (result IS NULL OR (status IN ('completed', 'cancelled') AND session_id IS NOT NULL))
        AND (executor <> 'codex' OR status <> 'completed' OR result IS NOT NULL)
    );
