ALTER TABLE public.checkpoint_revisions ADD COLUMN advisory_visual_review text
    CHECK (advisory_visual_review IS NULL OR
      (advisory_visual_review ~ '[^[:space:]]' AND octet_length(advisory_visual_review) <= 32768));

CREATE FUNCTION public.keep_released_visual_review_definition() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
    IF (to_jsonb(OLD) - ARRAY['updated_at', 'discard_reason'])
        IS DISTINCT FROM (to_jsonb(NEW) - ARRAY['updated_at', 'discard_reason'])
       AND (EXISTS (SELECT 1 FROM public.checkpoint_versions cv
                   WHERE cv.id = OLD.checkpoint_version_id AND cv.status <> 'concept')
         OR EXISTS (SELECT 1 FROM public.git_operations g WHERE g.revision_id = OLD.id)) THEN
        RAISE EXCEPTION 'A released visual review definition requires a new revision.'
          USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER keep_released_visual_review_definition BEFORE UPDATE ON public.checkpoint_revisions
FOR EACH ROW WHEN (OLD.advisory_visual_review IS NOT NULL OR NEW.advisory_visual_review IS NOT NULL)
EXECUTE FUNCTION public.keep_released_visual_review_definition();
