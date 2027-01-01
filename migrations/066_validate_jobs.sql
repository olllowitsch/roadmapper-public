-- Keep the existing AI lifecycle and immutable snapshot triggers. Only the
-- three common role lists and the restricted profile gain a fourth role.
ALTER TABLE public.jobs
  ADD COLUMN validation_rejection jsonb CHECK (validation_rejection IS NULL OR
    (job_type='VALIDATE' AND status='cancelled' AND result IS NULL)),
  ADD COLUMN validation_evidence jsonb CHECK (validation_evidence IS NULL OR
    (job_type='VALIDATE' AND status='completed' AND jsonb_typeof(validation_evidence)='array')),
  DROP CONSTRAINT jobs_job_type_check,
  ADD CONSTRAINT jobs_job_type_check CHECK (job_type IN ('HELPER','CODE','REVIEW','VALIDATE')),
  DROP CONSTRAINT jobs_managed_execution,
  ADD CONSTRAINT jobs_managed_execution CHECK (NOT managed_execution OR execution_id IS NOT NULL),
  DROP CONSTRAINT jobs_codex_metadata,
  ADD CONSTRAINT jobs_codex_metadata CHECK (
    (executor <> 'shell' AND context_snapshot IS NOT NULL)
    OR (executor='shell' AND model IS NULL AND reasoning_effort IS NULL
      AND context_snapshot IS NULL AND session_id IS NULL AND result IS NULL)),
  DROP CONSTRAINT jobs_code_metadata,
  ADD CONSTRAINT jobs_code_metadata CHECK (
    (job_type IN ('CODE','REVIEW','VALIDATE') AND executor <> 'shell' AND git_operation_id IS NOT NULL
      AND definition_snapshot IS NOT NULL AND (execution_id IS NULL OR managed_execution)
      AND parent_job_id IS DISTINCT FROM id AND (job_type='CODE' OR parent_job_id IS NULL))
    OR (git_operation_id IS NULL AND definition_snapshot IS NULL AND parent_job_id IS NULL
      AND (job_type='HELPER' OR executor='shell'))),
  ADD CONSTRAINT jobs_validate_contract CHECK (job_type <> 'VALIDATE' OR (
    executor='codex' AND executor_contract_version=1 AND codex_profile='restricted'
    AND model IS NULL AND reasoning_effort IS NULL AND ai_profile->'provider'='null'::jsonb
    AND review_binding IS NULL AND auto_review IS NULL
    AND resume_session_id IS NULL AND context_snapshot='[]'::jsonb AND assignment_text IS NULL
    AND definition_snapshot @> '{"version":1,"job_type":"VALIDATE","session_binding":{"mode":"job"}}'
    AND definition_snapshot->>'revision'=checkpoint_revision_id::text
    AND definition_snapshot->'form'->>'id' IS NOT NULL
    AND (definition_snapshot->'form'->>'version') ~ '^[1-9][0-9]*$'
    AND jsonb_typeof(definition_snapshot->'form'->'version')='number'
    AND (definition_snapshot->'form') - ARRAY['id','version']='{}'::jsonb
    AND (definition_snapshot->'session_binding') - ARRAY['mode','ref']='{}'::jsonb
    AND definition_snapshot->'session_binding'->>'ref' IS NOT NULL
    AND definition_snapshot->>'expected_candidate' ~ '^([a-f0-9]{40}:[a-f0-9]{40}|[a-f0-9]{64}:[a-f0-9]{64})$'
    AND jsonb_array_length(definition_snapshot->'criteria') > 0
    AND definition_snapshot - ARRAY['version','job_type','revision','base','form','expected_candidate','session_binding','criteria']='{}'::jsonb
    AND (status <> 'completed' OR (session_id IS NOT NULL AND result IS NOT NULL))
  ) IS TRUE);

-- Preserve the existing profile branches verbatim.
DO $$
DECLARE rule text;
BEGIN
  SELECT pg_get_expr(conbin,conrelid) INTO STRICT rule FROM pg_constraint
    WHERE conrelid='public.jobs'::regclass AND conname='jobs_codex_profile_check';
  EXECUTE format('ALTER TABLE public.jobs DROP CONSTRAINT jobs_codex_profile_check,
    ADD CONSTRAINT jobs_codex_profile_check CHECK ((%s) OR (job_type=''VALIDATE'' AND codex_profile=''restricted''))',rule);
END $$;

DROP INDEX public.jobs_project_development_reservation;
CREATE UNIQUE INDEX jobs_project_development_reservation ON public.jobs (project_id)
  WHERE job_type IN ('CODE','REVIEW','VALIDATE') AND execution_id IS NOT NULL AND status IN ('queued','running');
