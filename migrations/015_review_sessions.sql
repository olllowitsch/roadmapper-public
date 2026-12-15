ALTER TABLE public.jobs
    ADD COLUMN resume_session_id uuid CHECK (
        resume_session_id IS NULL OR (job_type = 'CODE' AND parent_job_id IS NOT NULL AND executor = 'codex')
    ),
    DROP CONSTRAINT jobs_codex_metadata,
    ADD CONSTRAINT jobs_codex_metadata CHECK (
        (executor = 'codex' AND job_type IN ('HELPER', 'CODE', 'REVIEW') AND context_snapshot IS NOT NULL)
        OR (executor = 'shell' AND model IS NULL AND reasoning_effort IS NULL
            AND context_snapshot IS NULL AND session_id IS NULL AND result IS NULL)
    ),
    DROP CONSTRAINT jobs_code_metadata,
    ADD CONSTRAINT jobs_code_metadata CHECK (
        (job_type IN ('CODE', 'REVIEW') AND executor = 'codex' AND git_operation_id IS NOT NULL
            AND definition_snapshot IS NOT NULL AND (execution_id IS NULL OR managed_execution)
            AND parent_job_id IS DISTINCT FROM id AND (job_type = 'CODE' OR parent_job_id IS NULL))
        OR (git_operation_id IS NULL AND definition_snapshot IS NULL AND parent_job_id IS NULL
            AND (job_type NOT IN ('CODE', 'REVIEW') OR executor = 'shell'))
    ),
    DROP CONSTRAINT jobs_failure_check,
    ADD CONSTRAINT jobs_failure_check CHECK (
        failure IN ('workspace_unavailable', 'sandbox_start_failed')
        OR (executor = 'codex' AND failure = 'codex_protocol_error')
        OR (resume_session_id IS NOT NULL AND failure = 'codex_session_unavailable')
    ),
    DROP CONSTRAINT jobs_execution_state,
    ADD CONSTRAINT jobs_execution_state CHECK (
        (status IN ('queued', 'running') AND finished_at IS NULL AND failure IS NULL AND exit_code IS NULL
            AND stdout IS NULL AND stderr IS NULL AND stdout_truncated IS NULL AND stderr_truncated IS NULL)
        OR
        (status IN ('completed', 'failed') AND finished_at IS NOT NULL
            AND stdout IS NOT NULL AND stderr IS NOT NULL AND stdout_truncated IS NOT NULL AND stderr_truncated IS NOT NULL
            AND ((status = 'completed' AND exit_code IS NOT DISTINCT FROM 0 AND started_at IS NOT NULL AND failure IS NULL)
              OR (status = 'failed' AND (
                   (exit_code IS NOT NULL AND exit_code <> 0 AND started_at IS NOT NULL AND (failure IS NULL OR failure = 'codex_session_unavailable'))
                OR (exit_code IS NOT DISTINCT FROM 0 AND started_at IS NOT NULL AND failure IS NOT NULL
                    AND failure IN ('codex_protocol_error', 'codex_session_unavailable'))
                OR (exit_code IS NULL AND started_at IS NULL AND failure IS NOT NULL
                    AND failure IN ('workspace_unavailable', 'sandbox_start_failed'))
              ))))
        OR status = 'cancelled'
    );

CREATE FUNCTION public.keep_job_resume_session() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.resume_session_id IS DISTINCT FROM NEW.resume_session_id THEN
        RAISE EXCEPTION 'Source session is immutable';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER keep_job_resume_session BEFORE UPDATE OF resume_session_id ON public.jobs
FOR EACH ROW EXECUTE FUNCTION public.keep_job_resume_session();
