CREATE TABLE public.checkpoint_acceptances (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    git_operation_id uuid NOT NULL UNIQUE REFERENCES public.git_operations(id),
    state text NOT NULL CHECK (state IN ('inspect_queued', 'inspecting', 'inspect_failed', 'ready',
        'apply_queued', 'applying', 'blocked', 'stale', 'completed')),
    attempt integer NOT NULL DEFAULT 1 CHECK (attempt > 0),
    base_commit text NOT NULL CHECK (base_commit ~ '^([0-9a-f]{40}|[0-9a-f]{64})$'),
    candidate_head text CHECK (candidate_head ~ '^([0-9a-f]{40}|[0-9a-f]{64})$'),
    candidate_tree text CHECK (candidate_tree ~ '^([0-9a-f]{40}|[0-9a-f]{64})$'),
    target_tree text CHECK (target_tree ~ '^([0-9a-f]{40}|[0-9a-f]{64})$'),
    target_commit text CHECK (target_commit ~ '^([0-9a-f]{40}|[0-9a-f]{64})$'),
    documentation text NOT NULL,
    note text,
    detail text,
    requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    authorized_at timestamptz,
    completed_at timestamptz,
    CHECK (state NOT IN ('ready', 'apply_queued', 'applying', 'blocked', 'completed') OR
        (candidate_head IS NOT NULL AND candidate_tree IS NOT NULL AND target_tree IS NOT NULL)),
    CHECK ((state = 'completed') = (completed_at IS NOT NULL)),
    CHECK (state <> 'completed' OR target_commit IS NOT NULL)
);

ALTER TABLE public.jobs
    ADD COLUMN stdout_purged_at timestamptz,
    ADD COLUMN stdout_cleanup_requested_at timestamptz,
    ADD COLUMN stdout_spool_purged_at timestamptz,
    ADD CHECK (stdout_purged_at IS NULL OR (executor = 'codex' AND finished_at IS NOT NULL AND result IS NOT NULL)),
    ADD CHECK (stdout_spool_purged_at IS NULL OR stdout_purged_at IS NOT NULL);

CREATE INDEX jobs_stdout_cleanup_queue ON public.jobs (assigned_agent_id, stdout_cleanup_requested_at, stdout_purged_at)
    WHERE stdout_purged_at IS NOT NULL AND stdout_spool_purged_at IS NULL;
