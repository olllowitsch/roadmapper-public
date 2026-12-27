-- Preserve all existing lifecycle and evidence predicates. Only their AI vs.
-- shell discriminator changes in these constraints.
ALTER TABLE public.jobs DROP CONSTRAINT jobs_executor_check;
-- The start protocol is chosen at enqueue. Existing jobs keep their delivery
-- protocol and their exact authorized snapshot, whatever its format version.
ALTER TABLE public.jobs ADD COLUMN executor_contract_version integer;
DO $$
DECLARE c record;
BEGIN
  FOR c IN SELECT conname, pg_get_constraintdef(oid) AS rule
      FROM pg_constraint WHERE conrelid='public.jobs'::regclass AND contype='c'
        AND pg_get_constraintdef(oid) LIKE '%''codex''::text%'
  LOOP
    EXECUTE format('ALTER TABLE public.jobs DROP CONSTRAINT %I, ADD CONSTRAINT %I %s',
      c.conname, c.conname, replace(replace(c.rule,
        'executor = ''codex''::text', 'executor <> ''shell''::text'),
        'executor <> ''codex''::text', 'executor = ''shell''::text'));
  END LOOP;
END $$;

-- Extend the pre-start state without relaxing the process-exit predicates.
DO $$
DECLARE rule text;
BEGIN
  SELECT pg_get_constraintdef(oid) INTO STRICT rule FROM pg_constraint
    WHERE conrelid='public.jobs'::regclass AND conname='jobs_execution_state';
  EXECUTE format('ALTER TABLE public.jobs DROP CONSTRAINT jobs_execution_state, ADD CONSTRAINT jobs_execution_state %s',
    replace(rule, '''codex_profile_conflict''::text', '''codex_profile_conflict''::text, ''codex_model_unavailable''::text'));
END $$;

-- Provider constraints can fail before HELPER start as well.
ALTER TABLE public.jobs DROP CONSTRAINT jobs_failure_check,
  ADD CONSTRAINT jobs_failure_check CHECK (
    failure IN ('workspace_unavailable','sandbox_start_failed','execution_interrupted')
    OR (executor <> 'shell' AND failure IN ('codex_protocol_error','codex_profile_unsupported',
      'codex_profile_external_tools','codex_profile_conflict'))
    OR (executor <> 'shell' AND job_type IN ('CODE','REVIEW') AND managed_execution
      AND launch_id IS NOT NULL AND failure='codex_model_unavailable'
      AND (ai_profile ? 'escalation' OR definition_snapshot ? 'milestone_review_order') IS TRUE)
    OR (resume_session_id IS NOT NULL AND failure='codex_session_unavailable')
  ),
  ADD CONSTRAINT jobs_executor_check CHECK (
    executor ~ '^[a-z][a-z0-9_-]{0,31}$' AND (
      (executor IN ('shell','codex') AND NOT coalesce(ai_profile ?| ARRAY['executor','provider'],false)
        AND ai_profile->>'version' IS DISTINCT FROM '2')
      OR (executor <> 'shell' AND ai_profile->>'executor'=executor AND ai_profile->'version'='2'::jsonb
        AND ((executor='codex' AND ai_profile->'provider'='null'::jsonb)
          OR ai_profile->>'provider' ~ '^[a-z][a-z0-9_-]{0,31}$')
        AND ai_profile->'model' IS NOT DISTINCT FROM coalesce(to_jsonb(model),'null'::jsonb)
        AND ai_profile->'reasoning_effort' IS NOT DISTINCT FROM coalesce(to_jsonb(reasoning_effort),'null'::jsonb))
    ) IS TRUE
  ),
  ADD CONSTRAINT jobs_executor_contract_check CHECK (
    (executor_contract_version IS NULL AND (executor='shell' OR
      (executor='codex' AND ai_profile->>'provider' IS NULL)))
    OR (executor_contract_version IS NOT DISTINCT FROM 1 AND executor<>'shell'
      AND (execution_id IS NULL OR managed_execution)
      AND (ai_profile->'version' IN ('1'::jsonb,'2'::jsonb)
        AND ai_profile->'model' IS NOT DISTINCT FROM coalesce(to_jsonb(model),'null'::jsonb)
        AND ai_profile->'reasoning_effort' IS NOT DISTINCT FROM coalesce(to_jsonb(reasoning_effort),'null'::jsonb)) IS TRUE)
  );

CREATE FUNCTION public.keep_executor_binding() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.executor, NEW.job_type, NEW.executor_contract_version)
     IS DISTINCT FROM (OLD.executor, OLD.job_type, OLD.executor_contract_version)
     OR ((OLD.executor_contract_version IS NOT NULL OR OLD.ai_profile->>'version'='2') AND
         (NEW.project_id, NEW.checkpoint_revision_id, NEW.workspace_id, NEW.working_directory,
          NEW.git_operation_id, NEW.parent_job_id) IS DISTINCT FROM
         (OLD.project_id, OLD.checkpoint_revision_id, OLD.workspace_id, OLD.working_directory,
          OLD.git_operation_id, OLD.parent_job_id)) THEN
    RAISE EXCEPTION 'Immutable executor binding';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER keep_executor_binding BEFORE UPDATE OF executor,job_type,project_id,
  checkpoint_revision_id,workspace_id,working_directory,git_operation_id,parent_job_id,executor_contract_version ON public.jobs
  FOR EACH ROW EXECUTE FUNCTION public.keep_executor_binding();

CREATE OR REPLACE FUNCTION public.reset_agent_catalog() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.model_catalog := NULL;
  NEW.catalog_at := NULL;
  NEW.executors := '[]'::jsonb;
  RETURN NEW;
END $$;
