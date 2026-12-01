"use strict";

const { deviceFrom } = require("../device");
const { AppError } = require("../errors");
const { readJsonBody, sendJson, wrap } = require("../http");
const { createRateLimiter } = require("../rate-limit");
const entitlementService = require("../services/entitlement.service");
const licenseService = require("../services/license.service");

const activateLimiter = createRateLimiter({ limit: 10, windowMs: 15 * 60_000, message: "Too many license key attempts." });
const activateIpLimiter = createRateLimiter({ limit: 30, windowMs: 15 * 60_000, message: "Too many license key attempts from this network." });
// Behind Render's proxy every request comes from the proxy, so use the client address it forwards.
const clientIp = (req) =>
  (require("../config").onRender && String(req.headers["x-forwarded-for"] || "").split(",")[0].trim()) || req.socket.remoteAddress || "unknown";
const regenerateLimiter = createRateLimiter({ limit: 5, windowMs: 60 * 60_000, message: "Too many new license keys." });

/** The owner's license, including the full key so they can copy it. */
const get = async (req, res) => {
  sendJson(res, 200, { success: true, data: await licenseService.describe(req.user, deviceFrom(req), { reveal: true }) });
};

/** Activate the license key on this device (website or desktop computer). Answers with the new entitlement. */
const activate = async (req, res) => {
  activateLimiter(req.user.id);
  activateIpLimiter(clientIp(req));
  const body = await readJsonBody(req);
  const device = deviceFrom(req);
  const result = await licenseService.activate(req.user, body?.key, device);
  sendJson(res, 200, {
    success: true,
    message: result?.master ? "Full access activated" : "License activated",
    data: await entitlementService.getEntitlement(req.user, { device }),
  });
};

const regenerate = async (req, res) => {
  regenerateLimiter(req.user.id);
  const data = await licenseService.regenerate(req.user);
  sendJson(res, 200, { success: true, message: "New license key created", data });
};

const deactivateDevice = async (req, res) => {
  const id = String(req.params.id || "");
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new AppError("That computer was not found.", 404);
  await licenseService.deactivateDevice(req.user, id);
  sendJson(res, 200, { success: true, message: "Computer removed", data: await licenseService.describe(req.user, deviceFrom(req), { reveal: true }) });
};

module.exports = { activate: wrap(activate), deactivateDevice: wrap(deactivateDevice), get: wrap(get), regenerate: wrap(regenerate) };
