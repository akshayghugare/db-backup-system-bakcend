"use strict";

/**
 * What a user may do right now, on the device they are using: plan tier, free operations left, license state,
 * and which features are open. This is the ONLY place that decides it, always on the server from the database —
 * the website and the desktop app only display the result.
 *
 *  Free plan   — the user chooses it once ("Start free plan"); N free backup & restore operations in total
 *                (admin setting, default 3) per account AND per desktop computer, so reinstalling the app or
 *                opening new accounts on the same computer does not give more. Failed operations give it back.
 *  Premium     — a paid-up Stripe subscription + the account's license key activated on this device
 *                (the website is activated at purchase; each desktop computer enters the key once),
 *                or complimentary premium granted by an admin.
 */

const { pool } = require("../db");
const { AppError } = require("../errors");
const licenseService = require("./license.service");
const { FEATURES, getSettings } = require("./settings.service");
const { PERIOD_GRACE_MS, PREMIUM_STATUSES, subscriptionIsPremium } = require("./subscription-status");

const COUNTED_JOB_STATUSES = "('PENDING', 'IN_PROGRESS', 'COMPLETED')";
const WEB = { platform: "web", id: "web", name: "Website" };

const toMajor = (minor) => (minor === null || minor === undefined ? null : minor / 100);

const serializeSubscription = (row) =>
  row
    ? {
        id: row.id,
        status: row.status,
        plan_id: row.plan_id,
        plan_name: row.plan_name,
        amount: toMajor(row.amount_minor),
        currency: row.currency,
        interval: row.billing_interval,
        interval_count: row.interval_count,
        current_period_start: row.current_period_start,
        current_period_end: row.current_period_end,
        cancel_at_period_end: row.cancel_at_period_end,
        canceled_at: row.canceled_at,
        ended_at: row.ended_at,
        created_at: row.created_at,
        is_premium: subscriptionIsPremium(row),
      }
    : null;

/** The subscription that matters for a user: a premium one if any, else the most recent. */
const latestSubscription = async (userId, db = pool) => {
  const { rows } = await db.query(
    `SELECT * FROM subscriptions WHERE user_id = $1
      ORDER BY (status IN ('active', 'trialing', 'past_due')) DESC, created_at DESC LIMIT 1`,
    [userId]
  );
  return rows[0] ?? null;
};

/** Optional hook (set by billing.service) that re-reads a subscription from Stripe when its period has passed. */
let refreshHook = null;
const setRefreshHook = (hook) => {
  refreshHook = hook;
};

const usageRow = async (userId, db) => {
  const { rows } = await db.query(
    `SELECT u.bonus_free_uses, u.free_uses_reset_at, u.free_limit_reached_at, u.comp_premium_until, u.free_plan_activated_at,
            (SELECT m.is_active FROM master_access_keys m WHERE m.id = u.master_key_id) AS master_active,
            (SELECT count(*)::int FROM backup_jobs j
              WHERE j.user_id = u.id AND j.plan_tier = 'free' AND j.status IN ${COUNTED_JOB_STATUSES}
                AND j.created_at >= coalesce(u.free_uses_reset_at, u.created_at)) AS used
       FROM users u WHERE u.id = $1`,
    [userId]
  );
  if (!rows[0]) throw new AppError("This account no longer exists. Sign in again.", 401);
  return rows[0];
};

/** Free operations already made on this desktop computer, by any account. */
const deviceFreeUsed = async (deviceId, db) => {
  if (!deviceId) return 0;
  const { rows } = await db.query(
    `SELECT count(*)::int AS used FROM backup_jobs WHERE device_id = $1 AND plan_tier = 'free' AND status IN ${COUNTED_JOB_STATUSES}`,
    [deviceId]
  );
  return rows[0].used;
};

const getEntitlement = async (user, { db = pool, refresh = true, device = WEB } = {}) => {
  const settings = await getSettings();
  const usage = await usageRow(user.id, db);
  let subscription = await latestSubscription(user.id, db);

  const now = Date.now();
  const periodOver = subscription?.current_period_end && new Date(subscription.current_period_end).getTime() < now;
  if (refresh && refreshHook && subscription && PREMIUM_STATUSES.has(subscription.status) && periodOver) {
    subscription = (await refreshHook(subscription).catch(() => null)) ?? subscription;
  }

  const subPremium = subscriptionIsPremium(subscription, now);
  // A paying subscriber without a key (e.g. a missed webhook) gets one now.
  if (subPremium && subscription && !(await licenseService.activeLicense(user.id, db))) {
    await licenseService.ensureLicense(user.id, subscription.id).catch(() => undefined);
  }
  const license = await licenseService.describe(user, device, { db });
  if (license.activated_here) licenseService.touch(license.id, device);

  const compUntil = usage.comp_premium_until ? new Date(usage.comp_premium_until) : null;
  const compActive = Boolean(compUntil && compUntil.getTime() > now);
  const licensed = subPremium && license.state === "active" && license.activated_here;

  let tier = "free";
  let source = null;
  if (user.role === "admin") [tier, source] = ["admin", "admin"];
  else if (usage.master_active) [tier, source] = ["premium", "master"];
  else if (compActive) [tier, source] = ["premium", "complimentary"];
  else if (licensed) [tier, source] = ["premium", "subscription"];

  // Free operations: per account, and per desktop computer across accounts.
  const total = settings.free_uses_limit + usage.bonus_free_uses;
  const accountLeft = Math.max(0, total - usage.used);
  const deviceUsed = device.platform === "desktop" ? await deviceFreeUsed(device.id, db) : 0;
  const deviceLeft = device.platform === "desktop" ? Math.max(0, settings.free_uses_limit - deviceUsed) : accountLeft;
  const left = Math.min(accountLeft, deviceLeft);
  const freePlanActive = Boolean(usage.free_plan_activated_at);

  /** Why the user cannot start an operation right now (null = they can). */
  let blocking = null;
  if (tier === "free") {
    if (subPremium && license.state === "active" && !license.activated_here) blocking = "LICENSE_NOT_ACTIVATED";
    else if (!freePlanActive) blocking = "PLAN_NOT_CHOSEN";
    else if (left === 0) blocking = "FREE_LIMIT_REACHED";
  }

  if (tier === "free" && freePlanActive && accountLeft === 0 && !usage.free_limit_reached_at) {
    // Remembered once for the free → paid conversion report.
    await pool.query(`UPDATE users SET free_limit_reached_at = now() WHERE id = $1 AND free_limit_reached_at IS NULL`, [user.id]).catch(() => undefined);
  }

  return {
    tier,
    is_premium: tier !== "free",
    premium_source: source,
    can_run: blocking === null,
    blocking_reason: blocking,
    free_plan_active: freePlanActive,
    free_uses: {
      limit: settings.free_uses_limit,
      bonus: usage.bonus_free_uses,
      total,
      used: usage.used,
      left,
      // On a desktop computer whose free operations were already used by another account.
      device_exhausted: device.platform === "desktop" && deviceLeft === 0 && accountLeft > 0,
    },
    features: FEATURES.map((feature) => ({
      ...feature,
      tier: settings.features[feature.key],
      available: tier !== "free" || settings.features[feature.key] === "free",
    })),
    subscription: serializeSubscription(subscription),
    license: { ...license, key: undefined },
    device: { platform: device.platform, name: device.name },
    payment_issue: subscription?.status === "past_due",
    comp_premium_until: compActive ? compUntil.toISOString() : null,
    upgrade: { headline: settings.upgrade_headline, message: settings.upgrade_message },
  };
};

const featuresForRun = (body, platform) => [
  body.mode === "SELECTED" ? "selected_tables" : "full_copy",
  ...(body.overwrite_destination ? ["overwrite_destination"] : []),
  ...(platform === "desktop" ? ["desktop_app"] : []),
];

const assertRunAllowed = (entitlement, body) => {
  if (entitlement.tier !== "free") return;
  if (entitlement.blocking_reason === "LICENSE_NOT_ACTIVATED") {
    throw new AppError("Your Premium license is not activated on this device. Enter your license key to continue.", 403, "LICENSE_NOT_ACTIVATED");
  }
  if (entitlement.blocking_reason === "PLAN_NOT_CHOSEN") {
    throw new AppError("Choose a plan first: start the free plan or enter your license key.", 403, "PLAN_NOT_CHOSEN");
  }
  for (const key of featuresForRun(body, entitlement.device.platform)) {
    const feature = entitlement.features.find((item) => item.key === key);
    if (feature && !feature.available) {
      throw new AppError(`"${feature.label}" is a Premium feature. Subscribe to use it.`, 403, "PREMIUM_FEATURE");
    }
  }
  if (!entitlement.can_run) {
    const { total, device_exhausted: onDevice } = entitlement.free_uses;
    throw new AppError(
      onDevice
        ? "The free operations on this computer have already been used. Subscribe to Premium for unlimited backups & restores."
        : `You have used all ${total} free operation${total === 1 ? "" : "s"}. Subscribe to Premium for unlimited backups & restores.`,
      402,
      "FREE_LIMIT_REACHED"
    );
  }
};

/** Quick check before the slow database checks of an operation (no lock). */
const precheckRun = async (user, body, device = WEB) => assertRunAllowed(await getEntitlement(user, { device }), body);

/**
 * Authoritative check, inside the transaction that records the operation. Per-user and per-device advisory locks
 * make operations started at the same moment wait for each other, so free operations cannot be overspent.
 * Returns the tier the operation is made on.
 */
const reserveRun = async (client, user, body, device = WEB) => {
  await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`free-uses:${user.id}`]);
  if (device.platform === "desktop" && device.id) await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`free-uses-device:${device.id}`]);
  const entitlement = await getEntitlement(user, { db: client, refresh: false, device });
  assertRunAllowed(entitlement, body);
  return entitlement.tier;
};

/** Whether the user may use a feature (any device). */
const assertFeature = async (user, key, device = WEB) => {
  const entitlement = await getEntitlement(user, { device });
  const feature = entitlement.features.find((item) => item.key === key);
  if (feature && !feature.available) throw new AppError(`"${feature.label}" is a Premium feature. Subscribe to use it.`, 403, "PREMIUM_FEATURE");
  return entitlement;
};

module.exports = {
  PERIOD_GRACE_MS,
  PREMIUM_STATUSES,
  assertFeature,
  getEntitlement,
  latestSubscription,
  precheckRun,
  reserveRun,
  serializeSubscription,
  setRefreshHook,
  subscriptionIsPremium,
  toMajor,
};
