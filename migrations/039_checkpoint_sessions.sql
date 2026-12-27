ALTER TABLE public.projects ADD COLUMN session_modes jsonb NOT NULL DEFAULT '{}'
    CHECK (jsonb_typeof(session_modes) = 'object');

-- Migration 015 created its multi-column resume check with this generated name.
ALTER TABLE public.jobs
    DROP CONSTRAINT jobs_check6,
    DROP CONSTRAINT jobs_codex_profile_check,
    ADD CONSTRAINT jobs_resume_session_id_check CHECK (resume_session_id IS NULL OR
        (executor = 'codex' AND ((job_type = 'CODE' AND parent_job_id IS NOT NULL)
         OR (job_type = 'REVIEW' AND (definition_snapshot->>'review_environment' = '1'
             AND definition_snapshot->'session_binding'->>'mode' = 'checkpoint'
             AND definition_snapshot->'session_binding'->>'source_job' IS NOT NULL) IS TRUE)))),
    ADD CONSTRAINT jobs_codex_profile_check CHECK (
        codex_profile IS NULL OR (executor = 'codex' AND (
            (codex_profile IN ('restricted', 'isolated-tests') AND job_type IN ('CODE', 'REVIEW'))
            OR (codex_profile = 'development' AND job_type = 'CODE'
                AND (resume_session_id IS NULL OR (definition_snapshot->'session_binding'->>'mode' = 'checkpoint') IS TRUE))
        ))
    );

-- A supervisor can reject a changed binding before a CLI process starts.
ALTER TABLE public.jobs DROP CONSTRAINT jobs_execution_state,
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
                    AND failure IN ('workspace_unavailable', 'sandbox_start_failed', 'codex_session_unavailable', 'codex_profile_unsupported', 'codex_profile_external_tools', 'codex_profile_conflict'))
                OR (exit_code IS NULL AND started_at IS NOT NULL AND failure IS NOT DISTINCT FROM 'execution_interrupted'
                    AND managed_execution AND launch_id IS NOT NULL AND live_output AND session_id IS NULL AND result IS NULL)
              ))))
        OR status = 'cancelled'
    );

-- Two concurrent fresh job reports from the same agent cannot establish the
-- same thread as independent contexts. Historical and resumed rows stay intact.
CREATE UNIQUE INDEX jobs_checkpoint_thread_origin ON public.jobs(assigned_agent_id, session_id)
    WHERE session_id IS NOT NULL AND resume_session_id IS NULL AND definition_snapshot ? 'session_binding';
