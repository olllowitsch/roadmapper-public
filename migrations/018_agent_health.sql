CREATE TABLE public.agent_health (
    agent_id uuid PRIMARY KEY REFERENCES public.agents(id) ON DELETE CASCADE,
    observed_at timestamptz NOT NULL,
    cpu_percent real CHECK (cpu_percent BETWEEN 0 AND 100),
    memory_total bigint CHECK (memory_total > 0),
    memory_available bigint CHECK (memory_available >= 0),
    disk_info jsonb NOT NULL CHECK (jsonb_typeof(disk_info) = 'array'),
    system_info jsonb NOT NULL CHECK (jsonb_typeof(system_info) = 'object'),
    CHECK (memory_available <= memory_total)
);
