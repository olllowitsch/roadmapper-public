ALTER TABLE public.jobs
    ADD COLUMN codex_finished_at timestamptz,
    ADD COLUMN reported_finished_at timestamptz,
    ADD CHECK (codex_finished_at IS NULL OR
        (executor = 'codex' AND started_at IS NOT NULL AND codex_finished_at >= started_at
            AND (finished_at IS NULL OR codex_finished_at <= finished_at)));

-- Pre-upgrade agents reported the Codex completion as the job completion.
-- Preserve the original value for exact report replay.
UPDATE public.jobs j SET codex_finished_at = j.finished_at, reported_finished_at = j.finished_at,
    finished_at = t.finished_at
FROM public.isolated_test_jobs t
WHERE t.job_id = j.id AND j.executor = 'codex' AND j.exit_code IS NOT NULL
    AND j.started_at IS NOT NULL AND j.finished_at < t.finished_at;

-- Take one transaction lock before either statement can lock tuples. A
-- row trigger on plans would acquire it too late to safely compose with the
-- workspace reassignment trigger installed by migration 023.
CREATE FUNCTION public.lock_isolated_test_configuration() RETURNS void
LANGUAGE sql VOLATILE AS $$
    SELECT pg_advisory_xact_lock(118986014, 2);
$$;

CREATE FUNCTION public.lock_isolated_test_configuration_write() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    PERFORM public.lock_isolated_test_configuration();
    RETURN NULL;
END;
$$;

CREATE TRIGGER lock_isolated_test_plan_write BEFORE INSERT OR UPDATE OR DELETE ON public.isolated_test_plans
FOR EACH STATEMENT EXECUTE FUNCTION public.lock_isolated_test_configuration_write();

CREATE TRIGGER lock_isolated_test_workspace_write BEFORE INSERT OR UPDATE OR DELETE ON public.workspaces
FOR EACH STATEMENT EXECUTE FUNCTION public.lock_isolated_test_configuration_write();
