ALTER TABLE public.jobs ADD COLUMN turn_evidence jsonb,
    ADD CONSTRAINT jobs_turn_evidence_execution CHECK (turn_evidence IS NULL OR
        (executor = 'codex' AND started_at IS NOT NULL AND finished_at IS NOT NULL
         AND execution_id IS NOT NULL AND jsonb_typeof(turn_evidence) = 'object'
         AND (turn_evidence ->> 'execution_id' = execution_id::text) IS TRUE));

CREATE FUNCTION public.keep_turn_evidence() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.finished_at IS NOT NULL AND NEW.turn_evidence IS DISTINCT FROM OLD.turn_evidence THEN
        RAISE EXCEPTION 'A finished execution has immutable turn evidence';
    END IF;
    RETURN NEW;
END $$;

CREATE TRIGGER jobs_keep_turn_evidence BEFORE UPDATE OF turn_evidence ON public.jobs
    FOR EACH ROW EXECUTE FUNCTION public.keep_turn_evidence();
