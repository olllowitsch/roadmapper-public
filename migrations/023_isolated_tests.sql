-- Plans are provisioned by the operator's database role. Application requests
-- can snapshot a plan but do not define its operations or arguments.
CREATE TABLE public.isolated_test_plans (
    workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
    version integer NOT NULL CHECK (version > 0),
    agent_id uuid NOT NULL,
    workspace_directory text NOT NULL,
    repository_path text NOT NULL,
    main_branch text NOT NULL,
    specification jsonb NOT NULL CHECK (jsonb_typeof(specification) = 'object'),
    enabled boolean NOT NULL,
    PRIMARY KEY (workspace_id, version)
);

CREATE FUNCTION public.keep_isolated_test_plan() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        IF EXISTS (SELECT 1 FROM public.workspaces WHERE id = OLD.workspace_id) THEN
            RAISE EXCEPTION 'Disable the isolated test plan instead';
        END IF;
        RETURN OLD;
    END IF;
    IF to_jsonb(OLD) - 'enabled' <> to_jsonb(NEW) - 'enabled'
        OR (NOT OLD.enabled AND NEW.enabled) THEN
        RAISE EXCEPTION 'Create a new isolated test plan version';
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER keep_isolated_test_plan BEFORE UPDATE OR DELETE ON public.isolated_test_plans
FOR EACH ROW EXECUTE FUNCTION public.keep_isolated_test_plan();

CREATE FUNCTION public.revoke_moved_test_plans() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF ROW(OLD.agent_id, OLD.working_directory, OLD.repository_path, OLD.main_branch, OLD.primary_workspace)
        IS DISTINCT FROM ROW(NEW.agent_id, NEW.working_directory, NEW.repository_path, NEW.main_branch, NEW.primary_workspace) THEN
        UPDATE public.isolated_test_plans SET enabled = false WHERE workspace_id = OLD.id AND enabled;
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER revoke_moved_test_plans AFTER UPDATE ON public.workspaces
FOR EACH ROW EXECUTE FUNCTION public.revoke_moved_test_plans();

CREATE TABLE public.isolated_test_jobs (
    job_id uuid PRIMARY KEY REFERENCES public.jobs(id) ON DELETE CASCADE,
    workspace_id uuid NOT NULL,
    revision_id uuid NOT NULL,
    plan_version integer NOT NULL CHECK (plan_version > 0),
    plan jsonb NOT NULL,
    status text NOT NULL DEFAULT 'queued' CHECK (status IN
        ('queued', 'running', 'passed', 'failed', 'blocked', 'cancelled', 'timed_out', 'interrupted')),
    export_digest text CHECK (export_digest ~ '^[0-9a-f]{64}$'),
    cache_digest text CHECK (cache_digest ~ '^[0-9a-f]{64}$'),
    started_at timestamptz,
    finished_at timestamptz,
    result jsonb,
    CHECK ((export_digest IS NULL) = (cache_digest IS NULL)),
    CHECK ((status IN ('queued', 'running')) = (finished_at IS NULL)),
    CHECK ((finished_at IS NULL) = (result IS NULL)),
    CHECK ((started_at IS NULL) = (export_digest IS NULL)),
    CHECK (status <> 'running' OR started_at IS NOT NULL),
    CHECK (finished_at IS NULL OR started_at IS NULL OR finished_at >= started_at)
);

CREATE FUNCTION public.finish_unreported_test() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.status IN ('completed', 'failed', 'cancelled') AND NEW.status IS DISTINCT FROM OLD.status THEN
        UPDATE public.isolated_test_jobs SET
            status = CASE WHEN status = 'running' THEN 'interrupted'
                     WHEN NEW.status = 'cancelled' THEN 'cancelled' ELSE 'blocked' END,
            finished_at = GREATEST(clock_timestamp(), started_at),
            result = jsonb_build_object('reason', CASE WHEN status = 'running' THEN 'execution_interrupted'
                WHEN NEW.status = 'cancelled' THEN 'cancelled' ELSE 'test_not_reported' END)
        WHERE job_id = NEW.id AND status IN ('queued', 'running');
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER finish_unreported_test AFTER UPDATE OF status ON public.jobs
FOR EACH ROW EXECUTE FUNCTION public.finish_unreported_test();

CREATE FUNCTION public.keep_isolated_test_binding() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF ROW(OLD.job_id, OLD.workspace_id, OLD.revision_id, OLD.plan_version, OLD.plan)
        IS DISTINCT FROM ROW(NEW.job_id, NEW.workspace_id, NEW.revision_id, NEW.plan_version, NEW.plan)
        OR (OLD.started_at IS NOT NULL AND ROW(OLD.started_at, OLD.export_digest, OLD.cache_digest)
        IS DISTINCT FROM ROW(NEW.started_at, NEW.export_digest, NEW.cache_digest))
        OR (OLD.finished_at IS NOT NULL AND OLD IS DISTINCT FROM NEW) THEN
        RAISE EXCEPTION 'Isolated test evidence is immutable';
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER keep_isolated_test_binding BEFORE UPDATE ON public.isolated_test_jobs
FOR EACH ROW EXECUTE FUNCTION public.keep_isolated_test_binding();
