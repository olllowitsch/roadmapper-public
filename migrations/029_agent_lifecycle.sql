-- Keep the operator's public session UUID after sign-out, never the cookie or its digest.
CREATE TABLE public.agent_events (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    agent_id uuid NOT NULL,
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    action text NOT NULL CHECK (action IN ('create', 'rotate', 'disable')),
    operator_session_id uuid,
    database_login name NOT NULL DEFAULT session_user
);
CREATE INDEX agent_events_history ON public.agent_events (agent_id, occurred_at DESC);

-- Also cover existing local provisioning commands. Heartbeats never fire this trigger.
CREATE FUNCTION public.record_agent_event() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    operation text;
BEGIN
    IF TG_OP = 'INSERT' THEN
        operation := 'create';
    ELSIF NEW.token_sha256 <> OLD.token_sha256 THEN
        operation := 'rotate';
    ELSIF OLD.enabled AND NOT NEW.enabled THEN
        operation := 'disable';
    ELSE
        RETURN NULL;
    END IF;
    INSERT INTO public.agent_events (agent_id, action, operator_session_id)
    VALUES (NEW.id, operation, NULLIF(current_setting('roadmapper.operator_session', true), '')::uuid);
    RETURN NULL;
END $$;

CREATE TRIGGER agent_lifecycle AFTER INSERT OR UPDATE OF token_sha256, enabled ON public.agents
FOR EACH ROW EXECUTE FUNCTION public.record_agent_event();
REVOKE ALL ON public.agent_events FROM PUBLIC;

DO $$
BEGIN
    IF EXISTS (
        SELECT FROM pg_database AS db
        JOIN pg_roles AS owner ON owner.oid = db.datdba
        WHERE db.datname = current_database()
          AND owner.rolname = 'roadmapper_owner' AND NOT owner.rolcanlogin
    ) THEN
        IF current_user <> 'roadmapper_owner' THEN
            RAISE EXCEPTION 'Run this migration as roadmapper_owner';
        END IF;
        GRANT INSERT ON public.agent_events TO "roadmapper-web";
    END IF;
END
$$;
