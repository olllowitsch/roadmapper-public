ALTER TABLE public.checkpoints
    ADD COLUMN fixes_product_version_id uuid REFERENCES public.project_versions(id);

CREATE UNIQUE INDEX checkpoints_one_fixes_per_milestone_version
    ON public.checkpoints (milestone_id, fixes_product_version_id)
    WHERE fixes_product_version_id IS NOT NULL;

CREATE TABLE public.milestone_fixes_findings (
    fixes_checkpoint_id uuid NOT NULL REFERENCES public.checkpoints(id),
    id text NOT NULL,
    run_id uuid NOT NULL REFERENCES public.development_runs(id),
    review_job_id uuid NOT NULL REFERENCES public.jobs(id),
    source text NOT NULL CHECK (source IN ('checkpoint','milestone')),
    reference jsonb NOT NULL,
    candidate text NOT NULL,
    severity text NOT NULL CHECK (severity IN ('high','medium','low','info')),
    original jsonb NOT NULL,
    evidence jsonb NOT NULL,
    status text NOT NULL DEFAULT 'open' CHECK (status = 'open'),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (fixes_checkpoint_id, id)
);

REVOKE ALL ON public.milestone_fixes_findings FROM PUBLIC;
DO $$
BEGIN
    IF EXISTS (SELECT FROM pg_roles WHERE rolname='roadmapper-web') THEN
        GRANT SELECT, INSERT ON public.milestone_fixes_findings TO "roadmapper-web";
    END IF;
END $$;
