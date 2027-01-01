-- Existing projects have neither role until explicitly linked.
CREATE TABLE public.project_test_environments (
    product_id uuid PRIMARY KEY REFERENCES public.projects(id),
    environment_id uuid NOT NULL UNIQUE REFERENCES public.projects(id),
    CHECK (product_id <> environment_id)
);

REVOKE ALL ON public.project_test_environments FROM PUBLIC;
DO $$
BEGIN
    IF EXISTS (SELECT FROM pg_roles WHERE rolname='roadmapper-web') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON public.project_test_environments TO "roadmapper-web";
    END IF;
END $$;
