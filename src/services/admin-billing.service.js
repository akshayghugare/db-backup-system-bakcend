"use strict";

/** Admin side of billing: analytics, plans, promotions, subscriptions and payments. */

const crypto = require("node:crypto");

const config = require("../config");
const { pool } = require("../db");
const { AppError } = require("../errors");
const billingService = require("./billing.service");
const { serializeSubscription } = require("./entitlement.service");
const catalog = require("./stripe-catalog.service");
const { isConfigured, stripeRequest } = require("./stripe.client");

const PREMIUM_SUB_SQL = `s.status IN ('active', 'trialing', 'past_due') AND (s.current_period_end IS NULL OR s.current_period_end > now() - interval '3 days')`;
const log = (admin, text) => console.log(`[${new Date().toISOString()}] ${admin.email} ${text}`);
const rate = (part, whole) => (whole > 0 ? Math.round((part / whole) * 1000) / 10 : 0);

/* ------------------------------------------------------------------ */
/* Analytics                                                           */
/* ------------------------------------------------------------------ */

const overview = async () => {
  const users = (
    await pool.query(
      `SELECT count(*)::int AS total,
              count(*) FILTER (WHERE approval_status = 'APPROVED')::int AS approved,
              count(*) FILTER (WHERE approval_status = 'PENDING')::int AS pending,
              count(*) FILTER (WHERE blocked_at IS NOT NULL)::int AS blocked,
              count(*) FILTER (WHERE created_at > now() - interval '30 days')::int AS new_30d,
              count(*) FILTER (WHERE free_limit_reached_at IS NOT NULL)::int AS reached_limit,
              count(*) FILTER (WHERE comp_premium_until > now())::int AS complimentary
         FROM users WHERE role <> 'admin'`
    )
  ).rows[0];

  const premiumNow = (
    await pool.query(
      `SELECT count(*)::int AS count FROM users u
        WHERE u.role <> 'admin' AND (u.comp_premium_until > now() OR EXISTS (SELECT 1 FROM subscriptions s WHERE s.user_id = u.id AND ${PREMIUM_SUB_SQL}))`
    )
  ).rows[0].count;

  const tried = (
    await pool.query(`SELECT count(DISTINCT user_id)::int AS count FROM backup_jobs WHERE plan_tier = 'free' AND status = 'COMPLETED'`)
  ).rows[0].count;

  const subs = (
    await pool.query(
      `SELECT count(*) FILTER (WHERE ${PREMIUM_SUB_SQL.replace(/s\./g, "")} AND status <> 'past_due')::int AS active,
              count(*) FILTER (WHERE status = 'past_due')::int AS past_due,
              count(*) FILTER (WHERE ${PREMIUM_SUB_SQL.replace(/s\./g, "")} AND cancel_at_period_end)::int AS canceling,
              count(*) FILTER (WHERE NOT (${PREMIUM_SUB_SQL.replace(/s\./g, "")}))::int AS ended,
              count(DISTINCT user_id)::int AS users_ever
         FROM subscriptions`
    )
  ).rows[0];

  const paying = (
    await pool.query(
      `SELECT count(DISTINCT p.user_id)::int AS paying,
              count(DISTINCT p.user_id) FILTER (WHERE u.free_limit_reached_at IS NOT NULL)::int AS paying_after_limit
         FROM payments p JOIN users u ON u.id = p.user_id WHERE p.status = 'paid'`
    )
  ).rows[0];

  const revenue = (
    await pool.query(
      `SELECT currency,
              coalesce(sum(amount_minor), 0)::bigint AS total,
              coalesce(sum(amount_minor) FILTER (WHERE created_at > now() - interval '30 days'), 0)::bigint AS last_30d,
              coalesce(sum(amount_minor) FILTER (WHERE created_at >= date_trunc('month', now())), 0)::bigint AS this_month,
              count(*)::int AS payments
         FROM payments WHERE status = 'paid' GROUP BY currency ORDER BY currency`
    )
  ).rows.map((row) => ({
    currency: row.currency,
    total: Number(row.total) / 100,
    last_30d: Number(row.last_30d) / 100,
    this_month: Number(row.this_month) / 100,
    payments: row.payments,
  }));

  // Monthly recurring revenue of current subscriptions, normalised to one month.
  const mrr = (
    await pool.query(
      `SELECT currency, coalesce(sum(amount_minor::numeric *
                CASE billing_interval WHEN 'week' THEN 52.0 / 12 WHEN 'year' THEN 1.0 / 12 ELSE 1 END / greatest(interval_count, 1)), 0) AS mrr
         FROM subscriptions s WHERE ${PREMIUM_SUB_SQL} AND currency IS NOT NULL GROUP BY currency`
    )
  ).rows.map((row) => ({ currency: row.currency, amount: Math.round(Number(row.mrr)) / 100 }));

  const failed30 = (
    await pool.query(`SELECT count(*)::int AS count FROM payments WHERE status = 'failed' AND created_at > now() - interval '30 days'`)
  ).rows[0].count;

  const runs = (
    await pool.query(
      `SELECT count(*) FILTER (WHERE plan_tier = 'free')::int AS free,
              count(*) FILTER (WHERE plan_tier = 'premium')::int AS premium,
              count(*) FILTER (WHERE plan_tier = 'admin')::int AS admin
         FROM backup_jobs WHERE status = 'COMPLETED' AND created_at > now() - interval '30 days'`
    )
  ).rows[0];

  const months = (
    await pool.query(
      `WITH m AS (SELECT generate_series(date_trunc('month', now()) - interval '5 months', date_trunc('month', now()), interval '1 month') AS month)
       SELECT to_char(m.month, 'YYYY-MM') AS month,
              (SELECT count(*)::int FROM users u WHERE u.role <> 'admin' AND date_trunc('month', u.created_at) = m.month) AS signups,
              (SELECT count(*)::int FROM (SELECT user_id, min(created_at) AS first FROM payments WHERE status = 'paid' GROUP BY user_id) f
                 WHERE date_trunc('month', f.first) = m.month) AS new_paying,
              (SELECT coalesce(sum(amount_minor), 0)::bigint FROM payments p WHERE p.status = 'paid' AND date_trunc('month', p.created_at) = m.month) AS revenue_minor
         FROM m ORDER BY m.month`
    )
  ).rows.map((row) => ({ month: row.month, signups: row.signups, new_paying: row.new_paying, revenue: Number(row.revenue_minor) / 100 }));

  return {
    payments_enabled: isConfigured(),
    // Desktop app: payments happen on the website (shown instead of a "not configured" warning).
    external_url: isConfigured() ? null : config.billingUrl || null,
    stripe_problems: config.agent.remoteUrl ? [] : catalog.configProblems(),
    users: { ...users, premium: premiumNow, free: Math.max(0, users.total - premiumNow), tried_free: tried },
    subscriptions: subs,
    revenue,
    mrr,
    failed_payments_30d: failed30,
    runs_30d: runs,
    conversion: {
      paying_users: paying.paying,
      // Share of all registered users who have ever paid.
      signup_to_paid_rate: rate(paying.paying, users.total),
      // Of the users who used up their free runs, how many then paid.
      limit_to_paid_rate: rate(paying.paying_after_limit, users.reached_limit),
      // Of the users who tried the product (at least one free run), how many used up the free runs.
      tried_to_limit_rate: rate(users.reached_limit, tried),
    },
    months,
  };
};

/* ------------------------------------------------------------------ */
/* Subscriptions and payments                                          */
/* ------------------------------------------------------------------ */

const SUBSCRIPTION_FILTERS = {
  active: `${PREMIUM_SUB_SQL} AND s.status <> 'past_due'`,
  past_due: `s.status = 'past_due'`,
  canceling: `${PREMIUM_SUB_SQL} AND s.cancel_at_period_end`,
  ended: `NOT (${PREMIUM_SUB_SQL})`,
};

const listSubscriptions = async ({ filter }) => {
  const where = SUBSCRIPTION_FILTERS[filter] ? `WHERE ${SUBSCRIPTION_FILTERS[filter]}` : "";
  const { rows } = await pool.query(
    `SELECT s.*, u.name AS user_name, u.email AS user_email,
            (SELECT coalesce(sum(p.amount_minor), 0)::int FROM payments p WHERE p.subscription_id = s.id AND p.status = 'paid') AS paid_minor
       FROM subscriptions s JOIN users u ON u.id = s.user_id ${where}
      ORDER BY s.created_at DESC LIMIT 500`
  );
  return rows.map((row) => ({
    ...serializeSubscription(row),
    stripe_subscription_id: row.stripe_subscription_id,
    total_paid: row.paid_minor / 100,
    user: { id: row.user_id, name: row.user_name, email: row.user_email },
  }));
};

const listAllPayments = async ({ status }) => {
  const values = [];
  let where = "";
  if (status === "paid" || status === "failed") {
    values.push(status);
    where = "WHERE p.status = $1";
  }
  const { rows } = await pool.query(
    `SELECT p.*, u.name AS user_name, u.email AS user_email FROM payments p LEFT JOIN users u ON u.id = p.user_id ${where}
      ORDER BY p.created_at DESC LIMIT 500`,
    values
  );
  return rows.map(billingService.serializePayment);
};

/** Cancels a subscription in Stripe: at the end of the paid period (default) or immediately. */
const cancelSubscription = async (admin, id, { atPeriodEnd = true } = {}) => {
  const { rows } = await pool.query(`SELECT s.*, u.email FROM subscriptions s JOIN users u ON u.id = s.user_id WHERE s.id = $1`, [id]);
  const row = rows[0];
  if (!row) throw new AppError("Subscription not found", 404);
  const sub = atPeriodEnd
    ? await stripeRequest("POST", `/subscriptions/${encodeURIComponent(row.stripe_subscription_id)}`, { cancel_at_period_end: true })
    : await stripeRequest("DELETE", `/subscriptions/${encodeURIComponent(row.stripe_subscription_id)}`);
  const updated = await billingService.upsertSubscription(sub, { userId: row.user_id });
  log(admin, `cancelled the subscription of ${row.email} ${atPeriodEnd ? "at period end" : "immediately"}`);
  return serializeSubscription(updated);
};

/* ------------------------------------------------------------------ */
/* Plans                                                               */
/* ------------------------------------------------------------------ */

const validatePlan = (input, partial = false) => {
  if (!input || typeof input !== "object") throw new AppError("Send the plan as an object.", 422);
  const plan = {};
  const has = (key) => key in input;
  if (!partial || has("name")) {
    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (name.length < 2 || name.length > 80) throw new AppError("The plan name must be 2 to 80 characters long.", 422);
    plan.name = name;
  }
  if (has("description")) {
    const text = typeof input.description === "string" ? input.description.trim() : "";
    if (text.length > 300) throw new AppError("The description can be at most 300 characters long.", 422);
    plan.description = text || null;
  }
  if (!partial || has("currency")) {
    const currency = String(input.currency || "INR").toUpperCase();
    if (!billingService.SUPPORTED_CURRENCIES.includes(currency)) {
      throw new AppError(`Only ${billingService.SUPPORTED_CURRENCIES.join(", ")} is supported for now.`, 422);
    }
    plan.currency = currency;
  }
  if (!partial || has("amount")) {
    const amount = Number(input.amount);
    if (!Number.isFinite(amount) || amount < 1 || amount > 1_000_000) throw new AppError("The price must be from 1 to 10,00,000.", 422);
    const minor = Math.round(amount * 100);
    if (Math.abs(minor - amount * 100) > 1e-6) throw new AppError("The price can have at most 2 decimals.", 422);
    plan.amount_minor = minor;
  }
  if (!partial || has("interval")) {
    const interval = input.interval || "month";
    if (!["week", "month", "year"].includes(interval)) throw new AppError('The billing interval must be "week", "month" or "year".', 422);
    plan.billing_interval = interval;
  }
  if (has("interval_count")) {
    const count = Number(input.interval_count);
    if (!Number.isInteger(count) || count < 1 || count > 12) throw new AppError("Bill every 1 to 12 intervals.", 422);
    plan.interval_count = count;
  }
  if (has("benefits")) {
    if (!Array.isArray(input.benefits) || input.benefits.length > 10) throw new AppError("Benefits must be a list of up to 10 lines.", 422);
    plan.benefits = input.benefits.map((item) => String(item).trim()).filter(Boolean).map((item) => item.slice(0, 120));
  }
  if (has("stripe_price_id")) {
    const priceId = typeof input.stripe_price_id === "string" ? input.stripe_price_id.trim() : "";
    if (priceId && !catalog.PRICE_ID_PATTERN.test(priceId)) throw new AppError("A Stripe price id looks like price_… (copy it from the price row in the Stripe Dashboard, not the product id prod_…).", 422);
    plan.stripe_price_id = priceId || null;
  }
  if (has("is_active")) plan.is_active = input.is_active === true;
  if (has("is_featured")) plan.is_featured = input.is_featured === true;
  if (has("sort_order")) {
    const order = Number(input.sort_order);
    if (!Number.isInteger(order) || order < 0 || order > 1000) throw new AppError("Sort order must be 0 to 1000.", 422);
    plan.sort_order = order;
  }
  return plan;
};

const savePlanRow = async (id, plan) => {
  const keys = Object.keys(plan);
  const assignments = keys.map((key, index) => `${key} = $${index + 2}`);
  const values = keys.map((key) => (key === "benefits" ? JSON.stringify(plan[key]) : plan[key]));
  const { rows } = await pool.query(
    `UPDATE subscription_plans SET ${assignments.join(", ")}, updated_at = now() WHERE id = $1 RETURNING *`,
    [id, ...values]
  );
  if (!rows[0]) throw new AppError("Plan not found", 404);
  return rows[0];
};

const createPlan = async (admin, input) => {
  const plan = validatePlan(input);
  const id = crypto.randomUUID();
  await pool.query(`INSERT INTO subscription_plans (id, name, currency, amount_minor, billing_interval) VALUES ($1, $2, $3, $4, $5)`, [
    id,
    plan.name,
    plan.currency,
    plan.amount_minor,
    plan.billing_interval,
  ]);
  const { stripe_price_id: linkTo, ...fields } = plan;
  let row = await savePlanRow(id, fields);
  if (linkTo) row = await catalog.linkPrice(id, linkTo); // amount/currency/interval come from Stripe
  else if (isConfigured()) {
    await catalog.ensurePlanPrice(row).catch((error) => console.error(`Could not create the Stripe price for "${row.name}": ${error.message}`));
    row = await catalog.planRow(id);
  }
  if (row.is_featured) await pool.query(`UPDATE subscription_plans SET is_featured = false WHERE id <> $1`, [id]);
  log(admin, `created plan "${row.name}" (${row.currency} ${row.amount_minor / 100} / ${row.billing_interval})`);
  return billingService.serializePlan(row);
};

/**
 * Changing the price only affects new subscriptions — Stripe keeps existing subscribers on the price they signed
 * up for (grandfathering), which is what customers expect.
 */
const updatePlan = async (admin, id, input) => {
  const plan = validatePlan(input, true);
  if (Object.keys(plan).length === 0) throw new AppError("Nothing to change.", 422);
  if (plan.is_active === false) plan.is_featured = false; // an inactive plan cannot be the highlighted one
  const { stripe_price_id: linkTo, ...fields } = plan;
  const before = await catalog.planRow(id);
  if (linkTo !== undefined && linkTo !== before.stripe_price_id) {
    // Link to another existing Stripe price (or unlink with null → a new price is created on the next checkout).
    if (linkTo) await catalog.linkPrice(id, linkTo);
    else await pool.query(`UPDATE subscription_plans SET stripe_price_id = NULL WHERE id = $1`, [id]);
    for (const key of ["amount_minor", "currency", "billing_interval", "interval_count"]) if (linkTo) delete fields[key];
  } else {
    const priceChanged = ["amount_minor", "currency", "billing_interval", "interval_count"].some(
      (key) => key in fields && String(fields[key]) !== String(before[key])
    );
    if (priceChanged && before.stripe_product_id && isConfigured()) {
      // Stripe prices cannot be edited: create a new one on the same product (existing subscribers keep theirs).
      const next = await catalog.replacePrice({ ...before, ...fields });
      if (next) Object.assign(fields, next);
    } else if (priceChanged) {
      fields.stripe_price_id = null; // not in Stripe yet, or Stripe off: a new price is created on the next checkout
    }
  }
  const row = Object.keys(fields).length ? await savePlanRow(id, fields) : await catalog.planRow(id);
  if (plan.is_featured) await pool.query(`UPDATE subscription_plans SET is_featured = false WHERE id <> $1`, [id]);
  log(admin, `updated plan "${row.name}": ${Object.keys(plan).join(", ")}`);
  return billingService.serializePlan(row);
};

/* ------------------------------------------------------------------ */
/* Promotions (Stripe coupons + promotion codes)                       */
/* ------------------------------------------------------------------ */

const serializePromotion = (row, redeemed = null) => ({
  id: row.id,
  code: row.code,
  description: row.description,
  percent_off: row.percent_off === null ? null : Number(row.percent_off),
  amount_off: row.amount_off_minor === null ? null : row.amount_off_minor / 100,
  currency: row.currency,
  duration: row.duration,
  duration_in_months: row.duration_in_months,
  max_redemptions: row.max_redemptions,
  times_redeemed: redeemed,
  expires_at: row.expires_at,
  is_active: row.is_active,
  is_highlighted: row.is_highlighted,
  is_expired: Boolean(row.expires_at && new Date(row.expires_at).getTime() < Date.now()),
  created_at: row.created_at,
});

const listPromotions = async () => {
  const { rows } = await pool.query(`SELECT * FROM promotions ORDER BY created_at DESC`);
  let redeemed = new Map();
  if (isConfigured() && rows.length > 0) {
    try {
      const codes = await stripeRequest("GET", "/promotion_codes", { limit: 100 });
      redeemed = new Map((codes.data || []).map((code) => [code.id, code.times_redeemed]));
    } catch {
      /* show the list without redemption counts */
    }
  }
  return rows.map((row) => serializePromotion(row, redeemed.get(row.stripe_promotion_code_id) ?? null));
};

const createPromotion = async (admin, input) => {
  const code = String(input?.code || "").trim().toUpperCase();
  if (!/^[A-Z0-9_-]{3,40}$/.test(code)) throw new AppError("The code must be 3 to 40 letters, digits, - or _.", 422);
  const description = typeof input.description === "string" ? input.description.trim().slice(0, 200) || null : null;
  const percent = input.percent_off === undefined || input.percent_off === null || input.percent_off === "" ? null : Number(input.percent_off);
  const amountOff = input.amount_off === undefined || input.amount_off === null || input.amount_off === "" ? null : Number(input.amount_off);
  if ((percent === null) === (amountOff === null)) throw new AppError("Give either a percentage or a fixed amount off.", 422);
  if (percent !== null && !(percent > 0 && percent <= 100)) throw new AppError("The percentage must be above 0 and at most 100.", 422);
  if (amountOff !== null && !(amountOff >= 1 && amountOff <= 1_000_000)) throw new AppError("The amount off must be at least 1.", 422);
  const duration = input.duration || "once";
  if (!["once", "repeating", "forever"].includes(duration)) throw new AppError('Duration must be "once", "repeating" or "forever".', 422);
  const months = duration === "repeating" ? Number(input.duration_in_months) : null;
  if (duration === "repeating" && !(Number.isInteger(months) && months >= 1 && months <= 36)) throw new AppError("Repeat for 1 to 36 months.", 422);
  const maxRedemptions = input.max_redemptions ? Number(input.max_redemptions) : null;
  if (maxRedemptions !== null && !(Number.isInteger(maxRedemptions) && maxRedemptions >= 1)) throw new AppError("Max uses must be a whole number.", 422);
  const expiresAt = input.expires_at ? new Date(input.expires_at) : null;
  if (expiresAt && (Number.isNaN(expiresAt.getTime()) || expiresAt.getTime() < Date.now() + 60_000)) {
    throw new AppError("The expiry date must be in the future.", 422);
  }
  const exists = await pool.query(`SELECT 1 FROM promotions WHERE upper(code) = $1`, [code]);
  if (exists.rows[0]) throw new AppError("A promotion with this code already exists.", 409);

  const currency = billingService.SUPPORTED_CURRENCIES[0];
  const coupon = await stripeRequest("POST", "/coupons", {
    name: description || code,
    duration,
    ...(months ? { duration_in_months: months } : {}),
    ...(percent !== null ? { percent_off: percent } : { amount_off: Math.round(amountOff * 100), currency: currency.toLowerCase() }),
  });
  const promotionCode = await stripeRequest("POST", "/promotion_codes", {
    coupon: coupon.id,
    code,
    ...(maxRedemptions ? { max_redemptions: maxRedemptions } : {}),
    ...(expiresAt ? { expires_at: Math.floor(expiresAt.getTime() / 1000) } : {}),
  });

  const highlighted = input.is_highlighted === true;
  if (highlighted) await pool.query(`UPDATE promotions SET is_highlighted = false`);
  const { rows } = await pool.query(
    `INSERT INTO promotions (id, code, description, percent_off, amount_off_minor, currency, duration, duration_in_months, max_redemptions,
                             expires_at, is_highlighted, stripe_coupon_id, stripe_promotion_code_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING *`,
    [
      crypto.randomUUID(),
      code,
      description,
      percent,
      amountOff === null ? null : Math.round(amountOff * 100),
      amountOff === null ? null : currency,
      duration,
      months,
      maxRedemptions,
      expiresAt ? expiresAt.toISOString() : null,
      highlighted,
      coupon.id,
      promotionCode.id,
      admin.id,
    ]
  );
  log(admin, `created promotion ${code}`);
  return serializePromotion(rows[0], 0);
};

/** is_active=false switches the code off in Stripe too (it cannot be switched back on — create a new code). */
const updatePromotion = async (admin, id, input) => {
  const { rows } = await pool.query(`SELECT * FROM promotions WHERE id = $1`, [id]);
  const row = rows[0];
  if (!row) throw new AppError("Promotion not found", 404);
  if (input?.is_active === false && row.is_active) {
    if (row.stripe_promotion_code_id) {
      await stripeRequest("POST", `/promotion_codes/${encodeURIComponent(row.stripe_promotion_code_id)}`, { active: false });
    }
    await pool.query(`UPDATE promotions SET is_active = false, is_highlighted = false WHERE id = $1`, [id]);
    log(admin, `deactivated promotion ${row.code}`);
  } else if (input?.is_active === true && !row.is_active) {
    throw new AppError("A deactivated code cannot be switched back on. Create a new code instead.", 422);
  }
  if (typeof input?.is_highlighted === "boolean") {
    if (input.is_highlighted && !row.is_active) throw new AppError("Only an active promotion can be highlighted.", 422);
    if (input.is_highlighted) await pool.query(`UPDATE promotions SET is_highlighted = false`);
    await pool.query(`UPDATE promotions SET is_highlighted = $2 WHERE id = $1`, [id, input.is_highlighted]);
  }
  const updated = await pool.query(`SELECT * FROM promotions WHERE id = $1`, [id]);
  return serializePromotion(updated.rows[0]);
};

module.exports = {
  cancelSubscription,
  createPlan,
  createPromotion,
  listAllPayments,
  listPromotions,
  listSubscriptions,
  overview,
  updatePlan,
  updatePromotion,
};
