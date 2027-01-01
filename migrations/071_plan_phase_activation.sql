-- Each authorization buys one fresh, non-applying agent inspection.
CREATE TABLE public.plan_phase_inspections (
    acceptance_id uuid NOT NULL REFERENCES public.checkpoint_acceptances(id),
    attempt integer NOT NULL CHECK (attempt > 0),
    revision_id uuid NOT NULL REFERENCES public.plan_phase_approvals(revision_id),
    agent_id uuid NOT NULL REFERENCES public.agents(id),
    approved_by uuid NOT NULL,
    requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    generation integer NOT NULL,
    history text NOT NULL CHECK (history ~ '^[0-9a-f]{64}$'),
    replace_review boolean NOT NULL,
    acceptance_path text NOT NULL CHECK (acceptance_path='VALIDATE'),
    PRIMARY KEY (acceptance_id,attempt),
    UNIQUE (revision_id,generation)
);

-- Keep the original run scope, fingerprint, REVIEW order and form reference.
-- A successful report appends a single executable version for this run.
CREATE TABLE public.plan_phase_activations (
    run_id uuid PRIMARY KEY REFERENCES public.development_runs(id),
    operation_id uuid NOT NULL UNIQUE REFERENCES public.development_run_operations(operation_id),
    form_id uuid NOT NULL UNIQUE REFERENCES public.milestone_acceptance_forms(id),
    acceptance_id uuid NOT NULL,
    attempt integer NOT NULL,
    activated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    document jsonb NOT NULL CHECK (jsonb_typeof(document)='object'),
    FOREIGN KEY (acceptance_id,attempt) REFERENCES public.plan_phase_inspections(acceptance_id,attempt)
);
CREATE TRIGGER preserve_phase_inspection BEFORE UPDATE OR DELETE ON public.plan_phase_inspections
    FOR EACH ROW EXECUTE FUNCTION public.preserve_plan_phase_approval();
CREATE TRIGGER preserve_phase_activation BEFORE UPDATE OR DELETE ON public.plan_phase_activations
    FOR EACH ROW EXECUTE FUNCTION public.preserve_plan_phase_approval();
REVOKE ALL ON public.plan_phase_inspections, public.plan_phase_activations FROM PUBLIC;
DO $$
BEGIN
    IF EXISTS (SELECT FROM pg_roles WHERE rolname='roadmapper-web') THEN
        GRANT SELECT, INSERT ON public.plan_phase_inspections, public.plan_phase_activations TO "roadmapper-web";
    END IF;
END $$;
