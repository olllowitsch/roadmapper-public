-- No estimates or retrospective automation for pre-upgrade executions.
ALTER TABLE public.jobs ADD COLUMN token_usage jsonb
    CHECK (token_usage IS NULL OR (executor='codex' AND status IN ('completed','failed','cancelled')
        AND jsonb_typeof(token_usage)='object'));
CREATE INDEX jobs_session_usage ON public.jobs(project_id, assigned_agent_id, session_id)
    WHERE session_id IS NOT NULL;
ALTER TABLE public.projects ADD COLUMN token_limit bigint CHECK (token_limit BETWEEN 1 AND 9007199254740991),
    ADD COLUMN budget_history jsonb NOT NULL DEFAULT '[]';
ALTER TABLE public.milestones ADD COLUMN token_limit bigint CHECK (token_limit BETWEEN 1 AND 9007199254740991);
