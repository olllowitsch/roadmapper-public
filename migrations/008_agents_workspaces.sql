CREATE TABLE public.agents (
    id uuid PRIMARY KEY,
    name text NOT NULL CHECK (octet_length(name) BETWEEN 1 AND 200),
    hostname text NOT NULL UNIQUE CHECK (octet_length(hostname) BETWEEN 1 AND 253),
    agent_version text NOT NULL DEFAULT '',
    os_info text NOT NULL DEFAULT '',
    executors jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(executors) = 'array'),
    enabled boolean NOT NULL DEFAULT true,
    token_sha256 bytea NOT NULL UNIQUE CHECK (octet_length(token_sha256) = 32),
    last_seen_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.workspaces (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    project_id uuid NOT NULL REFERENCES public.projects(id) ON DELETE RESTRICT,
    agent_id uuid NOT NULL REFERENCES public.agents(id) ON DELETE RESTRICT,
    name text NOT NULL CHECK (octet_length(name) BETWEEN 1 AND 200),
    working_directory text NOT NULL CHECK (octet_length(working_directory) BETWEEN 1 AND 1024),
    repository_path text CHECK (octet_length(repository_path) BETWEEN 1 AND 1024),
    main_branch text CHECK (octet_length(main_branch) BETWEEN 1 AND 255),
    primary_workspace boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX workspaces_project_id_idx ON public.workspaces (project_id);
CREATE INDEX workspaces_agent_id_idx ON public.workspaces (agent_id);
CREATE UNIQUE INDEX workspaces_one_primary_per_project
    ON public.workspaces (project_id) WHERE primary_workspace;
