-- One draft per execution. Model-visible state never includes runner records.
CREATE TABLE public.validation_drafts (
    job_id uuid PRIMARY KEY REFERENCES public.jobs(id),
    form_id uuid NOT NULL REFERENCES public.milestone_operator_states(form_id),
    session_id uuid NOT NULL UNIQUE,
    draft jsonb NOT NULL CHECK (jsonb_typeof(draft)='object')
);
CREATE INDEX validation_drafts_form ON public.validation_drafts(form_id);
CREATE TABLE public.validation_receipts (
    receipt text PRIMARY KEY CHECK (receipt ~ '^[0-9a-f]{64}$'),
    job_id uuid NOT NULL REFERENCES public.validation_drafts(job_id),
    proof jsonb NOT NULL CHECK (jsonb_typeof(proof)='object')
);
CREATE INDEX validation_receipts_job ON public.validation_receipts(job_id);
CREATE TRIGGER preserve_validation_receipt BEFORE UPDATE OR DELETE ON public.validation_receipts
    FOR EACH ROW EXECUTE FUNCTION public.preserve_milestone_acceptance_form();
REVOKE ALL ON public.validation_drafts, public.validation_receipts FROM PUBLIC;
DO $$
BEGIN
    IF EXISTS (SELECT FROM pg_roles WHERE rolname='roadmapper-web') THEN
        GRANT SELECT, INSERT ON public.validation_drafts, public.validation_receipts TO "roadmapper-web";
        GRANT UPDATE (draft) ON public.validation_drafts TO "roadmapper-web";
    END IF;
END $$;
