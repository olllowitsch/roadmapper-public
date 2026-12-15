CREATE TABLE public.mcp_workspace_requests (
    project_id uuid NOT NULL REFERENCES public.projects(id) ON DELETE RESTRICT,
    request_id uuid NOT NULL,
    fingerprint bytea NOT NULL CHECK (octet_length(fingerprint) = 32),
    workspace jsonb NOT NULL,
    PRIMARY KEY (project_id, request_id)
);

REVOKE ALL ON public.mcp_workspace_requests FROM PUBLIC;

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
        GRANT SELECT, INSERT ON public.mcp_workspace_requests TO "roadmapper-web";
    END IF;
END
$$;
