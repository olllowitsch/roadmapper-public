ALTER TABLE public.projects
    ADD COLUMN quota_source uuid REFERENCES public.agents(id),
    ADD COLUMN quota_pause text,
    ADD COLUMN quota_acknowledged_stop uuid;
CREATE INDEX projects_quota_source ON public.projects(quota_source) WHERE quota_source IS NOT NULL;

ALTER TABLE public.codex_quota_snapshots ADD COLUMN received_at timestamptz;

-- A busy project must still see a source stop after a newer healthy report.
CREATE TABLE public.quota_source_stops (
    agent_id uuid PRIMARY KEY REFERENCES public.agents(id) ON DELETE CASCADE,
    stop_id uuid NOT NULL DEFAULT gen_random_uuid(),
    reason text NOT NULL
);
DO $$
BEGIN
    IF EXISTS (SELECT FROM pg_database d JOIN pg_roles r ON r.oid = d.datdba
        WHERE d.datname = current_database() AND r.rolname = 'roadmapper_owner' AND NOT r.rolcanlogin) THEN
        IF current_user <> 'roadmapper_owner' THEN
            RAISE EXCEPTION 'Run this migration as roadmapper_owner';
        END IF;
        GRANT SELECT, INSERT, UPDATE ON public.quota_source_stops TO "roadmapper-web";
    END IF;
END $$;
