-- migrate:up
-- Database connections a user saved for reuse ("Saved connections" in Backup FROM / Restore TO).
-- Each row belongs to exactly one user and is only ever listed or read for that user.
-- The database password is stored ENCRYPTED (AES-256-GCM, key from CREDENTIALS_SECRET → LICENSE_SECRET → JWT_SECRET,
-- bound to the row id and user id) and is never part of a list response; it is decrypted only when its owner picks
-- the connection to fill the form.
CREATE TABLE IF NOT EXISTS saved_connections (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  label varchar(100) NOT NULL,
  host varchar(255) NOT NULL,
  port integer NOT NULL CHECK (port BETWEEN 1 AND 65535),
  database_name varchar(63) NOT NULL,
  db_user varchar(63) NOT NULL,
  ssl boolean NOT NULL DEFAULT false,
  password_encrypted text,
  -- Where it was last used: 'from' (Backup FROM) or 'to' (Restore TO); only a hint for sorting in the picker.
  last_side varchar(4) CHECK (last_side IN ('from', 'to')),
  use_count integer NOT NULL DEFAULT 0,
  last_used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT saved_connections_unique_target UNIQUE (user_id, host, port, database_name, db_user)
);

CREATE INDEX IF NOT EXISTS saved_connections_user_recent_idx ON saved_connections (user_id, last_used_at DESC NULLS LAST);

-- History is filtered per user for regular accounts.
CREATE INDEX IF NOT EXISTS backup_restore_history_user_created_idx ON backup_restore_history (user_id, created_at DESC);

-- migrate:down
DROP INDEX IF EXISTS backup_restore_history_user_created_idx;
DROP TABLE IF EXISTS saved_connections;
