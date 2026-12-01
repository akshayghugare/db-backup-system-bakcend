"use strict";

/**
 * Plans ↔ Stripe Product catalog.
 *
 *  - STRIPE_PRICE_ID (optional): the main plan uses this Stripe price. Its amount, currency and interval are read
 *    from Stripe at startup, so the website always shows exactly what Stripe charges.
 *  - A plan without a Stripe price gets a product + recurring price created in your Stripe catalog the first time
 *    it is needed (no more one-off inline prices), so subscriptions, invoices and the customer portal all show it.
 *  - Stripe prices cannot be edited. When an admin changes a plan's price or billing period, a NEW price is created
 *    on the same product and made its default; existing subscribers stay on the old price (normal Stripe behaviour).
 */

const config = require("../config");
const { pool } = require("../db");
const { AppError } = require("../errors");
const { isConfigured, stripeRequest } = require("./stripe.client");

const SUPPORTED_CURRENCIES = ["INR"];
const PRICE_ID_PATTERN = /^price_[A-Za-z0-9]+$/;
const log = (text) => console.log(`[${new Date().toISOString()}] ${text}`);
const idOf = (value) => (typeof value === "string" ? value : value?.id ?? null);

/** Problems with the Stripe settings (shown in the server log at startup and to admins). */
const configProblems = () => {
  const { secretKey, publishableKey, webhookSecret, priceId } = config.stripe;
  const problems = [];
  const modeOf = (key) => (/_test_/.test(key) ? "test" : /_live_/.test(key) ? "live" : null);
  if (!secretKey) problems.push("STRIPE_SECRET_KEY is not set — payments are off.");
  else if (!/^(sk|rk)_(test|live)_/.test(secretKey)) problems.push("STRIPE_SECRET_KEY should start with sk_test_ / sk_live_ (or rk_ for a restricted key).");
  if (publishableKey && !/^pk_(test|live)_/.test(publishableKey)) problems.push("STRIPE_PUBLISHABLE_KEY should start with pk_test_ or pk_live_.");
  if (secretKey && publishableKey && modeOf(secretKey) && modeOf(publishableKey) && modeOf(secretKey) !== modeOf(publishableKey)) {
    problems.push(`STRIPE_SECRET_KEY is a ${modeOf(secretKey)} key but STRIPE_PUBLISHABLE_KEY is a ${modeOf(publishableKey)} key — use keys from the same mode.`);
  }
  if (secretKey && !webhookSecret) problems.push("STRIPE_WEBHOOK_SECRET is not set — renewals, failed payments and cancellations will only be picked up when users visit (set up the webhook).");
  else if (webhookSecret && !/^whsec_/.test(webhookSecret)) problems.push("STRIPE_WEBHOOK_SECRET should start with whsec_.");
  if (priceId && !PRICE_ID_PATTERN.test(priceId)) problems.push("STRIPE_PRICE_ID should look like price_… (not the product id prod_…).");
  return problems;
};

const planRow = async (id) => {
  const { rows } = await pool.query(`SELECT * FROM subscription_plans WHERE id = $1`, [id]);
  if (!rows[0]) throw new AppError("Plan not found", 404);
  return rows[0];
};

/** Reads a Stripe price and checks it can be used for a subscription plan. */
const fetchUsablePrice = async (priceId) => {
  if (!PRICE_ID_PATTERN.test(String(priceId))) throw new AppError("A Stripe price id looks like price_… (copy it from the price row, not the product).", 422);
  const price = await stripeRequest("GET", `/prices/${encodeURIComponent(priceId)}`);
  if (!price.active) throw new AppError("This Stripe price is archived. Use an active price.", 422);
  if (!price.recurring) throw new AppError("This Stripe price is one-time. Subscriptions need a recurring price (e.g. per month).", 422);
  if (price.unit_amount === null || price.unit_amount === undefined) throw new AppError("Tiered/metered Stripe prices are not supported. Use a flat recurring price.", 422);
  const currency = String(price.currency).toUpperCase();
  if (!SUPPORTED_CURRENCIES.includes(currency)) throw new AppError(`This Stripe price is in ${currency}; only ${SUPPORTED_CURRENCIES.join(", ")} is supported for now.`, 422);
  if (!["week", "month", "year"].includes(price.recurring.interval)) throw new AppError("Only weekly, monthly or yearly prices are supported.", 422);
  return price;
};

/** Links a plan to an existing Stripe price and copies its amount, currency and interval. Returns the plan row. */
const linkPrice = async (planId, priceId) => {
  const price = await fetchUsablePrice(priceId);
  const { rows } = await pool.query(
    `UPDATE subscription_plans
        SET stripe_price_id = $2, stripe_product_id = $3, amount_minor = $4, currency = $5, billing_interval = $6, interval_count = $7, updated_at = now()
      WHERE id = $1 RETURNING *`,
    [planId, price.id, idOf(price.product), price.unit_amount, String(price.currency).toUpperCase(), price.recurring.interval, price.recurring.interval_count || 1]
  );
  if (!rows[0]) throw new AppError("Plan not found", 404);
  log(`Plan "${rows[0].name}" linked to Stripe price ${price.id} (${String(price.currency).toUpperCase()} ${price.unit_amount / 100} / ${price.recurring.interval})`);
  return rows[0];
};

const createPrice = (productId, plan) =>
  stripeRequest("POST", "/prices", {
    product: productId,
    currency: plan.currency.toLowerCase(),
    unit_amount: plan.amount_minor,
    recurring: { interval: plan.billing_interval, interval_count: plan.interval_count || 1 },
    nickname: plan.name,
    metadata: { plan_id: plan.id },
  });

/** Returns the plan's Stripe price id, creating the product and price in Stripe if the plan has none yet. */
const ensurePlanPrice = async (plan) => {
  if (plan.stripe_price_id) return plan.stripe_price_id;
  let productId = plan.stripe_product_id;
  if (!productId) {
    const product = await stripeRequest("POST", "/products", {
      name: `DB Backup & Restore — ${plan.name}`,
      ...(plan.description ? { description: plan.description } : {}),
      metadata: { plan_id: plan.id },
    });
    productId = product.id;
  }
  const price = await createPrice(productId, plan);
  await stripeRequest("POST", `/products/${encodeURIComponent(productId)}`, { default_price: price.id }).catch(() => undefined);
  await pool.query(`UPDATE subscription_plans SET stripe_product_id = $2, stripe_price_id = $3, updated_at = now() WHERE id = $1`, [plan.id, productId, price.id]);
  log(`Created Stripe price ${price.id} for plan "${plan.name}"`);
  return price.id;
};

/**
 * The plan's price or billing period changed: create a new Stripe price on the same product and make it the
 * product's default. Returns { stripe_product_id, stripe_price_id } to store. Existing subscriptions keep their price.
 */
const replacePrice = async (plan) => {
  if (!plan.stripe_product_id) return null; // not in Stripe yet — created on first checkout
  const price = await createPrice(plan.stripe_product_id, plan);
  await stripeRequest("POST", `/products/${encodeURIComponent(plan.stripe_product_id)}`, { default_price: price.id }).catch(() => undefined);
  log(`New Stripe price ${price.id} for plan "${plan.name}" (${plan.currency} ${plan.amount_minor / 100} / ${plan.billing_interval})`);
  return { stripe_product_id: plan.stripe_product_id, stripe_price_id: price.id };
};

/** STRIPE_PRICE_ID → the main plan (startup). Keeps the plan's amount/interval equal to what Stripe charges. */
const syncConfiguredPrice = async () => {
  const priceId = config.stripe.priceId;
  if (!priceId || !isConfigured()) return null;
  const linked = await pool.query(`SELECT id FROM subscription_plans WHERE stripe_price_id = $1 LIMIT 1`, [priceId]);
  let target = linked.rows[0]?.id;
  if (!target) {
    const main = await pool.query(
      `SELECT id FROM subscription_plans ORDER BY (id = '00000000-0000-4000-8000-000000000001') DESC, is_active DESC, is_featured DESC, sort_order LIMIT 1`
    );
    target = main.rows[0]?.id;
  }
  if (!target) return null;
  const row = await linkPrice(target, priceId);
  await pool.query(`UPDATE subscription_plans SET is_active = true WHERE id = $1`, [target]);
  return row;
};

module.exports = { PRICE_ID_PATTERN, configProblems, ensurePlanPrice, fetchUsablePrice, linkPrice, planRow, replacePrice, syncConfiguredPrice };
