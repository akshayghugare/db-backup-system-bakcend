"use strict";

const config = require("../config");
const { pool } = require("../db");
const { deviceFrom } = require("../device");
const { AppError } = require("../errors");
const { readJsonBody, readRawBody, sendJson, wrap } = require("../http");
const { createRateLimiter } = require("../rate-limit");
const billingService = require("../services/billing.service");
const entitlementService = require("../services/entitlement.service");
const { FEATURES, getSettings } = require("../services/settings.service");
const { isConfigured } = require("../services/stripe.client");

const checkoutLimiter = createRateLimiter({ limit: 10, windowMs: 15 * 60_000, message: "Too many payment attempts." });

/** Where Stripe sends the buyer back to. The server has already rejected origins that are not ours. */
const returnOrigin = (req) => {
  const origin = String(req.headers.origin || config.frontendOrigins[0] || "").replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(origin)) throw new AppError("Open this from the website.", 400);
  return origin;
};

const billingInfo = () => ({ payments_enabled: isConfigured(), external_url: config.billingUrl || null, publishable_key: config.stripe.publishableKey || null });

/** Public: plans, free-plan size and which features are free — for the register page and the pricing table. */
const publicPlans = async (_req, res) => {
  const settings = await getSettings();
  sendJson(res, 200, {
    success: true,
    data: {
      plans: await billingService.listPlans(),
      free_uses_limit: settings.free_uses_limit,
      features: FEATURES.map((feature) => ({ ...feature, tier: settings.features[feature.key] })),
      promotion: await billingService.highlightedPromotion(),
      billing: billingInfo(),
    },
  });
};

/** The signed-in user's plan, free operations, license, features and subscription on THIS device, plus plans on offer. */
const me = async (req, res) => {
  const [entitlement, plans, promotion] = await Promise.all([
    entitlementService.getEntitlement(req.user, { device: deviceFrom(req) }),
    billingService.listPlans(),
    billingService.highlightedPromotion(),
  ]);
  sendJson(res, 200, { success: true, data: { ...entitlement, plans, promotion, billing: billingInfo() } });
};

/** The user chooses the free plan (N free operations). Idempotent. */
const freePlan = async (req, res) => {
  await pool.query(`UPDATE users SET free_plan_activated_at = now() WHERE id = $1 AND free_plan_activated_at IS NULL`, [req.user.id]);
  sendJson(res, 200, { success: true, message: "Free plan started", data: await entitlementService.getEntitlement(req.user, { device: deviceFrom(req) }) });
};

const changePlan = async (req, res) => {
  checkoutLimiter(req.user.id);
  const body = await readJsonBody(req);
  if (typeof body?.plan_id !== "string") throw new AppError("Pick a plan.", 422);
  sendJson(res, 200, { success: true, message: "Plan changed", data: await billingService.changePlan(req.user, body.plan_id) });
};

const checkout = async (req, res) => {
  checkoutLimiter(req.user.id);
  const body = await readJsonBody(req);
  if (typeof body?.plan_id !== "string") throw new AppError("Pick a plan.", 422);
  const data = await billingService.createCheckout(req.user, {
    planId: body.plan_id,
    promotionCode: body.promotion_code,
    origin: returnOrigin(req),
    fromDesktop: deviceFrom(req).platform === "desktop",
  });
  sendJson(res, 200, { success: true, data });
};

const sync = async (req, res) => {
  const body = await readJsonBody(req);
  const data = await billingService.syncCheckout(req.user, body?.session_id, deviceFrom(req));
  sendJson(res, 200, { success: true, data });
};

const portal = async (req, res) => {
  const data = await billingService.createPortal(req.user, returnOrigin(req), { fromDesktop: deviceFrom(req).platform === "desktop" });
  sendJson(res, 200, { success: true, data });
};

const payments = async (req, res) => {
  sendJson(res, 200, { success: true, data: await billingService.listPayments(req.user.id) });
};

/** Stripe → server. Authenticated by the Stripe-Signature header, not by a user session. */
const webhook = async (req, res) => {
  const raw = await readRawBody(req);
  const result = await billingService.handleWebhook(raw, req.headers["stripe-signature"]);
  sendJson(res, 200, { received: true, ...result });
};

module.exports = {
  changePlan: wrap(changePlan),
  checkout: wrap(checkout),
  freePlan: wrap(freePlan),
  me: wrap(me),
  payments: wrap(payments),
  portal: wrap(portal),
  publicPlans: wrap(publicPlans),
  sync: wrap(sync),
  webhook: wrap(webhook),
};
