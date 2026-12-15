ALTER TABLE public.jobs
    ADD COLUMN model text CHECK (model ~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$'),
    ADD COLUMN reasoning_effort text CHECK (reasoning_effort IN ('none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra')),
    ADD COLUMN context_snapshot jsonb CHECK (jsonb_typeof(context_snapshot) = 'array'),
    ADD COLUMN session_id uuid,
    ADD COLUMN result text CHECK (octet_length(result) BETWEEN 1 AND 131072),
    ADD CONSTRAINT jobs_codex_metadata CHECK (
        (executor = 'codex' AND job_type = 'HELPER' AND context_snapshot IS NOT NULL)
        OR (executor = 'shell' AND model IS NULL AND reasoning_effort IS NULL
            AND context_snapshot IS NULL AND session_id IS NULL AND result IS NULL)
    ),
    ADD CONSTRAINT jobs_codex_result CHECK (
        (session_id IS NULL OR (started_at IS NOT NULL AND status IN ('completed', 'failed')))
        AND (result IS NULL OR (status = 'completed' AND session_id IS NOT NULL))
        AND (executor <> 'codex' OR status <> 'completed' OR result IS NOT NULL)
    ),
    DROP CONSTRAINT jobs_failure_check,
    ADD CONSTRAINT jobs_failure_check CHECK (
        failure IN ('workspace_unavailable', 'sandbox_start_failed')
        OR (executor = 'codex' AND failure = 'codex_protocol_error')
    ),
    DROP CONSTRAINT jobs_check6,
    ADD CONSTRAINT jobs_execution_state CHECK (
        (status IN ('queued', 'running') AND finished_at IS NULL AND failure IS NULL AND exit_code IS NULL
            AND stdout IS NULL AND stderr IS NULL AND stdout_truncated IS NULL AND stderr_truncated IS NULL)
        OR
        (status IN ('completed', 'failed') AND finished_at IS NOT NULL
            AND stdout IS NOT NULL AND stderr IS NOT NULL AND stdout_truncated IS NOT NULL AND stderr_truncated IS NOT NULL
            AND ((status = 'completed' AND exit_code IS NOT DISTINCT FROM 0 AND started_at IS NOT NULL AND failure IS NULL)
              OR (status = 'failed' AND (
                   (exit_code IS NOT NULL AND exit_code <> 0 AND started_at IS NOT NULL AND failure IS NULL)
                OR (exit_code IS NOT DISTINCT FROM 0 AND started_at IS NOT NULL AND failure IS NOT DISTINCT FROM 'codex_protocol_error')
                OR (exit_code IS NULL AND started_at IS NULL AND failure IS NOT NULL
                    AND failure IN ('workspace_unavailable', 'sandbox_start_failed'))
              ))))
        OR status = 'cancelled'
    );

CREATE FUNCTION public.keep_job_context_snapshot() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.context_snapshot IS DISTINCT FROM NEW.context_snapshot THEN
        RAISE EXCEPTION 'Job context snapshot is immutable';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER keep_job_context_snapshot BEFORE UPDATE OF context_snapshot ON public.jobs
FOR EACH ROW EXECUTE FUNCTION public.keep_job_context_snapshot();
