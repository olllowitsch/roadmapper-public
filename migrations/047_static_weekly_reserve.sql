ALTER TABLE public.instance_settings
    ADD COLUMN weekly_reserve_percent smallint NOT NULL DEFAULT 20
        CHECK (weekly_reserve_percent BETWEEN 0 AND 100);

DO $$
BEGIN
    IF EXISTS (SELECT FROM pg_database d JOIN pg_roles r ON r.oid = d.datdba
        WHERE d.datname = current_database() AND r.rolname = 'roadmapper_owner' AND NOT r.rolcanlogin) THEN
        IF current_user <> 'roadmapper_owner' THEN
            RAISE EXCEPTION 'Run this migration as roadmapper_owner';
        END IF;
        GRANT SELECT (weekly_reserve_percent), INSERT (weekly_reserve_percent), UPDATE (weekly_reserve_percent)
            ON public.instance_settings TO "roadmapper-web";
    END IF;
END $$;
