ALTER TABLE public.jobs
    ADD COLUMN parent_job_id uuid,
    ADD COLUMN git_operation_id uuid REFERENCES public.git_operations(id),
    ADD COLUMN definition_snapshot jsonb CHECK (jsonb_typeof(definition_snapshot) = 'object'),
    ADD UNIQUE (id, project_id, checkpoint_revision_id, git_operation_id),
    ADD CONSTRAINT jobs_code_parent_fk
        FOREIGN KEY (parent_job_id, project_id, checkpoint_revision_id, git_operation_id)
        REFERENCES public.jobs (id, project_id, checkpoint_revision_id, git_operation_id),
    DROP CONSTRAINT jobs_check6,
    ADD CONSTRAINT jobs_managed_execution CHECK (
        NOT managed_execution OR (execution_id IS NOT NULL AND job_type IN ('HELPER', 'CODE', 'REVIEW'))
    ),
    DROP CONSTRAINT jobs_codex_metadata,
    ADD CONSTRAINT jobs_codex_metadata CHECK (
        (executor = 'codex' AND job_type IN ('HELPER', 'CODE') AND context_snapshot IS NOT NULL)
        OR (executor = 'shell' AND model IS NULL AND reasoning_effort IS NULL
            AND context_snapshot IS NULL AND session_id IS NULL AND result IS NULL)
    ),
    ADD CONSTRAINT jobs_code_metadata CHECK (
        (job_type = 'CODE' AND executor = 'codex' AND git_operation_id IS NOT NULL AND definition_snapshot IS NOT NULL
            AND (execution_id IS NULL OR managed_execution) AND parent_job_id IS DISTINCT FROM id)
        OR (git_operation_id IS NULL AND definition_snapshot IS NULL AND parent_job_id IS NULL
            AND (job_type <> 'CODE' OR executor = 'shell'))
    );

CREATE UNIQUE INDEX jobs_code_parent_per_revision ON public.jobs (checkpoint_revision_id)
    WHERE job_type = 'CODE' AND git_operation_id IS NOT NULL AND parent_job_id IS NULL;

CREATE UNIQUE INDEX jobs_project_development_reservation ON public.jobs (project_id)
    WHERE job_type IN ('CODE', 'REVIEW') AND execution_id IS NOT NULL AND status IN ('queued', 'running');

CREATE FUNCTION public.keep_job_code_snapshot() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF ROW(OLD.parent_job_id, OLD.git_operation_id, OLD.definition_snapshot)
        IS DISTINCT FROM ROW(NEW.parent_job_id, NEW.git_operation_id, NEW.definition_snapshot) THEN
        RAISE EXCEPTION 'CODE job assignment and definition are immutable';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER keep_job_code_snapshot BEFORE UPDATE OF parent_job_id, git_operation_id, definition_snapshot ON public.jobs
FOR EACH ROW EXECUTE FUNCTION public.keep_job_code_snapshot();
