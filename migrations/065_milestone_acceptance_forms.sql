-- The head is the largest version in this scope. It is current only while
-- its binding matches the live definitions, revisions and plans.
CREATE TABLE public.milestone_acceptance_forms (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    project_id uuid NOT NULL REFERENCES public.projects(id),
    milestone_id uuid NOT NULL REFERENCES public.milestones(id),
    product_version_id uuid NOT NULL REFERENCES public.project_versions(id),
    version integer NOT NULL CHECK (version > 0),
    document jsonb NOT NULL CHECK (jsonb_typeof(document) = 'object'
        AND (document->>'schema_version' = '1') IS TRUE),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (project_id, milestone_id, product_version_id, version)
);

ALTER TABLE public.development_runs ADD COLUMN acceptance_form_id uuid
    REFERENCES public.milestone_acceptance_forms(id);

CREATE FUNCTION public.preserve_milestone_acceptance_form() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    RAISE EXCEPTION 'Milestone acceptance forms are immutable' USING ERRCODE = 'check_violation';
END $$;
CREATE TRIGGER preserve_milestone_acceptance_form BEFORE UPDATE OR DELETE
    ON public.milestone_acceptance_forms FOR EACH ROW
    EXECUTE FUNCTION public.preserve_milestone_acceptance_form();

REVOKE ALL ON public.milestone_acceptance_forms FROM PUBLIC;
DO $$
BEGIN
    IF EXISTS (SELECT FROM pg_roles WHERE rolname='roadmapper-web') THEN
        GRANT SELECT, INSERT ON public.milestone_acceptance_forms TO "roadmapper-web";
    END IF;
END $$;
