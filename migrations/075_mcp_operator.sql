-- Keep delegation policy separate from general settings writable via MCP.
CREATE TABLE public.mcp_operator_policy (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  mode text NOT NULL DEFAULT 'confirm' CHECK (mode IN ('permit','confirm','deny'))
);
INSERT INTO public.mcp_operator_policy DEFAULT VALUES;

-- A confirmation follows its real browser authorization, including revocation.
CREATE TABLE public.mcp_operator_requests (
  id uuid PRIMARY KEY,
  principal text NOT NULL CHECK (principal ~ '^[0-9a-f]{64}$'),
  action text NOT NULL,
  effect text NOT NULL,
  args jsonb NOT NULL,
  summary jsonb,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  session_id uuid REFERENCES public.operator_sessions ON DELETE CASCADE,
  approved_at timestamptz,
  CHECK ((session_id IS NULL) = (approved_at IS NULL))
);

-- A durable record of dispatch, even if a process exits before returning a result.
-- Only identifiers and an argument digest belong in the permanent log.
CREATE TABLE public.mcp_operator_events (
  id uuid PRIMARY KEY,
  principal text NOT NULL CHECK (principal ~ '^[0-9a-f]{64}$'),
  action text NOT NULL,
  mode text NOT NULL CHECK (mode IN ('permit','confirm')),
  session_id uuid,
  target jsonb NOT NULL,
  args_sha256 text NOT NULL,
  dispatched_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  completed_at timestamptz,
  CHECK ((mode = 'confirm') = (session_id IS NOT NULL))
);
ALTER TABLE public.milestone_runs ADD COLUMN accepted_mcp text
  CHECK (accepted_mcp IS NULL OR (accepted_by IS NULL AND accepted_mcp ~ '^[0-9a-f]{64}$'));

REVOKE ALL ON public.mcp_operator_policy, public.mcp_operator_requests, public.mcp_operator_events FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname='roadmapper-web'
      AND has_table_privilege(oid,'public.jobs','INSERT')) THEN
    GRANT SELECT, UPDATE(mode) ON public.mcp_operator_policy TO "roadmapper-web";
    GRANT SELECT, INSERT, UPDATE(session_id,approved_at), DELETE ON public.mcp_operator_requests TO "roadmapper-web";
    GRANT INSERT, SELECT(id), UPDATE(completed_at) ON public.mcp_operator_events TO "roadmapper-web";
    GRANT UPDATE(accepted_mcp) ON public.milestone_runs TO "roadmapper-web";
  END IF;
END $$;
