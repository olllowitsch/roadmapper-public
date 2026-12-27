ALTER TABLE public.projects ADD COLUMN ai_profiles jsonb
    CHECK (jsonb_typeof(ai_profiles) = 'object');
ALTER TABLE public.agents ADD COLUMN model_catalog jsonb,
    ADD COLUMN catalog_at timestamptz;
ALTER TABLE public.jobs ADD COLUMN assignment_text text,
    ADD COLUMN ai_profile jsonb
    CHECK (executor = 'codex' AND jsonb_typeof(ai_profile) = 'object' OR ai_profile IS NULL);

CREATE FUNCTION public.keep_ai_assignment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.assignment_text IS DISTINCT FROM OLD.assignment_text OR NEW.ai_profile IS DISTINCT FROM OLD.ai_profile OR
       (OLD.ai_profile IS NOT NULL AND
        (OLD.prompt, OLD.model, OLD.reasoning_effort, OLD.definition_snapshot, OLD.assigned_agent_id)
        IS DISTINCT FROM
        (NEW.prompt, NEW.model, NEW.reasoning_effort, NEW.definition_snapshot, NEW.assigned_agent_id)) THEN
        RAISE EXCEPTION 'Immutable AI assignment';
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER keep_ai_assignment BEFORE UPDATE ON public.jobs
FOR EACH ROW EXECUTE FUNCTION public.keep_ai_assignment();

-- A replacement service may have a different CLI login even on the same host.
CREATE FUNCTION public.reset_agent_catalog() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    NEW.model_catalog := NULL;
    NEW.catalog_at := NULL;
    RETURN NEW;
END;
$$;
CREATE TRIGGER reset_agent_catalog BEFORE UPDATE OF enabled, token_sha256 ON public.agents
FOR EACH ROW EXECUTE FUNCTION public.reset_agent_catalog();
