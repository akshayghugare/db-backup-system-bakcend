-- migrate:up
-- One row per paid Stripe Checkout session for the desktop database-password plan.
-- Only a SHA-256 hash of the generated password is stored; the password itself is shown to the buyer once.
CREATE TABLE IF NOT EXISTS desktop_subscriptions (
  id uuid PRIMARY KEY,
  checkout_session_id varchar(255) NOT NULL UNIQUE,
  stripe_subscription_id varchar(255) NOT NULL,
  stripe_customer_id varchar(255),
  email varchar(254),
  plan varchar(50) NOT NULL,
  currency char(3) NOT NULL,
  amount_minor integer NOT NULL,
  password_hash char(64) UNIQUE,
  password_last4 varchar(8),
  password_issued_at timestamptz,
  activation_count integer NOT NULL DEFAULT 0,
  last_activated_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS desktop_subscriptions_subscription_idx ON desktop_subscriptions (stripe_subscription_id);

-- migrate:down
DROP TABLE IF EXISTS desktop_subscriptions;
