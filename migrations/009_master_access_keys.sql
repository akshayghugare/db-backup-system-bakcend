-- migrate:up
-- Owner-only master keys. Managed ONLY directly in the database: no API, admin screen or form can read, create or
-- change them. Entering an active key in the license key box gives that account permanent full access
-- (no subscription, no device limit). Add yours with:
--   INSERT INTO master_access_keys (key_value, label) VALUES ('<your secret key>', 'Owner');
-- Change it:  UPDATE master_access_keys SET key_value = '<new key>' WHERE id = 1;   (accounts that used it keep access)
-- Turn off:   UPDATE master_access_keys SET is_active = false WHERE id = 1;          (removes access from those accounts)
CREATE TABLE IF NOT EXISTS master_access_keys (
  id serial PRIMARY KEY,
  key_value text NOT NULL,
  label varchar(100),
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz
);

ALTER TABLE users ADD COLUMN IF NOT EXISTS master_key_id integer REFERENCES master_access_keys(id) ON DELETE SET NULL;
ALTER TABLE users ADD COLUMN IF NOT EXISTS master_access_at timestamptz;

-- migrate:down
ALTER TABLE users DROP COLUMN IF EXISTS master_access_at;
ALTER TABLE users DROP COLUMN IF EXISTS master_key_id;
DROP TABLE IF EXISTS master_access_keys;
