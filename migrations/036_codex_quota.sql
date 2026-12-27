CREATE TABLE public.codex_quota_snapshots (
    agent_id uuid NOT NULL REFERENCES public.agents(id),
    queried_at timestamptz NOT NULL,
    bucket text NOT NULL CHECK (bucket = 'codex'),
    status text NOT NULL CHECK (status IN ('ok', 'error')),
    PRIMARY KEY (agent_id, bucket, queried_at)
);
CREATE TABLE public.codex_quota_windows (
    agent_id uuid NOT NULL,
    bucket text NOT NULL,
    queried_at timestamptz NOT NULL,
    slot text NOT NULL CHECK (slot IN ('primary', 'secondary')),
    minutes integer NOT NULL CHECK (minutes > 0),
    used_percent double precision NOT NULL CHECK (used_percent BETWEEN 0 AND 100),
    resets_at timestamptz,
    PRIMARY KEY (agent_id, bucket, queried_at, slot),
    FOREIGN KEY (agent_id, bucket, queried_at)
        REFERENCES public.codex_quota_snapshots ON DELETE CASCADE
);

DO $$
BEGIN
    IF EXISTS (SELECT FROM pg_database d JOIN pg_roles r ON r.oid = d.datdba
        WHERE d.datname = current_database() AND r.rolname = 'roadmapper_owner' AND NOT r.rolcanlogin) THEN
        IF current_user <> 'roadmapper_owner' THEN
            RAISE EXCEPTION 'Run this migration as roadmapper_owner';
        END IF;
        GRANT SELECT, INSERT ON public.codex_quota_snapshots, public.codex_quota_windows TO "roadmapper-web";
    END IF;
END $$;
