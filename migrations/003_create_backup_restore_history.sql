-- migrate:up
CREATE TABLE backup_restore_history (
  id uuid PRIMARY KEY,
  job_id uuid UNIQUE REFERENCES backup_jobs(id) ON DELETE SET NULL,
  user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  user_name varchar(100) NOT NULL,
  user_email varchar(254) NOT NULL,

  status varchar(20) NOT NULL,
  mode varchar(20) NOT NULL,
  overwrite boolean NOT NULL DEFAULT false,

  source_host varchar(255) NOT NULL,
  source_port integer NOT NULL,
  source_database varchar(63) NOT NULL,
  source_ssl boolean NOT NULL DEFAULT false,
  source_server_version varchar(100),

  destination_host varchar(255) NOT NULL,
  destination_port integer NOT NULL,
  destination_database varchar(63) NOT NULL,
  destination_server_version varchar(100),
  destination_was_empty boolean,
  destination_replaced_tables integer,

  selected_tables jsonb NOT NULL DEFAULT '[]'::jsonb,
  auto_included_tables jsonb NOT NULL DEFAULT '[]'::jsonb,
  tables_total integer,
  tables_with_data integer,
  rows_copied bigint,
  bytes_copied bigint,
  summary jsonb,

  error_message text,
  started_at timestamptz,
  finished_at timestamptz,
  duration_ms bigint,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT backup_restore_history_status_check CHECK (status IN ('PENDING', 'IN_PROGRESS', 'COMPLETED', 'FAILED')),
  CONSTRAINT backup_restore_history_mode_check CHECK (mode IN ('FULL', 'SELECTED'))
);

CREATE INDEX backup_restore_history_created_idx ON backup_restore_history (created_at DESC);
CREATE INDEX backup_restore_history_user_created_idx ON backup_restore_history (user_id, created_at DESC);
CREATE INDEX backup_restore_history_source_idx ON backup_restore_history (source_database, created_at DESC);
CREATE INDEX backup_restore_history_destination_idx ON backup_restore_history (destination_database, created_at DESC);
CREATE INDEX backup_restore_history_status_idx ON backup_restore_history (status, created_at DESC);

COMMENT ON TABLE backup_restore_history IS 'One row per backup & restore run: who ran it, which database was backed up, which local database it was restored into, and the outcome. Database passwords and user names are never stored.';

-- migrate:down
DROP TABLE IF EXISTS backup_restore_history;
