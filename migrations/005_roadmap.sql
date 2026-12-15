CREATE TABLE public.milestones (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    project_id uuid NOT NULL REFERENCES public.projects (id) ON DELETE RESTRICT,
    number integer NOT NULL CHECK (number > 0 AND number % 10 = 0),
    title text NOT NULL,
    description text NOT NULL DEFAULT '',
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT milestones_project_number_key UNIQUE (project_id, number)
);

CREATE TABLE public.checkpoints (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    milestone_id uuid NOT NULL REFERENCES public.milestones (id) ON DELETE RESTRICT,
    number integer NOT NULL CHECK (number > 0 AND number % 10 = 0),
    title text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT checkpoints_milestone_number_key UNIQUE (milestone_id, number)
);

CREATE TABLE public.project_versions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    project_id uuid NOT NULL REFERENCES public.projects (id) ON DELETE RESTRICT,
    version text NOT NULL,
    sequence_number integer NOT NULL CHECK (sequence_number > 0),
    description text NOT NULL DEFAULT '',
    UNIQUE (project_id, version),
    UNIQUE (project_id, sequence_number)
);

CREATE TABLE public.checkpoint_versions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    checkpoint_id uuid NOT NULL REFERENCES public.checkpoints (id) ON DELETE RESTRICT,
    project_version_id uuid NOT NULL REFERENCES public.project_versions (id) ON DELETE RESTRICT,
    status text NOT NULL DEFAULT 'concept' CHECK (status IN ('concept', 'in_progress', 'accepted')),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (checkpoint_id, project_version_id)
);

CREATE TABLE public.checkpoint_revisions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    checkpoint_version_id uuid NOT NULL REFERENCES public.checkpoint_versions (id) ON DELETE RESTRICT,
    revision_number integer NOT NULL CHECK (revision_number > 0),
    goal text NOT NULL,
    initial_situation text NOT NULL,
    scope text NOT NULL,
    out_of_scope text NOT NULL,
    expected_result text NOT NULL,
    acceptance_criteria text NOT NULL,
    practical_test text NOT NULL,
    review_instructions text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (checkpoint_version_id, revision_number)
);
