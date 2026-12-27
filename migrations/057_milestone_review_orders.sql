ALTER TABLE public.milestones ADD COLUMN milestone_review_enabled boolean NOT NULL DEFAULT false;

CREATE UNIQUE INDEX jobs_one_milestone_review_per_run
    ON public.jobs ((definition_snapshot->'milestone_review_order'->>'run'))
    WHERE definition_snapshot ? 'milestone_review_order';

CREATE FUNCTION public.preserve_milestone_review_order() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.scope->'milestone_review_order' IS DISTINCT FROM NEW.scope->'milestone_review_order' THEN
        RAISE EXCEPTION 'The approved Milestone REVIEW order is immutable';
    END IF;
    RETURN NEW;
END $$;

CREATE TRIGGER development_runs_preserve_milestone_review_order BEFORE UPDATE OF scope
    ON public.development_runs FOR EACH ROW EXECUTE FUNCTION public.preserve_milestone_review_order();
