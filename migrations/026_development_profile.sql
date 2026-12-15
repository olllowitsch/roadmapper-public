ALTER TABLE public.workspaces
    DROP CONSTRAINT workspaces_code_profile_check,
    ADD CONSTRAINT workspaces_code_profile_check CHECK (code_profile IN ('restricted', 'isolated-tests', 'development'));

-- Migration 022 added this multi-column check without an explicit name.
ALTER TABLE public.jobs
    DROP CONSTRAINT jobs_check10,
    ADD CONSTRAINT jobs_codex_profile_check CHECK (
        codex_profile IS NULL OR (executor = 'codex' AND (
            (codex_profile IN ('restricted', 'isolated-tests') AND job_type IN ('CODE', 'REVIEW'))
            OR (codex_profile = 'development' AND job_type = 'CODE' AND resume_session_id IS NULL)
        ))
    );
