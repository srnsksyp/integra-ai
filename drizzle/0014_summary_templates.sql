-- Existing meetings and series retain the existing general summary format.
ALTER TABLE meetings ADD COLUMN IF NOT EXISTS summary_style text NOT NULL DEFAULT 'general';
ALTER TABLE meetings ADD COLUMN IF NOT EXISTS summary_run_id text;
ALTER TABLE meetings ADD COLUMN IF NOT EXISTS summary_regeneration boolean NOT NULL DEFAULT false;
ALTER TABLE meeting_series ADD COLUMN IF NOT EXISTS summary_style text NOT NULL DEFAULT 'general';
