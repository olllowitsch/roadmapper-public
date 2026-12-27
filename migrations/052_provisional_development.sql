ALTER TABLE public.checkpoint_versions DROP CONSTRAINT checkpoint_versions_status_check;
ALTER TABLE public.checkpoint_versions ADD CHECK (status IN ('concept','in_progress','provisional','accepted'));

ALTER TABLE public.checkpoint_acceptances DROP CONSTRAINT checkpoint_acceptances_state_check;
ALTER TABLE public.checkpoint_acceptances ADD CHECK (state IN ('inspect_queued','inspecting','inspect_failed','ready',
    'apply_queued','applying','blocked','stale','provisional','integration_queued','integrating','integration_blocked','completed'));
ALTER TABLE public.checkpoint_acceptances ADD CHECK (
    state NOT IN ('provisional','integration_queued','integrating','integration_blocked') OR
    (candidate_head IS NOT NULL AND candidate_tree IS NOT NULL AND target_tree IS NOT NULL AND target_commit IS NOT NULL));


ALTER TABLE public.development_runs
    ADD COLUMN batch_state text CHECK (batch_state IN ('building','review','integration','integrated','discarded')),
    ADD COLUMN main_base text CHECK (main_base ~ '^([0-9a-f]{40}|[0-9a-f]{64})$'),
    ADD COLUMN batch_audit jsonb NOT NULL DEFAULT '[]';
CREATE UNIQUE INDEX development_batches_active_project ON public.development_runs (project_id)
    WHERE batch_state IN ('building','review','integration');

ALTER TABLE public.development_run_operations DROP CONSTRAINT development_run_operations_run_id_position_key;
ALTER TABLE public.development_run_operations
    ADD COLUMN provisional_receipt jsonb,
    ADD COLUMN invalidated_at timestamptz;
CREATE UNIQUE INDEX development_run_current_position ON public.development_run_operations (run_id,position)
    WHERE invalidated_at IS NULL;

ALTER TABLE public.checkpoint_revisions ADD COLUMN batch_invalidated boolean NOT NULL DEFAULT false;
