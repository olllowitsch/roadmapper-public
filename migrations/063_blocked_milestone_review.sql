-- Keep slots 0 (initial), 1 and 2 (Fixes). Each blocked aggregate can
-- authorize at most one independent successor, without rewriting the source.
ALTER TABLE public.jobs ADD CONSTRAINT milestone_retry_source CHECK (
    NOT (definition_snapshot ? 'milestone_retry_of') OR
    (job_type='REVIEW' AND definition_snapshot ? 'milestone_review_order'
     AND NOT (definition_snapshot ? 'milestone_repeat')
     AND (definition_snapshot->>'milestone_retry_of')::uuid IS NOT NULL));

DROP INDEX public.jobs_milestone_review_slot;
CREATE UNIQUE INDEX jobs_milestone_review_slot ON public.jobs (
    (definition_snapshot->'milestone_review_order'->>'run'),
    (coalesce(definition_snapshot->'milestone_repeat'->>'attempt','0')),
    ((definition_snapshot->>'milestone_retry_of')::uuid)) NULLS NOT DISTINCT
    WHERE definition_snapshot ? 'milestone_review_order';
