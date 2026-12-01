"use strict";

/**
 * Minimal Stripe REST client (no SDK dependency). Only the server's secret key (STRIPE_SECRET_KEY) is used,
 * and every payment fact the app relies on is read back from Stripe — never trusted from the browser.
 */

const crypto = require("node:crypto");

const config = require("../config");
const { AppError } = require("../errors");

const STRIPE_API = "https://api.stripe.com/v1";
// Pinned so the response shapes this code reads never change underneath it.
const STRIPE_VERSION = "2024-06-20";
const TIMEOUT_MS = 20_000;
const SIGNATURE_TOLERANCE_S = 300;

/** Encodes nested objects/arrays the way Stripe expects: a[b][0][c]=value. */
const encodeForm = (value, prefix = "", out = new URLSearchParams()) => {
  if (value === undefined || value === null) return out;
  if (Array.isArray(value)) {
    value.forEach((item, index) => encodeForm(item, `${prefix}[${index}]`, out));
  } else if (typeof value === "object") {
    for (const [key, item] of Object.entries(value)) encodeForm(item, prefix ? `${prefix}[${key}]` : key, out);
  } else {
    out.append(prefix, String(value));
  }
  return out;
};

const isConfigured = () => Boolean(config.stripe.secretKey);

const stripeRequest = async (method, path, params) => {
  if (!isConfigured()) throw new AppError("Payments are not set up on this server yet. Please contact the admin.", 503, "PAYMENTS_NOT_CONFIGURED");
  const form = params ? encodeForm(params).toString() : "";
  const inQuery = method === "GET" || method === "DELETE";
  const url = inQuery && form ? `${STRIPE_API}${path}?${form}` : `${STRIPE_API}${path}`;

  let response;
  try {
    response = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${config.stripe.secretKey}`,
        "Stripe-Version": STRIPE_VERSION,
        ...(inQuery ? {} : { "Content-Type": "application/x-www-form-urlencoded" }),
      },
      body: inQuery ? undefined : form,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    console.error(`[${new Date().toISOString()}] Stripe request ${method} ${path} failed: ${error.message}`);
    throw new AppError("The payment provider could not be reached. Try again in a minute.", 502);
  }

  const body = await response.json().catch(() => null);
  if (!response.ok) {
    const code = body?.error?.code;
    console.error(`[${new Date().toISOString()}] Stripe ${method} ${path} answered ${response.status}: ${body?.error?.message || "no message"}`);
    if (response.status === 404 || code === "resource_missing") throw new AppError("That payment record was not found.", 404);
    // Validation problems (e.g. a promotion code that already exists) are safe to show to the admin.
    if (response.status === 400 && body?.error?.type === "invalid_request_error" && body.error.message) {
      throw new AppError(`Stripe: ${body.error.message}`, 400);
    }
    throw new AppError("The payment provider rejected the request. Please try again or contact the admin.", 502);
  }
  return body;
};

/**
 * Checks the Stripe-Signature header of a webhook (HMAC-SHA256 of "timestamp.rawBody" with the endpoint secret)
 * and returns the parsed event. Throws when the signature is missing, wrong or too old (replay protection).
 */
const verifyWebhook = (rawBody, header, secret = config.stripe.webhookSecret, now = Date.now()) => {
  if (!secret) throw new AppError("Stripe webhooks are not set up on this server (STRIPE_WEBHOOK_SECRET).", 503);
  const parts = String(header || "")
    .split(",")
    .map((part) => part.trim().split("="));
  const timestamp = Number(parts.find(([key]) => key === "t")?.[1]);
  const signatures = parts.filter(([key]) => key === "v1").map(([, value]) => value);
  if (!Number.isFinite(timestamp) || signatures.length === 0) throw new AppError("Missing Stripe signature", 400);
  if (Math.abs(now / 1000 - timestamp) > SIGNATURE_TOLERANCE_S) throw new AppError("Stripe signature is too old", 400);

  const expected = crypto.createHmac("sha256", secret).update(`${timestamp}.${rawBody.toString("utf8")}`).digest();
  const valid = signatures.some((signature) => {
    const given = Buffer.from(signature, "hex");
    return given.length === expected.length && crypto.timingSafeEqual(given, expected);
  });
  if (!valid) throw new AppError("Invalid Stripe signature", 400);

  try {
    return JSON.parse(rawBody.toString("utf8"));
  } catch {
    throw new AppError("Invalid webhook body", 400);
  }
};

module.exports = { STRIPE_VERSION, encodeForm, isConfigured, stripeRequest, verifyWebhook };
