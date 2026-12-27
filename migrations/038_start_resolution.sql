ALTER TABLE public.jobs ADD COLUMN start_resolution jsonb,
    ADD CONSTRAINT jobs_resolution_execution CHECK (start_resolution IS NULL OR
        (executor = 'codex' AND started_at IS NOT NULL AND execution_id IS NOT NULL AND
         (start_resolution ->> 'execution_id' = execution_id::text) IS TRUE));

CREATE FUNCTION public.keep_start_resolution() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.started_at IS NOT NULL AND NEW.start_resolution IS DISTINCT FROM OLD.start_resolution THEN
        RAISE EXCEPTION 'A started execution has an immutable start resolution';
    END IF;
    RETURN NEW;
END $$;

CREATE TRIGGER jobs_keep_start_resolution BEFORE UPDATE OF start_resolution ON public.jobs
    FOR EACH ROW EXECUTE FUNCTION public.keep_start_resolution();
