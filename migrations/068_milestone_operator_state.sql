-- Mutable answers live outside the immutable PLAN document. Evidence and
-- audit rows are append-only. A new form never inherits old answers or grants.
CREATE TABLE public.milestone_operator_states (
    form_id uuid PRIMARY KEY REFERENCES public.milestone_acceptance_forms(id),
    points jsonb NOT NULL CHECK (jsonb_typeof(points) = 'array'),
    inputs jsonb NOT NULL CHECK (jsonb_typeof(inputs) = 'array')
);

CREATE TABLE public.milestone_input_audit (
    form_id uuid NOT NULL REFERENCES public.milestone_operator_states(form_id),
    input_id text NOT NULL,
    version integer NOT NULL CHECK (version > 0),
    action text NOT NULL CHECK (action IN ('set','edit','replace','remove','grant','revoke')),
    actor uuid NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (form_id,input_id,version)
);

-- Version bindings describe actual use, independently of PLAN metadata.
CREATE TABLE public.milestone_input_evidence (
    id uuid PRIMARY KEY,
    form_id uuid NOT NULL REFERENCES public.milestone_operator_states(form_id),
    element_id text NOT NULL,
    dependencies jsonb NOT NULL CHECK (jsonb_typeof(dependencies) = 'array'),
    versions jsonb CHECK (jsonb_typeof(versions) = 'array'),
    -- An unchecked historical reference must not become current merely
    -- because an input eventually reaches its claimed version.
    verified_on_insert boolean NOT NULL DEFAULT false
);
CREATE INDEX milestone_input_evidence_form ON public.milestone_input_evidence(form_id);
CREATE TRIGGER preserve_input_audit BEFORE UPDATE OR DELETE ON public.milestone_input_audit
    FOR EACH ROW EXECUTE FUNCTION public.preserve_milestone_acceptance_form();
CREATE TRIGGER preserve_input_evidence BEFORE UPDATE OR DELETE ON public.milestone_input_evidence
    FOR EACH ROW EXECUTE FUNCTION public.preserve_milestone_acceptance_form();

REVOKE ALL ON public.milestone_operator_states, public.milestone_input_audit,
    public.milestone_input_evidence FROM PUBLIC;
DO $$
BEGIN
    IF EXISTS (SELECT FROM pg_roles WHERE rolname='roadmapper-web') THEN
        GRANT SELECT, INSERT ON public.milestone_operator_states, public.milestone_input_audit,
            public.milestone_input_evidence TO "roadmapper-web";
        GRANT UPDATE (inputs) ON public.milestone_operator_states TO "roadmapper-web";
    END IF;
END $$;
