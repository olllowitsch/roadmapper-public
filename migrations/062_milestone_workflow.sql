-- NULL preserves the previous explicit V3 policy. Preferences never authorize a run.
ALTER TABLE public.milestones ADD COLUMN workflow jsonb CHECK (jsonb_typeof(workflow)='object');
ALTER TABLE public.workspaces ADD COLUMN correct_retries integer CHECK (correct_retries >= 0);

-- An approved planning run may seal its first order exactly once, before Git.
CREATE OR REPLACE FUNCTION public.preserve_milestone_review_order() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.scope->'milestone_review_order' IS DISTINCT FROM NEW.scope->'milestone_review_order'
       AND (
         OLD.scope ? 'planning' AND OLD.scope ? 'workflow' AND NOT (NEW.scope ? 'planning')
         AND OLD.scope->'workflow' = NEW.scope->'workflow'
         AND NOT (OLD.scope ? 'milestone_review_order') AND NEW.scope ? 'milestone_review_order'
         AND OLD.state='running' AND OLD.batch_state='building' AND OLD.completed=0
         AND NOT EXISTS (SELECT 1 FROM public.development_run_operations WHERE run_id=OLD.id)
       ) IS NOT TRUE THEN
        RAISE EXCEPTION 'The approved Milestone REVIEW order is immutable';
    END IF;
    RETURN NEW;
END $$;
