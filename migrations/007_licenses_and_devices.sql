-- migrate:up
-- License keys (issued on purchase, bound to the buyer's account and subscription), device activations,
-- explicit free-plan choice, and runs executed by the desktop app (approved and recorded by the server).

ALTER TABLE users ADD COLUMN IF NOT EXISTS free_plan_activated_at timestamptz;
-- Accounts that exist when this launches keep working without a new choice.
UPDATE users SET free_plan_activated_at = now() WHERE free_plan_activated_at IS NULL;

ALTER TABLE backup_jobs ADD COLUMN IF NOT EXISTS executor varchar(10) NOT NULL DEFAULT 'server';
ALTER TABLE backup_jobs ADD COLUMN IF NOT EXISTS device_id varchar(64);
ALTER TABLE backup_jobs DROP CONSTRAINT IF EXISTS backup_jobs_executor_check;
ALTER TABLE backup_jobs ADD CONSTRAINT backup_jobs_executor_check CHECK (executor IN ('server', 'desktop'));
CREATE INDEX IF NOT EXISTS backup_jobs_device_tier_idx ON backup_jobs (device_id, plan_tier) WHERE device_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS licenses (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  subscription_id uuid REFERENCES subscriptions(id) ON DELETE SET NULL,
  key_hash char(64) NOT NULL UNIQUE,
  key_last4 varchar(8) NOT NULL,
  key_encrypted text,
  status varchar(10) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  revoked_at timestamptz,
  revoked_reason varchar(300),
  revoked_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
-- One usable key per account at a time (a new key revokes the old one).
CREATE UNIQUE INDEX IF NOT EXISTS licenses_one_active_per_user ON licenses (user_id) WHERE status = 'active';

CREATE TABLE IF NOT EXISTS license_activations (
  id uuid PRIMARY KEY,
  license_id uuid NOT NULL REFERENCES licenses(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_id varchar(64) NOT NULL,
  device_name varchar(120),
  platform varchar(10) NOT NULL CHECK (platform IN ('web', 'desktop')),
  activated_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  deactivated_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS license_activations_active_key ON license_activations (license_id, device_id) WHERE deactivated_at IS NULL;
CREATE INDEX IF NOT EXISTS license_activations_user_idx ON license_activations (user_id);

-- migrate:down
DROP TABLE IF EXISTS license_activations;
DROP TABLE IF EXISTS licenses;
DROP INDEX IF EXISTS backup_jobs_device_tier_idx;
ALTER TABLE backup_jobs DROP CONSTRAINT IF EXISTS backup_jobs_executor_check;
ALTER TABLE backup_jobs DROP COLUMN IF EXISTS device_id;
ALTER TABLE backup_jobs DROP COLUMN IF EXISTS executor;
ALTER TABLE users DROP COLUMN IF EXISTS free_plan_activated_at;
