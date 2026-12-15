ALTER TABLE public.jobs
    DROP CONSTRAINT jobs_failure_check,
    ADD CONSTRAINT jobs_failure_check CHECK (
        failure IN ('workspace_unavailable', 'sandbox_start_failed', 'execution_interrupted')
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
                OR (exit_code IS NULL AND started_at IS NOT NULL AND failure IS NOT DISTINCT FROM 'execution_interrupted'
                    AND managed_execution AND launch_id IS NOT NULL AND live_output AND session_id IS NULL AND result IS NULL)
              ))))
        OR status = 'cancelled'
    );
