ALTER TABLE public.workspaces
    DROP CONSTRAINT workspaces_review_profile_check,
    ADD CONSTRAINT workspaces_review_profile_check
        CHECK (review_profile IN ('restricted', 'isolated-tests', 'development-review', 'administrative-review'));

ALTER TABLE public.workspaces
    DROP CONSTRAINT workspaces_code_profile_check,
    ADD CONSTRAINT workspaces_code_profile_check
        CHECK (code_profile IN ('restricted', 'isolated-tests', 'development', 'development-db'));

ALTER TABLE public.jobs
    DROP CONSTRAINT jobs_codex_profile_check,
    ADD CONSTRAINT jobs_codex_profile_check CHECK (
        codex_profile IS NULL OR (executor = 'codex' AND (
            (codex_profile IN ('restricted', 'isolated-tests') AND job_type IN ('CODE', 'REVIEW'))
            OR (codex_profile IN ('development', 'development-db') AND job_type = 'CODE' AND
                (resume_session_id IS NULL OR (definition_snapshot->'session_binding'->>'mode'
                    IN ('checkpoint','milestone','product_version','project')) IS TRUE))
            OR (codex_profile IN ('development-review', 'administrative-review') AND job_type = 'REVIEW'
                AND (definition_snapshot->>'review_environment' = '1') IS TRUE)
        ))
    );

ALTER TABLE public.agents ADD COLUMN administrative_test_capability boolean NOT NULL DEFAULT false;
