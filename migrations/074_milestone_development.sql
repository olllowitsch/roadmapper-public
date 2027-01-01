-- Existing jobs and acceptance receipts retain their original identities.
-- One technical revision owns the worktree shared by all entries in the plan.
CREATE TABLE public.milestone_runs (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES public.projects,
  milestone_id uuid NOT NULL REFERENCES public.milestones,
  version_id uuid NOT NULL REFERENCES public.project_versions,
  operation_id uuid NOT NULL UNIQUE REFERENCES public.git_operations,
  plan jsonb NOT NULL CHECK (jsonb_array_length(plan->'checkpoints') > 0),
  stage text NOT NULL CHECK (stage IN ('preparing','code_ready','coding','inspecting',
    'validate_ready','validating','decision','integrating','accepted')),
  auto boolean NOT NULL,
  paused boolean NOT NULL DEFAULT false,
  stopped boolean NOT NULL DEFAULT false,
  detail text,
  generation integer NOT NULL DEFAULT 1,
  candidate text,
  accepted_by uuid,
  expected_base text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (milestone_id, version_id)
);
CREATE UNIQUE INDEX one_milestone_per_project ON public.milestone_runs(project_id) WHERE stage <> 'accepted';

ALTER TABLE public.jobs ADD COLUMN milestone_run_id uuid REFERENCES public.milestone_runs,
  ADD COLUMN observed_candidate text, ADD COLUMN finish_digest text;
CREATE INDEX milestone_jobs ON public.jobs(milestone_run_id,created_at) WHERE milestone_run_id IS NOT NULL;
CREATE UNIQUE INDEX one_regular_milestone_code ON public.jobs(milestone_run_id)
  WHERE milestone_run_id IS NOT NULL AND job_type='CODE' AND parent_job_id IS NULL;
CREATE TABLE public.milestone_attempts (
  job_id uuid PRIMARY KEY REFERENCES public.jobs,
  run_id uuid NOT NULL REFERENCES public.milestone_runs,
  candidate text NOT NULL,
  observations jsonb NOT NULL CHECK (jsonb_typeof(observations)='array'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE FUNCTION public.protect_milestone_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Milestone plans and validation history are immutable';
END $$;
CREATE TRIGGER immutable_plan BEFORE UPDATE OF plan,operation_id,project_id,milestone_id,version_id ON public.milestone_runs
  FOR EACH ROW EXECUTE FUNCTION public.protect_milestone_history();
CREATE TRIGGER immutable_attempt BEFORE UPDATE OR DELETE ON public.milestone_attempts
  FOR EACH ROW EXECUTE FUNCTION public.protect_milestone_history();

-- Preserve schema 73's constraints on every historical validation.
DO $$
DECLARE old_rule text;
BEGIN
  SELECT pg_get_expr(conbin,conrelid) INTO STRICT old_rule FROM pg_constraint
    WHERE conrelid='public.jobs'::regclass AND conname='jobs_validate_contract';
  EXECUTE format($rule$
    ALTER TABLE public.jobs DROP CONSTRAINT jobs_validate_contract,
    ADD CONSTRAINT jobs_validate_contract CHECK (CASE WHEN milestone_run_id IS NULL THEN (%s)
    ELSE (job_type IN ('CODE','REVIEW','VALIDATE') AND definition_snapshot->'milestone_plan'->>'id'=milestone_run_id::text
      AND definition_snapshot->'session_binding'->>'mode'='job' AND resume_session_id IS NULL
      AND (job_type<>'VALIDATE' OR (executor='codex' AND executor_contract_version=1 AND codex_profile='restricted'
        AND review_binding IS NULL AND auto_review IS NULL AND assignment_text IS NULL AND context_snapshot='[]'::jsonb
        AND definition_snapshot->'session_binding'->>'ref' IS NOT NULL
        AND model IS NULL AND reasoning_effort IS NULL AND ai_profile->'provider'='null'::jsonb
        AND definition_snapshot->>'revision'=checkpoint_revision_id::text
        AND definition_snapshot->>'expected_candidate' ~ '^([a-f0-9]{40}:[a-f0-9]{40}|[a-f0-9]{64}:[a-f0-9]{64})$'
        AND (status<>'completed' OR (session_id IS NOT NULL AND result IS NOT NULL))))) IS TRUE END)
  $rule$,old_rule);
END $$;
REVOKE ALL ON public.milestone_runs,public.milestone_attempts FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname='roadmapper-web'
      AND has_table_privilege(oid,'public.jobs','INSERT')) THEN
    GRANT SELECT,INSERT,UPDATE(stage,auto,paused,stopped,detail,generation,candidate,accepted_by,expected_base) ON public.milestone_runs TO "roadmapper-web";
    GRANT SELECT,INSERT ON public.milestone_attempts TO "roadmapper-web";
  END IF;
END $$;
