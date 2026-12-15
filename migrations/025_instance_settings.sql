CREATE TABLE public.instance_settings (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    instance_name text NOT NULL CHECK (octet_length(instance_name) BETWEEN 1 AND 200)
);

REVOKE ALL ON public.instance_settings FROM PUBLIC;

DO $$
BEGIN
    -- Same-role installations already have access as the table owner.
    IF EXISTS (
        SELECT FROM pg_database AS db
        JOIN pg_roles AS owner ON owner.oid = db.datdba
        WHERE db.datname = current_database()
          AND owner.rolname = 'roadmapper_owner' AND NOT owner.rolcanlogin
    ) THEN
        IF current_user <> 'roadmapper_owner' THEN
            RAISE EXCEPTION 'Run this migration as roadmapper_owner';
        END IF;
        IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'roadmapper-web' AND rolcanlogin) THEN
            RAISE EXCEPTION 'The Roadmapper web login role is missing';
        END IF;
        REVOKE ALL ON public.instance_settings FROM "roadmapper-web";
        GRANT SELECT (singleton, instance_name), INSERT (instance_name), UPDATE (instance_name)
            ON public.instance_settings TO "roadmapper-web";
    END IF;
END
$$;
