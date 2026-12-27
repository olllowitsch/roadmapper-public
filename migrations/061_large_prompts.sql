-- M160.50: raise the stored prompt from 8 KiB to the technical prompt maximum
-- of 256 KiB UTF-8. This is a resource bound, not a model context or quota.
-- Existing rows already satisfy the narrower rule; no data changes.
DO $$
DECLARE c record;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint
      WHERE conrelid='public.jobs'::regclass AND contype='c'
        AND pg_get_constraintdef(oid) LIKE '%octet_length(prompt)%'
  LOOP
    EXECUTE format('ALTER TABLE public.jobs DROP CONSTRAINT %I', c.conname);
  END LOOP;
END $$;

ALTER TABLE public.jobs ADD CONSTRAINT jobs_prompt_size
    CHECK (octet_length(prompt) BETWEEN 1 AND 262144);
