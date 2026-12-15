CREATE TABLE public.git_operations (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    project_id uuid NOT NULL REFERENCES public.projects(id) ON DELETE RESTRICT,
    revision_id uuid NOT NULL REFERENCES public.checkpoint_revisions(id) ON DELETE RESTRICT,
    workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE RESTRICT,
    agent_id uuid NOT NULL REFERENCES public.agents(id) ON DELETE RESTRICT,
    workspace_directory text NOT NULL,
    repository_path text NOT NULL,
    main_branch text NOT NULL,
    status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'dispatched', 'succeeded', 'failed', 'unclear')),
    base_commit text CHECK (base_commit ~ '^([0-9a-f]{40}|[0-9a-f]{64})$'),
    detail text,
    requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    dispatched_at timestamptz,
    finished_at timestamptz,
    CHECK (status <> 'succeeded' OR base_commit IS NOT NULL),
    CHECK (status NOT IN ('failed', 'unclear') OR detail IS NOT NULL)
);

CREATE UNIQUE INDEX git_operations_project_reservation ON public.git_operations (project_id)
    WHERE status IN ('queued', 'dispatched', 'unclear');
CREATE INDEX git_operations_agent_queue ON public.git_operations (agent_id, requested_at) WHERE status = 'queued';
CREATE INDEX git_operations_revision_history ON public.git_operations (revision_id, requested_at DESC, id);
