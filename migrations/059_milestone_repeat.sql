DROP INDEX public.jobs_one_milestone_review_per_run;

ALTER TABLE public.jobs ADD CONSTRAINT milestone_repeat_slot CHECK (
    NOT (definition_snapshot ? 'milestone_repeat') OR
    (definition_snapshot ? 'milestone_review_order' AND
     coalesce(definition_snapshot->'milestone_repeat'->>'attempt' IN ('1','2'), false)));

CREATE UNIQUE INDEX jobs_milestone_review_slot ON public.jobs (
    (definition_snapshot->'milestone_review_order'->>'run'),
    (coalesce(definition_snapshot->'milestone_repeat'->>'attempt','0')))
    WHERE definition_snapshot ? 'milestone_review_order';
