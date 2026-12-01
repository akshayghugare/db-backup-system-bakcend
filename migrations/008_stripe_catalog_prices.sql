-- migrate:up
-- Plans are linked to real Stripe catalog prices (Product catalog in the Stripe Dashboard).
ALTER TABLE subscription_plans ADD COLUMN IF NOT EXISTS stripe_product_id varchar(255);
ALTER TABLE subscription_plans ADD COLUMN IF NOT EXISTS stripe_price_id varchar(255);

-- migrate:down
ALTER TABLE subscription_plans DROP COLUMN IF EXISTS stripe_price_id;
ALTER TABLE subscription_plans DROP COLUMN IF EXISTS stripe_product_id;
