-- An approval is a staged successor only. Neither the released revision nor
-- the frozen run, form or job definitions are updated by this operation.
CREATE TABLE public.plan_phase_approvals (
    revision_id uuid PRIMARY KEY REFERENCES public.checkpoint_revisions(id),
    run_id uuid NOT NULL REFERENCES public.development_runs(id),
    source_job uuid NOT NULL REFERENCES public.jobs(id),
    approved_by uuid NOT NULL, -- audit identity outlives operator logout
    approved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    preview_hash text NOT NULL CHECK (preview_hash ~ '^[0-9a-f]{64}$'),
    document jsonb NOT NULL CHECK (jsonb_typeof(document) = 'object')
);

CREATE FUNCTION public.preserve_plan_phase_approval() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    RAISE EXCEPTION 'Plan phase approvals are immutable' USING ERRCODE = 'check_violation';
END $$;
CREATE TRIGGER preserve_plan_phase_approval BEFORE UPDATE OR DELETE ON public.plan_phase_approvals
    FOR EACH ROW EXECUTE FUNCTION public.preserve_plan_phase_approval();

REVOKE ALL ON public.plan_phase_approvals FROM PUBLIC;
DO $$
BEGIN
    IF EXISTS (SELECT FROM pg_roles WHERE rolname='roadmapper-web') THEN
        GRANT SELECT, INSERT ON public.plan_phase_approvals TO "roadmapper-web";
    END IF;
END $$;
