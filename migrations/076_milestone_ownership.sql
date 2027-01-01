-- Schema 75 runs keep their original Git operation, checkout and wire identity.
-- Reserve a new operation first and verify the reciprocal run link at commit.
ALTER TABLE public.milestone_runs ADD UNIQUE (id,project_id,operation_id);
ALTER TABLE public.git_operations
  ALTER COLUMN revision_id DROP NOT NULL,
  ADD COLUMN milestone_run_id uuid UNIQUE,
  ADD CONSTRAINT git_owner CHECK (num_nonnulls(revision_id,milestone_run_id)=1),
  ADD CONSTRAINT git_run_fk FOREIGN KEY (milestone_run_id,project_id,id)
    REFERENCES public.milestone_runs(id,project_id,operation_id) DEFERRABLE INITIALLY DEFERRED;
CREATE TRIGGER immutable_git_owner BEFORE UPDATE OF revision_id,milestone_run_id ON public.git_operations
  FOR EACH ROW WHEN ((OLD.revision_id,OLD.milestone_run_id) IS DISTINCT FROM (NEW.revision_id,NEW.milestone_run_id))
  EXECUTE FUNCTION public.protect_milestone_history();

CREATE FUNCTION public.check_milestone_operation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.plan->>'id' IS DISTINCT FROM NEW.id::text OR NOT EXISTS (
    SELECT FROM public.git_operations g JOIN public.milestones m ON m.project_id=g.project_id
      JOIN public.project_versions v ON v.project_id=g.project_id
    WHERE g.id=NEW.operation_id AND g.milestone_run_id=NEW.id AND g.project_id=NEW.project_id
      AND m.id=NEW.milestone_id AND v.id=NEW.version_id
  ) THEN RAISE EXCEPTION 'Invalid milestone Git operation' USING ERRCODE='check_violation'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER check_milestone_operation BEFORE INSERT ON public.milestone_runs
  FOR EACH ROW EXECUTE FUNCTION public.check_milestone_operation();

-- Existing non-milestone contracts and revision-bound orders remain unchanged.
-- The old composite parent FK alone would not check rows with a null revision.
ALTER TABLE public.jobs
  ALTER COLUMN checkpoint_revision_id DROP NOT NULL,
  ADD CONSTRAINT jobs_owner CHECK (checkpoint_revision_id IS NOT NULL OR milestone_run_id IS NOT NULL),
  ADD CONSTRAINT jobs_run_fk FOREIGN KEY (milestone_run_id,project_id,git_operation_id)
    REFERENCES public.milestone_runs(id,project_id,operation_id),
  ADD UNIQUE (id,milestone_run_id),
  ADD CONSTRAINT jobs_run_parent_fk FOREIGN KEY (parent_job_id,milestone_run_id)
    REFERENCES public.jobs(id,milestone_run_id);
ALTER TABLE public.milestone_attempts ADD CONSTRAINT attempts_run_job_fk
  FOREIGN KEY (job_id,run_id) REFERENCES public.jobs(id,milestone_run_id);
CREATE TRIGGER immutable_job_run BEFORE UPDATE OF milestone_run_id ON public.jobs
  FOR EACH ROW WHEN (OLD.milestone_run_id IS DISTINCT FROM NEW.milestone_run_id)
  EXECUTE FUNCTION public.protect_milestone_history();

DO $$
DECLARE old_rule text;
BEGIN
  SELECT pg_get_expr(conbin,conrelid) INTO STRICT old_rule FROM pg_constraint
    WHERE conrelid='public.jobs'::regclass AND conname='jobs_validate_contract';
  EXECUTE format($rule$
    ALTER TABLE public.jobs DROP CONSTRAINT jobs_validate_contract,
    ADD CONSTRAINT jobs_validate_contract CHECK (CASE WHEN checkpoint_revision_id IS NOT NULL THEN (%s)
    ELSE (job_type IN ('CODE','REVIEW','VALIDATE') AND milestone_run_id IS NOT NULL
      AND definition_snapshot->'milestone_plan'->>'id'=milestone_run_id::text
      AND NOT definition_snapshot ?| ARRAY['id','code_revision','revision']
      AND definition_snapshot->'session_binding'->>'mode'='job' AND resume_session_id IS NULL
      AND executor_contract_version=1 AND assignment_text IS NULL AND context_snapshot='[]'::jsonb
      AND (job_type='CODE' OR (definition_snapshot->'session_binding'->>'ref' IS NOT NULL
        AND definition_snapshot->>'expected_candidate' ~ '^([a-f0-9]{40}:[a-f0-9]{40}|[a-f0-9]{64}:[a-f0-9]{64})$'))
      AND (job_type<>'VALIDATE' OR (executor='codex' AND codex_profile='restricted'
        AND review_binding IS NULL AND auto_review IS NULL
        AND model IS NULL AND reasoning_effort IS NULL AND ai_profile->'provider'='null'::jsonb
        AND (status<>'completed' OR (session_id IS NOT NULL AND result IS NOT NULL))))) IS TRUE END)
  $rule$,old_rule);
END $$;

CREATE FUNCTION public.check_milestone_job() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.milestone_run_id IS NULL THEN
    IF EXISTS (SELECT FROM public.git_operations WHERE id=NEW.git_operation_id AND milestone_run_id IS NOT NULL)
    THEN RAISE EXCEPTION 'Missing milestone job owner' USING ERRCODE='check_violation'; END IF;
    RETURN NEW;
  END IF;
  IF NOT EXISTS (
    SELECT FROM public.milestone_runs r JOIN public.git_operations g ON g.id=r.operation_id
    WHERE r.id=NEW.milestone_run_id AND r.project_id=NEW.project_id AND g.id=NEW.git_operation_id
      AND g.revision_id IS NOT DISTINCT FROM NEW.checkpoint_revision_id
      AND g.workspace_id=NEW.workspace_id AND g.agent_id=NEW.assigned_agent_id
      AND NEW.working_directory=g.workspace_directory||'/roadmapper-'||coalesce(g.milestone_run_id,g.revision_id)
      AND r.plan=NEW.definition_snapshot->'milestone_plan'
      AND g.base_commit=CASE WHEN NEW.job_type='CODE' THEN NEW.definition_snapshot->>'code_base'
                             ELSE NEW.definition_snapshot->>'base' END
  ) OR (NEW.parent_job_id IS NOT NULL AND NOT EXISTS (
    SELECT FROM public.jobs WHERE id=NEW.parent_job_id AND milestone_run_id=NEW.milestone_run_id
      AND job_type='CODE' AND parent_job_id IS NULL
  )) THEN RAISE EXCEPTION 'Invalid milestone job binding' USING ERRCODE='check_violation'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER check_milestone_job BEFORE INSERT OR UPDATE OF assigned_agent_id ON public.jobs
  FOR EACH ROW EXECUTE FUNCTION public.check_milestone_job();

ALTER TABLE public.isolated_test_jobs
  ALTER COLUMN revision_id DROP NOT NULL,
  ADD COLUMN milestone_run_id uuid,
  ADD CHECK (num_nonnulls(revision_id,milestone_run_id)=1),
  ADD FOREIGN KEY (job_id,milestone_run_id) REFERENCES public.jobs(id,milestone_run_id);
CREATE TRIGGER immutable_test_run BEFORE UPDATE OF milestone_run_id ON public.isolated_test_jobs
  FOR EACH ROW WHEN (OLD.milestone_run_id IS DISTINCT FROM NEW.milestone_run_id)
  EXECUTE FUNCTION public.protect_milestone_history();

-- A null run on a legacy test snapshot bypasses the composite run FK.
-- Only revision-owned jobs can use that representation.
CREATE FUNCTION public.check_test_owner() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT FROM public.jobs j WHERE j.id=NEW.job_id AND j.workspace_id=NEW.workspace_id
    AND j.checkpoint_revision_id IS NOT DISTINCT FROM NEW.revision_id)
  THEN RAISE EXCEPTION 'Invalid isolated test owner' USING ERRCODE='check_violation'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER check_test_owner BEFORE INSERT ON public.isolated_test_jobs
  FOR EACH ROW EXECUTE FUNCTION public.check_test_owner();
