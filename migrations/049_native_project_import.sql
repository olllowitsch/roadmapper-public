ALTER TABLE public.jobs ADD COLUMN imported_history boolean NOT NULL DEFAULT false
    CHECK (NOT imported_history OR status IN ('completed','failed','cancelled'));

DROP INDEX public.jobs_checkpoint_thread_origin;
CREATE UNIQUE INDEX jobs_checkpoint_thread_origin ON public.jobs(assigned_agent_id, session_id)
    WHERE session_id IS NOT NULL AND resume_session_id IS NULL AND definition_snapshot ? 'session_binding'
    AND NOT imported_history;

-- A pending receipt is independent of the project, which becomes visible only after activation.
CREATE TABLE public.native_project_imports (
    project_id uuid PRIMARY KEY,
    fingerprint text NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
    manifest jsonb NOT NULL,
    targets jsonb NOT NULL,
    history jsonb NOT NULL,
    activation_started boolean NOT NULL DEFAULT false,
    imported_at timestamptz
);
REVOKE ALL ON public.native_project_imports FROM PUBLIC;

DO $$
BEGIN
    IF EXISTS (SELECT FROM pg_roles WHERE rolname='roadmapper-web') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON public.native_project_imports TO "roadmapper-web";
    END IF;
END $$;
