-- One durable reservation per physical TestEnvironment, across agents and
-- web processes. Never expire a reservation while its job may still run.
CREATE TABLE public.environment_candidates (
    job_id uuid PRIMARY KEY REFERENCES public.jobs(id),
    execution_id uuid NOT NULL,
    environment_id uuid NOT NULL REFERENCES public.projects(id),
    fence bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
    active boolean NOT NULL DEFAULT true,
    state jsonb NOT NULL CHECK (jsonb_typeof(state)='object'),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE UNIQUE INDEX environment_candidate_owner ON public.environment_candidates(environment_id) WHERE active;
REVOKE ALL ON public.environment_candidates FROM PUBLIC;
DO $$
BEGIN
    IF EXISTS (SELECT FROM pg_roles WHERE rolname='roadmapper-web') THEN
        GRANT SELECT, INSERT, UPDATE (state, active, updated_at) ON public.environment_candidates TO "roadmapper-web";
    END IF;
END $$;
