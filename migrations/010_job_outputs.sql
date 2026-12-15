ALTER TABLE public.jobs
    ADD COLUMN live_output boolean NOT NULL DEFAULT false,
    ADD COLUMN output_sequence integer NOT NULL DEFAULT 0 CHECK (output_sequence BETWEEN 0 AND 524288),
    ADD COLUMN stdout_size integer NOT NULL DEFAULT 0 CHECK (stdout_size BETWEEN 0 AND 262144),
    ADD COLUMN stderr_size integer NOT NULL DEFAULT 0 CHECK (stderr_size BETWEEN 0 AND 262144);

CREATE TABLE public.job_outputs (
    job_id uuid NOT NULL REFERENCES public.jobs(id),
    sequence_number integer NOT NULL CHECK (sequence_number BETWEEN 1 AND 524288),
    stream text NOT NULL CHECK (stream IN ('stdout', 'stderr')),
    content bytea NOT NULL CHECK (octet_length(content) BETWEEN 1 AND 32768),
    PRIMARY KEY (job_id, sequence_number)
);
