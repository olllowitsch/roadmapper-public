ALTER TABLE public.milestones
    DROP CONSTRAINT milestones_number_check,
    ADD CONSTRAINT milestones_number_check CHECK (number > 0);

ALTER TABLE public.checkpoints
    DROP CONSTRAINT checkpoints_number_check,
    ADD CONSTRAINT checkpoints_number_check CHECK (number > 0);
