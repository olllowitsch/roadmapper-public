ALTER TABLE public.workspaces
    DROP CONSTRAINT workspaces_review_profile_check,
    ADD CONSTRAINT workspaces_review_profile_check
        CHECK (review_profile IN ('restricted', 'isolated-tests', 'development-review'));

ALTER TABLE public.jobs
    DROP CONSTRAINT jobs_codex_profile_check,
    ADD CONSTRAINT jobs_codex_profile_check CHECK (
        codex_profile IS NULL OR (executor = 'codex' AND (
            (codex_profile IN ('restricted', 'isolated-tests') AND job_type IN ('CODE', 'REVIEW'))
            OR (codex_profile = 'development' AND job_type = 'CODE' AND
                (resume_session_id IS NULL OR (definition_snapshot->'session_binding'->>'mode'
                    IN ('checkpoint','milestone','product_version','project')) IS TRUE))
            OR (codex_profile = 'development-review' AND job_type = 'REVIEW'
                AND (definition_snapshot->>'review_environment' = '1') IS TRUE)
        ))
    );
