-- migrate:up
-- More database engines than PostgreSQL (MySQL, MariaDB, MongoDB, SQL Server, SQLite, Oracle, CockroachDB, Redis).
-- Existing rows are PostgreSQL. Names get longer limits (SQL Server / Oracle names can have up to 128 characters).

ALTER TABLE backup_jobs ADD COLUMN IF NOT EXISTS engine varchar(20) NOT NULL DEFAULT 'postgres';
ALTER TABLE backup_jobs ALTER COLUMN source_database TYPE varchar(128);
ALTER TABLE backup_jobs ALTER COLUMN destination_database TYPE varchar(128);

ALTER TABLE backup_restore_history ADD COLUMN IF NOT EXISTS engine varchar(20) NOT NULL DEFAULT 'postgres';
ALTER TABLE backup_restore_history ALTER COLUMN source_database TYPE varchar(128);
ALTER TABLE backup_restore_history ALTER COLUMN destination_database TYPE varchar(128);
CREATE INDEX IF NOT EXISTS backup_restore_history_engine_idx ON backup_restore_history (engine, created_at DESC);

-- Saved connections: the engine, its extra non-secret settings (e.g. the Oracle service name, the MongoDB auth database,
-- the SQLite file path) and one "target key" per connection (what makes two saved connections the same).
ALTER TABLE saved_connections ADD COLUMN IF NOT EXISTS engine varchar(20) NOT NULL DEFAULT 'postgres';
ALTER TABLE saved_connections ADD COLUMN IF NOT EXISTS options jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE saved_connections ALTER COLUMN database_name TYPE varchar(128);
ALTER TABLE saved_connections ALTER COLUMN db_user TYPE varchar(128);
-- SQLite files have no port (0).
ALTER TABLE saved_connections DROP CONSTRAINT IF EXISTS saved_connections_port_check;
ALTER TABLE saved_connections ADD CONSTRAINT saved_connections_port_check CHECK (port BETWEEN 0 AND 65535);
ALTER TABLE saved_connections ADD COLUMN IF NOT EXISTS target_key text;
UPDATE saved_connections
   SET target_key = 'postgres|' || host || '|' || port || '|' || database_name || '|' || db_user || '|'
 WHERE target_key IS NULL;
ALTER TABLE saved_connections ALTER COLUMN target_key SET NOT NULL;
ALTER TABLE saved_connections DROP CONSTRAINT IF EXISTS saved_connections_unique_target;
CREATE UNIQUE INDEX IF NOT EXISTS saved_connections_user_target_idx ON saved_connections (user_id, target_key);

-- migrate:down
DELETE FROM saved_connections WHERE engine <> 'postgres';
DROP INDEX IF EXISTS saved_connections_user_target_idx;
ALTER TABLE saved_connections
  ADD CONSTRAINT saved_connections_unique_target UNIQUE (user_id, host, port, database_name, db_user);
ALTER TABLE saved_connections DROP COLUMN IF EXISTS target_key;
ALTER TABLE saved_connections DROP CONSTRAINT IF EXISTS saved_connections_port_check;
ALTER TABLE saved_connections ADD CONSTRAINT saved_connections_port_check CHECK (port BETWEEN 1 AND 65535);
ALTER TABLE saved_connections DROP COLUMN IF EXISTS options;
ALTER TABLE saved_connections DROP COLUMN IF EXISTS engine;
DROP INDEX IF EXISTS backup_restore_history_engine_idx;
ALTER TABLE backup_restore_history DROP COLUMN IF EXISTS engine;
ALTER TABLE backup_jobs DROP COLUMN IF EXISTS engine;
