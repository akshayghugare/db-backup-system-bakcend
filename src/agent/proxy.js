"use strict";

/**
 * Forwards an API request from the desktop window to the website API unchanged (streaming), with the device
 * headers added and the browser Origin removed (this is a server-to-server call). Billing answers are adjusted so
 * the desktop app sends people to the website to pay.
 */

const { Readable } = require("node:stream");

const config = require("../config");
const { sendJson } = require("../http");
const { deviceHeaders } = require("./remote");

const FORWARDED_REQUEST_HEADERS = ["accept", "content-type", "authorization", "stripe-signature"];
// No content-length / content-encoding: fetch() already decompresses the website's (gzip/br) answer, so the original
// length would be wrong and cut the body short. Node sends the decompressed body with chunked encoding instead.
const FORWARDED_RESPONSE_HEADERS = ["content-type", "cache-control", "content-disposition", "retry-after", "last-modified"];
// Answers whose billing block must say "payments happen on the website" inside the desktop app.
const BILLING_PATHS = new Set(["/api/billing/me", "/api/billing/plans", "/api/billing/sync", "/api/billing/free-plan", "/api/billing/change-plan", "/api/license/activate"]);

/** Inside the desktop app: payments work like on the website, but Stripe pages open in the browser. */
const billingInfo = (remote = {}) => ({ ...remote, external_url: null, in_desktop_app: true, website_url: config.billingUrl || config.agent.remoteUrl || null });

const proxy = async (req, res, url) => {
  const headers = { ...deviceHeaders() };
  for (const name of FORWARDED_REQUEST_HEADERS) if (req.headers[name]) headers[name] = req.headers[name];
  const hasBody = !["GET", "HEAD"].includes(req.method);

  let upstream;
  try {
    upstream = await fetch(`${config.agent.remoteUrl}${url.pathname}${url.search}`, {
      method: req.method,
      headers,
      body: hasBody ? req : undefined,
      duplex: hasBody ? "half" : undefined,
      redirect: "manual",
      signal: AbortSignal.timeout(120_000),
    });
  } catch {
    sendJson(res, 503, { success: false, code: "SERVER_UNREACHABLE", message: "Could not reach the DB Backup & Restore server. Check your internet connection and try again." });
    return;
  }

  if (BILLING_PATHS.has(url.pathname) && upstream.ok) {
    const body = await upstream.json().catch(() => null);
    if (body?.data && typeof body.data === "object" && body.data.billing) body.data.billing = billingInfo(body.data.billing);
    sendJson(res, upstream.status, body);
    return;
  }

  const out = {};
  for (const name of FORWARDED_RESPONSE_HEADERS) {
    const value = upstream.headers.get(name);
    if (value) out[name] = value;
  }
  res.writeHead(upstream.status, out);
  if (!upstream.body || req.method === "HEAD") {
    res.end();
    return;
  }
  const stream = Readable.fromWeb(upstream.body);
  stream.on("error", () => res.destroy());
  res.on("close", () => stream.destroy());
  stream.pipe(res);
};

module.exports = { billingInfo, proxy };
