CREATE TABLE public.product_releases (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    project_id uuid NOT NULL REFERENCES public.projects(id),
    project_version_id uuid NOT NULL UNIQUE REFERENCES public.project_versions(id),
    workspace_id uuid NOT NULL REFERENCES public.workspaces(id),
    agent_id uuid NOT NULL REFERENCES public.agents(id),
    workspace_directory text NOT NULL,
    repository_path text NOT NULL,
    main_branch text NOT NULL,
    target_commit text NOT NULL CHECK (target_commit ~ '^([0-9a-f]{40}|[0-9a-f]{64})$'),
    git_tag text NOT NULL,
    release_notes text NOT NULL,
    state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'dispatched', 'blocked', 'published')),
    attempt integer NOT NULL DEFAULT 1 CHECK (attempt > 0),
    requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    detail text,
    CHECK ((state = 'blocked') = (detail IS NOT NULL))
);

CREATE UNIQUE INDEX product_releases_pending_project ON public.product_releases (project_id)
    WHERE state <> 'published';
CREATE INDEX product_releases_agent_queue ON public.product_releases (agent_id, requested_at)
    WHERE state IN ('queued', 'dispatched');
