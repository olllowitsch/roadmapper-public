ALTER TABLE public.jobs
    DROP CONSTRAINT jobs_resume_session_id_check,
    DROP CONSTRAINT jobs_codex_profile_check,
    ADD CONSTRAINT jobs_resume_session_id_check CHECK (resume_session_id IS NULL OR
        (executor = 'codex' AND ((job_type = 'CODE' AND parent_job_id IS NOT NULL)
         OR ((definition_snapshot->'session_binding'->>'source_job' IS NOT NULL AND (
           (job_type = 'CODE' AND definition_snapshot->'session_binding'->>'source_revision' IS NOT NULL
             AND definition_snapshot->'session_binding'->>'mode' IN ('milestone','product_version','project'))
           OR (job_type = 'REVIEW' AND definition_snapshot->>'review_environment' = '1'
               AND definition_snapshot->'session_binding'->>'mode' IN ('checkpoint','milestone','product_version','project'))
         )) IS TRUE)))),
    ADD CONSTRAINT jobs_codex_profile_check CHECK (
        codex_profile IS NULL OR (executor = 'codex' AND (
            (codex_profile IN ('restricted', 'isolated-tests') AND job_type IN ('CODE', 'REVIEW'))
            OR (codex_profile = 'development' AND job_type = 'CODE' AND
                (resume_session_id IS NULL OR (definition_snapshot->'session_binding'->>'mode'
                    IN ('checkpoint','milestone','product_version','project')) IS TRUE))
        ))
    );
