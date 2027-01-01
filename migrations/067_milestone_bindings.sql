-- Each completed seal is a new fact. Older jobs retain their original reference.
CREATE TABLE public.milestone_form_candidates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id uuid NOT NULL REFERENCES public.development_runs(id),
  form_id uuid NOT NULL REFERENCES public.milestone_acceptance_forms(id),
  operation_id uuid NOT NULL REFERENCES public.development_run_operations(operation_id),
  candidate text NOT NULL,
  chain jsonb NOT NULL CHECK (jsonb_array_length(chain)>0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (run_id, form_id, operation_id, candidate)
);
CREATE INDEX milestone_form_candidates_current ON public.milestone_form_candidates(run_id,created_at DESC);
CREATE TRIGGER preserve_form_candidate BEFORE UPDATE OR DELETE ON public.milestone_form_candidates
  FOR EACH ROW EXECUTE FUNCTION public.preserve_milestone_acceptance_form();

-- One observation per criterion and a separate sequence of optional findings.
-- The job binds the execution, session, receipt array and immutable definition.
CREATE TABLE public.validation_observations (
  job_id uuid NOT NULL REFERENCES public.jobs(id),
  kind text NOT NULL CHECK (kind IN ('criterion','finding')),
  position integer NOT NULL CHECK (position>0),
  observation jsonb NOT NULL CHECK (jsonb_typeof(observation)='object' AND
    NOT observation ? 'target' AND (kind='criterion')=(observation ? 'element_id')),
  PRIMARY KEY (job_id,kind,position)
);
REVOKE ALL ON public.milestone_form_candidates, public.validation_observations FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname='roadmapper-web') THEN
    GRANT SELECT, INSERT ON public.milestone_form_candidates, public.validation_observations TO "roadmapper-web";
  END IF;
END $$;

ALTER TABLE public.jobs DROP CONSTRAINT jobs_validate_contract,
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
    AND definition_snapshot - ARRAY['version','job_type','revision','base','form','expected_candidate','session_binding','criteria','acceptance_form','private_candidate','binding_id']='{}'::jsonb
    AND (NOT definition_snapshot ?| ARRAY['acceptance_form','private_candidate','binding_id'] OR (
      definition_snapshot->>'binding_id' IS NOT NULL AND definition_snapshot->'private_candidate'->>'run' IS NOT NULL
      AND definition_snapshot->'acceptance_form' @> (definition_snapshot->'form')
      AND definition_snapshot->'acceptance_form'->>'run'=definition_snapshot->'private_candidate'->>'run'))
    AND (status <> 'completed' OR (session_id IS NOT NULL AND result IS NOT NULL))
  ) IS TRUE);
