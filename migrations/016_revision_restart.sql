ALTER TABLE public.checkpoint_revisions ADD COLUMN discard_reason text
    CHECK (length(btrim(discard_reason)) > 0);

ALTER TABLE public.git_operations
    ADD COLUMN replaces_operation_id uuid REFERENCES public.git_operations(id),
    ADD COLUMN expected_base text CHECK (expected_base ~ '^([0-9a-f]{40}|[0-9a-f]{64})$'),
    ADD COLUMN attempt integer NOT NULL DEFAULT 1 CHECK (attempt > 0),
    ADD CHECK ((replaces_operation_id IS NULL) = (expected_base IS NULL)),
    ADD CHECK (expected_base IS NULL OR base_commit IS NULL OR expected_base = base_commit);

CREATE UNIQUE INDEX git_operations_one_replacement ON public.git_operations (replaces_operation_id)
    WHERE replaces_operation_id IS NOT NULL;

-- Shell HELPER has host-level filesystem access under the agent account.
-- Codex HELPER is read-only and conflicts when its configured workspace overlaps either revision.
CREATE FUNCTION public.restart_helper_conflicts(executor text, directory text, old_tree text, new_tree text)
RETURNS boolean LANGUAGE sql IMMUTABLE STRICT AS $$
    SELECT executor = 'shell' OR EXISTS (
        SELECT 1 FROM unnest(ARRAY[old_tree, new_tree]) AS tree
        CROSS JOIN LATERAL (SELECT rtrim(regexp_replace(directory, '/+', '/', 'g'), '/') AS path) normalized
        WHERE path = tree OR starts_with(path, tree || '/') OR starts_with(tree, path || '/')
           OR path ~ '(^|/)\.{1,2}(/|$)'
    );
$$;
