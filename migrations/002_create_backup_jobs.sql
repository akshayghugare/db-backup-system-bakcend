-- migrate:up
CREATE TABLE IF NOT EXISTS backup_jobs (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status varchar(20) NOT NULL,
  mode varchar(20) NOT NULL,
  source_database varchar(63) NOT NULL,
  destination_database varchar(63) NOT NULL,
  overwrite boolean NOT NULL DEFAULT false,
  selected_tables integer NOT NULL DEFAULT 0,
  progress jsonb NOT NULL DEFAULT '{}'::jsonb,
  result jsonb,
  error_message text,
  error_status integer,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  finished_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS backup_jobs_user_created_idx ON backup_jobs (user_id, created_at DESC);

ALTER TABLE backup_jobs DROP CONSTRAINT IF EXISTS backup_jobs_status_check;
ALTER TABLE backup_jobs
  ADD CONSTRAINT backup_jobs_status_check CHECK (status IN ('PENDING', 'IN_PROGRESS', 'COMPLETED', 'FAILED'));

ALTER TABLE backup_jobs DROP CONSTRAINT IF EXISTS backup_jobs_mode_check;
ALTER TABLE backup_jobs
  ADD CONSTRAINT backup_jobs_mode_check CHECK (mode IN ('FULL', 'SELECTED'));

-- migrate:down
DROP TABLE IF EXISTS backup_jobs;
