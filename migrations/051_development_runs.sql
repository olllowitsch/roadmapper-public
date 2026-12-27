CREATE TABLE public.development_runs (
    id uuid PRIMARY KEY,
    project_id uuid NOT NULL REFERENCES public.projects(id) ON DELETE CASCADE,
    scope jsonb NOT NULL,
    fingerprint text NOT NULL,
    state text NOT NULL DEFAULT 'running' CHECK (state IN ('running','pausing','paused','stopped','completed')),
    completed integer NOT NULL DEFAULT 0 CHECK (completed BETWEEN 0 AND jsonb_array_length(scope->'targets')),
    generation integer NOT NULL DEFAULT 0,
    detail text,
    last_commit text,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE UNIQUE INDEX development_runs_active_project ON public.development_runs (project_id)
    WHERE state IN ('running','pausing','paused');
CREATE INDEX development_runs_history ON public.development_runs (project_id, created_at DESC, id DESC);

CREATE TABLE public.development_run_operations (
    operation_id uuid PRIMARY KEY REFERENCES public.git_operations(id) ON DELETE CASCADE,
    run_id uuid NOT NULL REFERENCES public.development_runs(id) ON DELETE CASCADE,
    position integer NOT NULL CHECK (position >= 0),
    apply_attempt integer,
    delivered_at timestamptz,
    UNIQUE (run_id, position)
);

REVOKE ALL ON public.development_runs, public.development_run_operations FROM PUBLIC;

DO $$
BEGIN
    IF EXISTS (SELECT FROM pg_roles WHERE rolname='roadmapper-web') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON public.development_runs, public.development_run_operations TO "roadmapper-web";
    END IF;
END $$;
