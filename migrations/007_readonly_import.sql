CREATE TABLE public.readonly_imports (
    project_id uuid PRIMARY KEY REFERENCES public.projects (id) ON DELETE RESTRICT,
    source_id uuid NOT NULL,
    packet_number bigint NOT NULL CHECK (packet_number BETWEEN 1 AND 9007199254740991),
    packet_sha256 text NOT NULL CHECK (packet_sha256 ~ '^[0-9a-f]{64}$')
);
