ALTER TABLE public.projects ADD COLUMN review_policy text NOT NULL DEFAULT 'strict'
    CHECK (review_policy IN ('strict','milestone'));
ALTER TABLE public.milestones ADD COLUMN review_policy text
    CHECK (review_policy IN ('strict','milestone'));
ALTER TABLE public.checkpoints ADD COLUMN checkpoint_review text NOT NULL DEFAULT 'run'
    CHECK (checkpoint_review IN ('run','skip'));

ALTER TABLE public.development_run_operations ADD COLUMN review_gate jsonb;

CREATE TABLE public.milestone_review_findings (
    id text PRIMARY KEY,
    project_id uuid NOT NULL REFERENCES public.projects(id),
    milestone_id uuid NOT NULL REFERENCES public.milestones(id),
    checkpoint_id uuid NOT NULL REFERENCES public.checkpoints(id),
    revision_id uuid NOT NULL REFERENCES public.checkpoint_revisions(id),
    operation_id uuid NOT NULL REFERENCES public.development_run_operations(operation_id),
    review_job_id uuid NOT NULL REFERENCES public.jobs(id),
    candidate text NOT NULL,
    criterion_id text NOT NULL,
    severity text NOT NULL CHECK (severity IN ('critical','high','medium','low','info')),
    finding jsonb NOT NULL,
    critical_confirmed boolean NOT NULL CHECK (NOT critical_confirmed OR severity='critical'),
    status text NOT NULL DEFAULT 'open' CHECK (status = 'open'),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX milestone_review_findings_project_milestone ON public.milestone_review_findings (project_id, milestone_id, created_at, id);

REVOKE ALL ON public.milestone_review_findings FROM PUBLIC;
DO $$
BEGIN
    IF EXISTS (SELECT FROM pg_roles WHERE rolname='roadmapper-web') THEN
        GRANT SELECT, INSERT ON public.milestone_review_findings TO "roadmapper-web";
    END IF;
END $$;
