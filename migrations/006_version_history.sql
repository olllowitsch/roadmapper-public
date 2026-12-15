ALTER TABLE public.project_versions ADD COLUMN released_at timestamptz;
ALTER TABLE public.checkpoint_revisions ADD COLUMN revision_reason text;
