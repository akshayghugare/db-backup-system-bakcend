"use strict";

/** When a Stripe subscription counts as paid-up. Shared by entitlements and licenses. */
const PREMIUM_STATUSES = new Set(["active", "trialing", "past_due"]);
// If a renewal webhook is late, keep premium for a few days past the paid period instead of cutting users off.
const PERIOD_GRACE_MS = 3 * 24 * 60 * 60 * 1000;

const subscriptionIsPremium = (row, now = Date.now()) =>
  Boolean(row) &&
  PREMIUM_STATUSES.has(row.status) &&
  (!row.current_period_end || new Date(row.current_period_end).getTime() + PERIOD_GRACE_MS > now);

module.exports = { PERIOD_GRACE_MS, PREMIUM_STATUSES, subscriptionIsPremium };
