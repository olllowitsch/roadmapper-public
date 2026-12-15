ALTER TABLE public.workspaces ADD UNIQUE (id, project_id);

CREATE TABLE public.jobs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    project_id uuid NOT NULL REFERENCES public.projects(id),
    checkpoint_revision_id uuid NOT NULL REFERENCES public.checkpoint_revisions(id),
    workspace_id uuid NOT NULL,
    assigned_agent_id uuid NOT NULL REFERENCES public.agents(id),
    working_directory text NOT NULL CHECK (left(working_directory, 1) = '/'),
    job_type text NOT NULL CHECK (job_type IN ('HELPER', 'CODE', 'REVIEW')),
    executor text NOT NULL CHECK (executor IN ('shell', 'codex')),
    title text NOT NULL CHECK (octet_length(title) BETWEEN 1 AND 200),
    prompt text NOT NULL CHECK (octet_length(prompt) BETWEEN 1 AND 8192),
    status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    reserved_at timestamptz,
    execution_id uuid UNIQUE,
    last_delivered_at timestamptz,
    started_at timestamptz,
    finished_at timestamptz,
    exit_code integer CHECK (exit_code BETWEEN 0 AND 255),
    failure text CHECK (failure IN ('workspace_unavailable', 'sandbox_start_failed')),
    stdout bytea CHECK (octet_length(stdout) <= 262144),
    stderr bytea CHECK (octet_length(stderr) <= 262144),
    stdout_truncated boolean,
    stderr_truncated boolean,
    FOREIGN KEY (workspace_id, project_id) REFERENCES public.workspaces(id, project_id),
    CHECK ((execution_id IS NULL) = (reserved_at IS NULL)),
    CHECK ((execution_id IS NULL) = (last_delivered_at IS NULL)),
    CHECK (status IN ('queued', 'cancelled') OR execution_id IS NOT NULL),
    CHECK (status <> 'queued' OR started_at IS NULL),
    CHECK (status <> 'running' OR started_at IS NOT NULL),
    CHECK (finished_at IS NULL OR started_at IS NULL OR finished_at >= started_at),
    CHECK (
        (status IN ('queued', 'running') AND finished_at IS NULL AND failure IS NULL AND exit_code IS NULL
            AND stdout IS NULL AND stderr IS NULL AND stdout_truncated IS NULL AND stderr_truncated IS NULL)
        OR
        (status IN ('completed', 'failed') AND finished_at IS NOT NULL
            AND stdout IS NOT NULL AND stderr IS NOT NULL AND stdout_truncated IS NOT NULL AND stderr_truncated IS NOT NULL
            AND ((status = 'completed' AND exit_code IS NOT DISTINCT FROM 0 AND started_at IS NOT NULL AND failure IS NULL)
              OR (status = 'failed' AND ((exit_code IS NOT NULL AND exit_code <> 0 AND started_at IS NOT NULL AND failure IS NULL)
                OR (exit_code IS NULL AND started_at IS NULL AND failure IS NOT NULL)))))
        OR status = 'cancelled'
    )
);

CREATE INDEX jobs_agent_queue ON public.jobs (assigned_agent_id, created_at, id) WHERE status = 'queued';
CREATE INDEX jobs_revision_history ON public.jobs (project_id, checkpoint_revision_id, created_at, id);
CREATE INDEX jobs_workspace_active ON public.jobs (workspace_id) WHERE status IN ('queued', 'running');
