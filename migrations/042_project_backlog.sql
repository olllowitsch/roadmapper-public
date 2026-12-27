CREATE TABLE public.backlog_revisions (
    project_id uuid NOT NULL REFERENCES public.projects(id),
    number integer NOT NULL CHECK (number BETWEEN 1 AND 999999999),
    revision integer NOT NULL CHECK (revision > 0),
    category text NOT NULL CHECK (btrim(category) <> ''),
    title text NOT NULL CHECK (btrim(title) <> ''),
    description text NOT NULL,
    origin text NOT NULL,
    priority text NOT NULL CHECK (priority IN ('low', 'normal', 'high')),
    status text NOT NULL CHECK (status IN ('open', 'deferred', 'done')),
    milestone_id uuid REFERENCES public.milestones(id),
    checkpoint_id uuid REFERENCES public.checkpoints(id),
    assignment text NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (project_id, number, revision),
    CHECK (num_nonnulls(milestone_id, checkpoint_id) <= 1)
);

CREATE FUNCTION public.keep_backlog_revision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'Backlog revisions are immutable';
END $$;
CREATE TRIGGER keep_backlog_revision BEFORE UPDATE OR DELETE ON public.backlog_revisions
    FOR EACH ROW EXECUTE FUNCTION public.keep_backlog_revision();

DO $$
BEGIN
    IF EXISTS (SELECT FROM pg_database d JOIN pg_roles r ON r.oid = d.datdba
        WHERE d.datname = current_database() AND r.rolname = 'roadmapper_owner' AND NOT r.rolcanlogin) THEN
        IF current_user <> 'roadmapper_owner' THEN
            RAISE EXCEPTION 'Run this migration as roadmapper_owner';
        END IF;
        GRANT SELECT, INSERT ON public.backlog_revisions TO "roadmapper-web";
    END IF;
END $$;
