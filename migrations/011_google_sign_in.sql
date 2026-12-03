-- migrate:up
-- "Continue with Google": the Google account id (the ID token's "sub") linked to a user, and whether the user can
-- also sign in with a password (false for accounts created with Google — they have a random, unknown password).
ALTER TABLE users ADD COLUMN IF NOT EXISTS google_sub varchar(255);
CREATE UNIQUE INDEX IF NOT EXISTS users_google_sub_key ON users (google_sub) WHERE google_sub IS NOT NULL;
ALTER TABLE users ADD COLUMN IF NOT EXISTS password_login boolean NOT NULL DEFAULT true;

-- migrate:down
ALTER TABLE users DROP COLUMN IF EXISTS password_login;
DROP INDEX IF EXISTS users_google_sub_key;
ALTER TABLE users DROP COLUMN IF EXISTS google_sub;
