ALTER TABLE public.backlog_revisions
    ADD COLUMN transferred boolean NOT NULL DEFAULT false,
    ADD CHECK (NOT transferred OR checkpoint_id IS NOT NULL);

CREATE UNIQUE INDEX backlog_transfer_once ON public.backlog_revisions (project_id, number) WHERE transferred;
