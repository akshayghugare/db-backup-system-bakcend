-- migrate:up
-- Freemium + subscriptions: free-use tracking, blocking, plans, Stripe subscriptions, payments and promotions.

ALTER TABLE users ADD COLUMN IF NOT EXISTS email_canonical varchar(254);
ALTER TABLE users ADD COLUMN IF NOT EXISTS blocked_at timestamptz;
ALTER TABLE users ADD COLUMN IF NOT EXISTS blocked_reason varchar(500);
ALTER TABLE users ADD COLUMN IF NOT EXISTS blocked_by uuid REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE users ADD COLUMN IF NOT EXISTS free_uses_reset_at timestamptz;
ALTER TABLE users ADD COLUMN IF NOT EXISTS bonus_free_uses integer NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN IF NOT EXISTS free_limit_reached_at timestamptz;
ALTER TABLE users ADD COLUMN IF NOT EXISTS comp_premium_until timestamptz;
ALTER TABLE users ADD COLUMN IF NOT EXISTS stripe_customer_id varchar(255);
ALTER TABLE users ADD COLUMN IF NOT EXISTS desktop_key_hash char(64);
ALTER TABLE users ADD COLUMN IF NOT EXISTS desktop_key_last4 varchar(8);
ALTER TABLE users ADD COLUMN IF NOT EXISTS desktop_key_issued_at timestamptz;

-- Accounts that exist when the free plan launches start with a full set of free uses (earlier runs do not count).
UPDATE users SET free_uses_reset_at = now() WHERE free_uses_reset_at IS NULL;

-- Same mailbox written differently (Gmail dots, +tags) is treated as one person when registering.
UPDATE users
   SET email_canonical =
       CASE WHEN split_part(lower(email), '@', 2) IN ('gmail.com', 'googlemail.com')
            THEN replace(split_part(split_part(lower(email), '@', 1), '+', 1), '.', '') || '@gmail.com'
            ELSE split_part(split_part(lower(email), '@', 1), '+', 1) || '@' || split_part(lower(email), '@', 2)
       END
 WHERE email_canonical IS NULL;

CREATE INDEX IF NOT EXISTS users_email_canonical_idx ON users (email_canonical);
CREATE UNIQUE INDEX IF NOT EXISTS users_desktop_key_hash_key ON users (desktop_key_hash) WHERE desktop_key_hash IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS users_stripe_customer_key ON users (stripe_customer_id) WHERE stripe_customer_id IS NOT NULL;

-- Which plan a run was made on: 'free' runs count towards the free limit, 'premium' and 'admin' runs do not.
ALTER TABLE backup_jobs ADD COLUMN IF NOT EXISTS plan_tier varchar(10);
CREATE INDEX IF NOT EXISTS backup_jobs_user_tier_idx ON backup_jobs (user_id, plan_tier, created_at);

CREATE TABLE IF NOT EXISTS app_settings (
  key varchar(64) PRIMARY KEY,
  value jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS subscription_plans (
  id uuid PRIMARY KEY,
  name varchar(80) NOT NULL,
  description varchar(300),
  currency char(3) NOT NULL DEFAULT 'INR',
  amount_minor integer NOT NULL CHECK (amount_minor > 0),
  billing_interval varchar(10) NOT NULL DEFAULT 'month' CHECK (billing_interval IN ('week', 'month', 'year')),
  interval_count integer NOT NULL DEFAULT 1 CHECK (interval_count BETWEEN 1 AND 12),
  benefits jsonb NOT NULL DEFAULT '[]'::jsonb,
  is_active boolean NOT NULL DEFAULT true,
  is_featured boolean NOT NULL DEFAULT false,
  sort_order integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO subscription_plans (id, name, description, currency, amount_minor, billing_interval, benefits, is_featured, sort_order)
SELECT '00000000-0000-4000-8000-000000000001', 'Premium', 'Unlimited backups & restores on the website and the desktop app.', 'INR', 1500, 'month',
       '["Unlimited backup & restore runs", "Every feature on the website and the desktop app", "Cancel any time"]'::jsonb, true, 1
 WHERE NOT EXISTS (SELECT 1 FROM subscription_plans);

CREATE TABLE IF NOT EXISTS subscriptions (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plan_id uuid REFERENCES subscription_plans(id) ON DELETE SET NULL,
  stripe_subscription_id varchar(255) NOT NULL UNIQUE,
  stripe_customer_id varchar(255),
  status varchar(30) NOT NULL,
  plan_name varchar(80),
  currency char(3),
  amount_minor integer,
  billing_interval varchar(10),
  interval_count integer,
  current_period_start timestamptz,
  current_period_end timestamptz,
  cancel_at_period_end boolean NOT NULL DEFAULT false,
  canceled_at timestamptz,
  ended_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS subscriptions_user_idx ON subscriptions (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS subscriptions_status_idx ON subscriptions (status);

CREATE TABLE IF NOT EXISTS payments (
  id uuid PRIMARY KEY,
  user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  subscription_id uuid REFERENCES subscriptions(id) ON DELETE SET NULL,
  stripe_invoice_id varchar(255) NOT NULL UNIQUE,
  stripe_subscription_id varchar(255),
  status varchar(20) NOT NULL CHECK (status IN ('paid', 'failed')),
  amount_minor integer NOT NULL,
  discount_minor integer NOT NULL DEFAULT 0,
  currency char(3) NOT NULL,
  description varchar(200),
  invoice_url text,
  period_start timestamptz,
  period_end timestamptz,
  paid_at timestamptz,
  failure_message text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS payments_created_idx ON payments (created_at DESC);
CREATE INDEX IF NOT EXISTS payments_user_idx ON payments (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS promotions (
  id uuid PRIMARY KEY,
  code varchar(40) NOT NULL,
  description varchar(200),
  percent_off numeric(5, 2),
  amount_off_minor integer,
  currency char(3),
  duration varchar(10) NOT NULL CHECK (duration IN ('once', 'repeating', 'forever')),
  duration_in_months integer,
  max_redemptions integer,
  expires_at timestamptz,
  is_active boolean NOT NULL DEFAULT true,
  is_highlighted boolean NOT NULL DEFAULT false,
  stripe_coupon_id varchar(255),
  stripe_promotion_code_id varchar(255),
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT promotions_discount_check CHECK ((percent_off IS NULL) <> (amount_off_minor IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS promotions_code_key ON promotions (upper(code));

-- Stripe webhook events already handled (Stripe may deliver one event more than once).
CREATE TABLE IF NOT EXISTS stripe_events (
  id varchar(255) PRIMARY KEY,
  type varchar(100) NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);

-- migrate:down
DROP TABLE IF EXISTS stripe_events;
DROP TABLE IF EXISTS promotions;
DROP TABLE IF EXISTS payments;
DROP TABLE IF EXISTS subscriptions;
DROP TABLE IF EXISTS subscription_plans;
DROP TABLE IF EXISTS app_settings;
DROP INDEX IF EXISTS backup_jobs_user_tier_idx;
ALTER TABLE backup_jobs DROP COLUMN IF EXISTS plan_tier;
DROP INDEX IF EXISTS users_stripe_customer_key;
DROP INDEX IF EXISTS users_desktop_key_hash_key;
DROP INDEX IF EXISTS users_email_canonical_idx;
ALTER TABLE users DROP COLUMN IF EXISTS desktop_key_issued_at;
ALTER TABLE users DROP COLUMN IF EXISTS desktop_key_last4;
ALTER TABLE users DROP COLUMN IF EXISTS desktop_key_hash;
ALTER TABLE users DROP COLUMN IF EXISTS stripe_customer_id;
ALTER TABLE users DROP COLUMN IF EXISTS comp_premium_until;
ALTER TABLE users DROP COLUMN IF EXISTS free_limit_reached_at;
ALTER TABLE users DROP COLUMN IF EXISTS bonus_free_uses;
ALTER TABLE users DROP COLUMN IF EXISTS free_uses_reset_at;
ALTER TABLE users DROP COLUMN IF EXISTS blocked_by;
ALTER TABLE users DROP COLUMN IF EXISTS blocked_reason;
ALTER TABLE users DROP COLUMN IF EXISTS blocked_at;
ALTER TABLE users DROP COLUMN IF EXISTS email_canonical;
