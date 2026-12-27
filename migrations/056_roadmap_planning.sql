CREATE TABLE public.roadmap_planning_reviews (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    project_id uuid NOT NULL REFERENCES public.projects(id),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    selection jsonb NOT NULL,
    basis jsonb NOT NULL,
    basis_hash text NOT NULL CHECK (basis_hash ~ '^[0-9a-f]{64}$'),
    proposals jsonb NOT NULL CHECK (jsonb_typeof(proposals) = 'array'),
    rules_ms integer NOT NULL CHECK (rules_ms >= 0),
    model_job_id uuid UNIQUE REFERENCES public.jobs(id)
);

CREATE INDEX roadmap_planning_reviews_project ON public.roadmap_planning_reviews (project_id, created_at DESC, id DESC);

CREATE TABLE public.roadmap_planning_decisions (
    review_id uuid NOT NULL REFERENCES public.roadmap_planning_reviews(id),
    proposal_id text NOT NULL,
    decision text NOT NULL CHECK (decision IN ('adopted', 'applied', 'rejected')),
    details jsonb,
    decided_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (review_id, proposal_id)
);

REVOKE ALL ON public.roadmap_planning_reviews, public.roadmap_planning_decisions FROM PUBLIC;
DO $$
BEGIN
    IF EXISTS (SELECT FROM pg_roles WHERE rolname='roadmapper-web') THEN
        GRANT SELECT, INSERT ON public.roadmap_planning_reviews, public.roadmap_planning_decisions TO "roadmapper-web";
    END IF;
END $$;

CREATE FUNCTION public.keep_roadmap_planning_record() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    RAISE EXCEPTION 'Roadmap planning reviews and decisions are immutable' USING ERRCODE = 'check_violation';
END;
$$;

CREATE TRIGGER keep_roadmap_planning_review BEFORE UPDATE OR DELETE ON public.roadmap_planning_reviews
    FOR EACH ROW EXECUTE FUNCTION public.keep_roadmap_planning_record();
CREATE TRIGGER keep_roadmap_planning_decision BEFORE UPDATE OR DELETE ON public.roadmap_planning_decisions
    FOR EACH ROW EXECUTE FUNCTION public.keep_roadmap_planning_record();
