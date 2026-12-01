"use strict";

/**
 * Stripe subscriptions for user accounts.
 *
 *  Checkout  → POST /api/billing/checkout creates a Stripe Checkout page for a plan, tied to the user's account.
 *  Return    → POST /api/billing/sync reads the finished Checkout session from Stripe (premium shows at once,
 *              even before the webhook arrives).
 *  Webhooks  → POST /api/stripe/webhook (signed) keeps subscriptions and payments in sync: renewals, failed
 *              payments, cancellations and expiry. Every object is re-read from the Stripe API, so events that
 *              arrive late or out of order can never roll a subscription back to an older state.
 *  Manage    → POST /api/billing/portal opens Stripe's customer portal (change card, cancel, invoices).
 */

const crypto = require("node:crypto");

const { pool } = require("../db");
const { AppError } = require("../errors");
const entitlementService = require("./entitlement.service");
const licenseService = require("./license.service");
const catalog = require("./stripe-catalog.service");
const { subscriptionIsPremium } = require("./subscription-status");
const { isConfigured, stripeRequest, verifyWebhook } = require("./stripe.client");

const SUPPORTED_CURRENCIES = ["INR"]; // add more here later (multi-currency)
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SESSION_ID_PATTERN = /^cs_(test|live)_[A-Za-z0-9]{10,250}$/;
const log = (message) => console.log(`[${new Date().toISOString()}] ${message}`);
const fromUnix = (seconds) => (seconds ? new Date(seconds * 1000).toISOString() : null);
const idOf = (value) => (typeof value === "string" ? value : value?.id ?? null);

/* ------------------------------------------------------------------ */
/* Plans                                                               */
/* ------------------------------------------------------------------ */

const serializePlan = (row) => ({
  id: row.id,
  name: row.name,
  description: row.description,
  currency: row.currency,
  amount: row.amount_minor / 100,
  amount_minor: row.amount_minor,
  interval: row.billing_interval,
  interval_count: row.interval_count,
  benefits: row.benefits ?? [],
  is_active: row.is_active,
  is_featured: row.is_featured,
  sort_order: row.sort_order,
  stripe_price_id: row.stripe_price_id ?? null,
  stripe_product_id: row.stripe_product_id ?? null,
  created_at: row.created_at,
  updated_at: row.updated_at,
});

const listPlans = async ({ activeOnly = true } = {}) => {
  const { rows } = await pool.query(
    `SELECT * FROM subscription_plans ${activeOnly ? "WHERE is_active" : ""} ORDER BY is_active DESC, sort_order, amount_minor`
  );
  return rows.map(serializePlan);
};

const highlightedPromotion = async () => {
  const { rows } = await pool.query(
    `SELECT code, description, percent_off, amount_off_minor, currency, duration, duration_in_months, expires_at
       FROM promotions
      WHERE is_active AND is_highlighted AND (expires_at IS NULL OR expires_at > now())
      ORDER BY created_at DESC LIMIT 1`
  );
  const row = rows[0];
  if (!row) return null;
  return {
    code: row.code,
    description: row.description,
    percent_off: row.percent_off === null ? null : Number(row.percent_off),
    amount_off: row.amount_off_minor === null ? null : row.amount_off_minor / 100,
    currency: row.currency,
    duration: row.duration,
    duration_in_months: row.duration_in_months,
    expires_at: row.expires_at,
  };
};

/* ------------------------------------------------------------------ */
/* Syncing Stripe objects into the database                            */
/* ------------------------------------------------------------------ */

const userIdForCustomer = async (customerId, db = pool) => {
  if (!customerId) return null;
  const { rows } = await db.query(`SELECT id FROM users WHERE stripe_customer_id = $1`, [customerId]);
  return rows[0]?.id ?? null;
};

/** Writes a Stripe subscription object into `subscriptions` (insert or update). Returns the row. */
const upsertSubscription = async (sub, hints = {}) => {
  const customerId = idOf(sub.customer);
  const userId = hints.userId || sub.metadata?.user_id || (await userIdForCustomer(customerId));
  if (!userId) {
    log(`Stripe subscription ${sub.id} has no matching user — skipped.`);
    return null;
  }
  const exists = await pool.query(`SELECT id FROM users WHERE id = $1`, [userId]);
  if (!exists.rows[0]) return null;

  const item = sub.items?.data?.[0];
  const price = item?.price ?? {};
  const rawPlanId = hints.planId || sub.metadata?.plan_id || null;
  let planId = UUID_PATTERN.test(String(rawPlanId)) ? rawPlanId : null;
  if (!planId && price.id) {
    // e.g. changed in the Stripe customer portal: find the plan by its Stripe price
    const byPrice = await pool.query(`SELECT id FROM subscription_plans WHERE stripe_price_id = $1 LIMIT 1`, [price.id]).catch(() => ({ rows: [] }));
    planId = byPrice.rows[0]?.id ?? null;
  }
  let planName = price.nickname || null;
  if (planId) {
    const plan = await pool.query(`SELECT name FROM subscription_plans WHERE id = $1`, [planId]).catch(() => ({ rows: [] }));
    planName = plan.rows[0]?.name ?? planName;
  }
  const periodStart = sub.current_period_start ?? item?.current_period_start;
  const periodEnd = sub.current_period_end ?? item?.current_period_end;

  const { rows } = await pool.query(
    `INSERT INTO subscriptions (id, user_id, plan_id, stripe_subscription_id, stripe_customer_id, status, plan_name, currency, amount_minor,
                                billing_interval, interval_count, current_period_start, current_period_end, cancel_at_period_end,
                                canceled_at, ended_at)
     VALUES ($1, $2, (SELECT id FROM subscription_plans WHERE id = $3), $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
     ON CONFLICT (stripe_subscription_id) DO UPDATE SET
       status = EXCLUDED.status, stripe_customer_id = EXCLUDED.stripe_customer_id,
       plan_id = coalesce(EXCLUDED.plan_id, subscriptions.plan_id), plan_name = coalesce(EXCLUDED.plan_name, subscriptions.plan_name),
       currency = EXCLUDED.currency, amount_minor = EXCLUDED.amount_minor, billing_interval = EXCLUDED.billing_interval,
       interval_count = EXCLUDED.interval_count, current_period_start = EXCLUDED.current_period_start,
       current_period_end = EXCLUDED.current_period_end, cancel_at_period_end = EXCLUDED.cancel_at_period_end,
       canceled_at = EXCLUDED.canceled_at, ended_at = EXCLUDED.ended_at, updated_at = now()
     RETURNING *`,
    [
      crypto.randomUUID(),
      userId,
      planId,
      sub.id,
      customerId,
      sub.status,
      planName,
      String(price.currency || "").toUpperCase() || null,
      price.unit_amount ?? null,
      price.recurring?.interval ?? null,
      price.recurring?.interval_count ?? null,
      fromUnix(periodStart),
      fromUnix(periodEnd),
      Boolean(sub.cancel_at_period_end),
      fromUnix(sub.canceled_at),
      fromUnix(sub.ended_at),
    ]
  );
  // Every paid-up subscription has a license key bound to the account (renewals keep the same key).
  if (rows[0] && subscriptionIsPremium(rows[0])) {
    await licenseService.ensureLicense(rows[0].user_id, rows[0].id).catch((error) => log(`Could not issue a license key: ${error.message}`));
  }
  return rows[0];
};

/** Records a Stripe invoice as a paid or failed payment (insert or update). */
const recordInvoice = async (invoice, status) => {
  if (!invoice?.id) return null;
  const subscriptionId = idOf(invoice.subscription) ?? idOf(invoice.parent?.subscription_details?.subscription);
  const sub = subscriptionId
    ? (await pool.query(`SELECT id, user_id FROM subscriptions WHERE stripe_subscription_id = $1`, [subscriptionId])).rows[0]
    : null;
  const userId = sub?.user_id ?? (await userIdForCustomer(idOf(invoice.customer)));
  if (!userId && !sub) {
    log(`Stripe invoice ${invoice.id} has no matching user — skipped.`);
    return null;
  }
  const line = invoice.lines?.data?.[0];
  const discount = (invoice.total_discount_amounts || []).reduce((sum, item) => sum + (item.amount || 0), 0);
  // Revenue = the invoice total (after discounts). amount_paid can be 0 when a customer credit balance covered it.
  const amount = invoice.total ?? (status === "paid" ? invoice.amount_paid : invoice.amount_due) ?? 0;
  const failure = status === "failed" ? invoice.last_finalization_error?.message || "The card payment failed. Stripe will retry." : null;

  const { rows } = await pool.query(
    `INSERT INTO payments (id, user_id, subscription_id, stripe_invoice_id, stripe_subscription_id, status, amount_minor, discount_minor,
                           currency, description, invoice_url, period_start, period_end, paid_at, failure_message)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
     ON CONFLICT (stripe_invoice_id) DO UPDATE SET
       -- a failed invoice that is paid later becomes paid; a paid one never turns back into failed
       status = CASE WHEN payments.status = 'paid' THEN 'paid' ELSE EXCLUDED.status END,
       -- Stripe is the source of truth for the amount, except that a failed retry never overwrites a paid record
       amount_minor = CASE WHEN payments.status = 'paid' AND EXCLUDED.status <> 'paid' THEN payments.amount_minor ELSE EXCLUDED.amount_minor END,
       paid_at = coalesce(payments.paid_at, EXCLUDED.paid_at),
       invoice_url = coalesce(EXCLUDED.invoice_url, payments.invoice_url),
       failure_message = CASE WHEN payments.status = 'paid' OR EXCLUDED.status = 'paid' THEN NULL ELSE EXCLUDED.failure_message END,
       updated_at = now()
     RETURNING *`,
    [
      crypto.randomUUID(),
      userId,
      sub?.id ?? null,
      invoice.id,
      subscriptionId,
      status,
      amount ?? 0,
      discount,
      String(invoice.currency || "inr").toUpperCase(),
      (line?.description || "Subscription").slice(0, 200),
      invoice.hosted_invoice_url || null,
      fromUnix(line?.period?.start),
      fromUnix(line?.period?.end),
      status === "paid" ? fromUnix(invoice.status_transitions?.paid_at) ?? new Date().toISOString() : null,
      failure,
    ]
  );
  return rows[0];
};

const fetchSubscription = (id) => stripeRequest("GET", `/subscriptions/${encodeURIComponent(id)}`, { expand: ["latest_invoice"] });

/** Re-reads a subscription from Stripe (used when its paid period has passed but no renewal webhook arrived). */
const refreshSubscription = async (row) => {
  if (!isConfigured()) return null;
  const sub = await fetchSubscription(row.stripe_subscription_id);
  const updated = await upsertSubscription(sub, { userId: row.user_id });
  if (sub.latest_invoice?.status === "paid") await recordInvoice(sub.latest_invoice, "paid");
  return updated;
};
entitlementService.setRefreshHook(refreshSubscription);

/* ------------------------------------------------------------------ */
/* Checkout, return and customer portal                                */
/* ------------------------------------------------------------------ */

const ensureCustomer = async (user) => {
  const { rows } = await pool.query(`SELECT stripe_customer_id FROM users WHERE id = $1`, [user.id]);
  if (rows[0]?.stripe_customer_id) return rows[0].stripe_customer_id;
  const customer = await stripeRequest("POST", "/customers", { email: user.email, name: user.name, metadata: { user_id: user.id } });
  const saved = await pool.query(
    `UPDATE users SET stripe_customer_id = $2 WHERE id = $1 AND stripe_customer_id IS NULL RETURNING stripe_customer_id`,
    [user.id, customer.id]
  );
  if (saved.rows[0]) return customer.id;
  return (await pool.query(`SELECT stripe_customer_id FROM users WHERE id = $1`, [user.id])).rows[0].stripe_customer_id;
};

const findPromotion = async (code) => {
  const { rows } = await pool.query(
    `SELECT stripe_promotion_code_id FROM promotions
      WHERE upper(code) = upper($1) AND is_active AND (expires_at IS NULL OR expires_at > now()) AND stripe_promotion_code_id IS NOT NULL`,
    [code]
  );
  if (!rows[0]) throw new AppError("This promotion code is not valid or has expired.", 422, "INVALID_PROMOTION");
  return rows[0].stripe_promotion_code_id;
};

const createCheckout = async (user, { planId, promotionCode, origin, fromDesktop = false }) => {
  if (user.role === "admin") throw new AppError("Admin accounts already have every feature.", 422);
  const entitlement = await entitlementService.getEntitlement(user);
  if (entitlement.subscription?.is_premium) {
    throw new AppError("You already have an active subscription. Manage it from Plans & billing.", 409, "ALREADY_SUBSCRIBED");
  }
  const { rows } = await pool.query(`SELECT * FROM subscription_plans WHERE id = $1 AND is_active`, [planId]);
  const plan = rows[0];
  if (!plan) throw new AppError("This plan is not available any more. Pick another one.", 404);

  const code = typeof promotionCode === "string" ? promotionCode.trim() : "";
  const discounts = code ? [{ promotion_code: await findPromotion(code) }] : null;
  const customer = await ensureCustomer(user);
  // The plan's price in your Stripe Product catalog (created there if the plan has none yet).
  const priceId = await catalog.ensurePlanPrice(plan);

  const session = await stripeRequest("POST", "/checkout/sessions", {
    mode: "subscription",
    customer,
    client_reference_id: user.id,
    line_items: [{ price: priceId, quantity: 1 }],
    ...(discounts ? { discounts } : { allow_promotion_codes: true }),
    metadata: { user_id: user.id, plan_id: plan.id },
    subscription_data: { metadata: { user_id: user.id, plan_id: plan.id } },
    // Desktop app: payment happens in the browser; the app confirms it itself, the browser just says "go back".
    success_url: fromDesktop
      ? `${origin}/checkout/complete?session_id={CHECKOUT_SESSION_ID}`
      : `${origin}/billing?checkout=success&session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: fromDesktop ? `${origin}/checkout/complete?cancelled=1` : `${origin}/billing?checkout=cancelled`,
  });
  if (!session?.url) throw new AppError("The payment page could not be created. Please try again.", 502);
  log(`Checkout started by ${user.email} for plan "${plan.name}"${fromDesktop ? " (desktop app)" : ""}`);
  return { url: session.url, session_id: session.id };
};

/** Called when Stripe sends the user back: verifies the session belongs to them and is paid, then saves it. */
const syncCheckout = async (user, sessionId, device = undefined) => {
  if (typeof sessionId !== "string" || !SESSION_ID_PATTERN.test(sessionId)) throw new AppError("That payment reference is not valid.", 400);
  const session = await stripeRequest("GET", `/checkout/sessions/${encodeURIComponent(sessionId)}`, {
    expand: ["subscription", "subscription.latest_invoice"],
  });
  if ((session.client_reference_id || session.metadata?.user_id) !== user.id) throw new AppError("This payment belongs to another account.", 403);
  if (session.mode !== "subscription") throw new AppError("This payment is not a subscription.", 400);
  if (session.status !== "complete") {
    throw new AppError("This payment is not complete yet. If you just paid, wait a few seconds and reload.", 402, "PAYMENT_PENDING");
  }
  const sub = session.subscription;
  if (sub && typeof sub === "object") {
    await upsertSubscription(sub, { userId: user.id, planId: session.metadata?.plan_id });
    if (sub.latest_invoice && typeof sub.latest_invoice === "object" && sub.latest_invoice.status === "paid") {
      await recordInvoice(sub.latest_invoice, "paid");
    }
  }
  // Bought from the desktop app → this computer is activated right away (within the computer limit).
  if (device?.platform === "desktop") await licenseService.activateOwnDevice(user, device).catch(() => undefined);
  return entitlementService.getEntitlement(user, { refresh: false, ...(device ? { device } : {}) });
};

const createPortal = async (user, origin, { fromDesktop = false } = {}) => {
  const { rows } = await pool.query(`SELECT stripe_customer_id FROM users WHERE id = $1`, [user.id]);
  if (!rows[0]?.stripe_customer_id) throw new AppError("You have no subscription to manage yet.", 404);
  const session = await stripeRequest("POST", "/billing_portal/sessions", { customer: rows[0].stripe_customer_id, return_url: fromDesktop ? `${origin}/checkout/complete?portal=1` : `${origin}/billing` });
  return { url: session.url };
};

/**
 * Switch an active subscription to another plan (upgrade/downgrade). Stripe prorates the difference on the next
 * invoice; the license key stays the same.
 */
const changePlan = async (user, planId) => {
  const entitlement = await entitlementService.getEntitlement(user);
  const current = entitlement.subscription;
  if (!current?.is_premium) throw new AppError("You have no active subscription to change. Subscribe first.", 409, "NO_SUBSCRIPTION");
  const { rows } = await pool.query(`SELECT * FROM subscription_plans WHERE id = $1 AND is_active`, [planId]);
  const plan = rows[0];
  if (!plan) throw new AppError("This plan is not available any more. Pick another one.", 404);
  if (current.plan_id === plan.id) throw new AppError("You are already on this plan.", 409, "SAME_PLAN");

  const stored = await pool.query(`SELECT stripe_subscription_id FROM subscriptions WHERE id = $1`, [current.id]);
  const sub = await stripeRequest("GET", `/subscriptions/${encodeURIComponent(stored.rows[0].stripe_subscription_id)}`);
  const item = sub.items?.data?.[0];
  if (!item) throw new AppError("This subscription cannot be changed here. Use Manage subscription.", 409);
  const priceId = await catalog.ensurePlanPrice(plan);
  const updated = await stripeRequest("POST", `/subscriptions/${encodeURIComponent(sub.id)}`, {
    items: [{ id: item.id, price: priceId }],
    proration_behavior: "create_prorations",
    cancel_at_period_end: false,
    metadata: { user_id: user.id, plan_id: plan.id },
  });
  await upsertSubscription(updated, { userId: user.id, planId: plan.id });
  log(`${user.email} switched to plan "${plan.name}"`);
  return entitlementService.getEntitlement(user, { refresh: false });
};

const serializePayment = (row) => ({
  id: row.id,
  status: row.status,
  amount: row.amount_minor / 100,
  discount: row.discount_minor / 100,
  currency: row.currency,
  description: row.description,
  invoice_url: row.invoice_url,
  period_start: row.period_start,
  period_end: row.period_end,
  paid_at: row.paid_at,
  failure_message: row.failure_message,
  created_at: row.created_at,
  ...(row.user_email ? { user: { id: row.user_id, name: row.user_name, email: row.user_email } } : {}),
});

const listPayments = async (userId, limit = 50) => {
  const { rows } = await pool.query(`SELECT * FROM payments WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2`, [userId, limit]);
  return rows.map(serializePayment);
};

/* ------------------------------------------------------------------ */
/* Webhooks                                                            */
/* ------------------------------------------------------------------ */

const SUBSCRIPTION_EVENTS = new Set([
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "customer.subscription.paused",
  "customer.subscription.resumed",
]);

const handleEvent = async (event) => {
  const object = event.data?.object ?? {};
  if (event.type === "checkout.session.completed" && object.mode === "subscription" && object.subscription) {
    const sub = await fetchSubscription(idOf(object.subscription));
    await upsertSubscription(sub, { userId: object.client_reference_id || object.metadata?.user_id, planId: object.metadata?.plan_id });
    if (sub.latest_invoice?.status === "paid") await recordInvoice(sub.latest_invoice, "paid");
  } else if (SUBSCRIPTION_EVENTS.has(event.type)) {
    await upsertSubscription(await fetchSubscription(object.id));
  } else if (event.type === "invoice.paid" || event.type === "invoice.payment_succeeded") {
    await recordInvoice(await stripeRequest("GET", `/invoices/${encodeURIComponent(object.id)}`), "paid");
  } else if (event.type === "invoice.payment_failed") {
    const invoice = await stripeRequest("GET", `/invoices/${encodeURIComponent(object.id)}`);
    await recordInvoice(invoice, "failed");
    const subscriptionId = idOf(invoice.subscription);
    if (subscriptionId) await upsertSubscription(await fetchSubscription(subscriptionId)); // now past_due
  }
};

const handleWebhook = async (rawBody, signature) => {
  const event = verifyWebhook(rawBody, signature);
  if (!event?.id || !event.type) throw new AppError("Invalid webhook event", 400);
  const seen = await pool.query(`SELECT 1 FROM stripe_events WHERE id = $1`, [event.id]);
  if (seen.rows[0]) return { duplicate: true };
  await handleEvent(event); // throws → 500 → Stripe retries later
  await pool.query(`INSERT INTO stripe_events (id, type) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING`, [event.id, event.type]);
  log(`Stripe webhook handled: ${event.type}`);
  return { duplicate: false };
};

module.exports = {
  SUPPORTED_CURRENCIES,
  changePlan,
  createCheckout,
  createPortal,
  handleWebhook,
  highlightedPromotion,
  listPayments,
  listPlans,
  recordInvoice,
  refreshSubscription,
  serializePayment,
  serializePlan,
  syncCheckout,
  upsertSubscription,
};
