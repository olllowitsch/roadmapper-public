-- NULL keeps pre-upgrade checks inert. Existing table grants cover the new column.
ALTER TABLE public.checkpoint_acceptances ADD COLUMN criterion_state jsonb
    CHECK (criterion_state IS NULL OR jsonb_typeof(criterion_state) = 'object');

-- Keep the existing audit prefix immutable even when active evidence is reset.
CREATE FUNCTION public.keep_criterion_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF EXISTS (
        SELECT FROM jsonb_array_elements(OLD.criterion_state->'history') WITH ORDINALITY AS entry(value, position)
        WHERE entry.value IS DISTINCT FROM (NEW.criterion_state->'history'->(entry.position::integer - 1))
    ) THEN
        RAISE EXCEPTION 'Criterion history is append-only';
    END IF;
    RETURN NEW;
END $$;

CREATE TRIGGER keep_criterion_history BEFORE UPDATE OF criterion_state ON public.checkpoint_acceptances
    FOR EACH ROW EXECUTE FUNCTION public.keep_criterion_history();
