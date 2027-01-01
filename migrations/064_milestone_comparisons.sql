-- Keep the existing unique (run, attempt, retry source) slots. Further slots
-- are available only for explicit, predecessor-bound comparison recovery.
ALTER TABLE public.jobs DROP CONSTRAINT milestone_repeat_slot,
  ADD CONSTRAINT milestone_repeat_slot CHECK (
    NOT (definition_snapshot ? 'milestone_repeat') OR
    (definition_snapshot ? 'milestone_review_order' AND coalesce(
      definition_snapshot->'milestone_repeat'->>'attempt' IN ('1','2') OR (
        jsonb_typeof(definition_snapshot->'milestone_repeat'->'attempt')='number' AND
        (definition_snapshot->'milestone_repeat'->>'attempt')::integer >= 3 AND
        definition_snapshot->'milestone_repeat'->'recovery'->>'version'='2' AND
        (definition_snapshot->'milestone_repeat'->'recovery'->>'focus')::uuid IS NOT NULL AND
        definition_snapshot->'milestone_repeat'->'recovery'->>'prior_sha256' ~ '^[0-9a-f]{64}$'
      ),false)));
