ALTER TABLE public.checkpoint_revisions
  ADD COLUMN development_plan jsonb,
  ADD COLUMN plan_release jsonb,
  ADD CONSTRAINT checkpoint_plan_shape CHECK (
    (development_plan IS NULL OR jsonb_typeof(development_plan) = 'object')
    AND (plan_release IS NULL OR (development_plan IS NOT NULL AND jsonb_typeof(plan_release) = 'object'))
  );

CREATE FUNCTION public.protect_checkpoint_plan_release() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF OLD.plan_release IS NOT NULL AND
    (NEW.development_plan, NEW.plan_release) IS DISTINCT FROM (OLD.development_plan, OLD.plan_release) THEN
    RAISE EXCEPTION 'A released checkpoint plan is immutable' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER protect_checkpoint_plan_release
  BEFORE UPDATE OF development_plan, plan_release ON public.checkpoint_revisions
  FOR EACH ROW EXECUTE FUNCTION public.protect_checkpoint_plan_release();
