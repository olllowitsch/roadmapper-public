-- Preserve existing CODE/REVIEW and criteria behaviour. No release is pre-authorized.
ALTER TABLE public.projects ADD COLUMN auto_workflow boolean NOT NULL DEFAULT true;
ALTER TABLE public.checkpoint_versions ADD COLUMN auto_release boolean NOT NULL DEFAULT false;
ALTER TABLE public.checkpoint_acceptances ADD COLUMN release_result jsonb;
