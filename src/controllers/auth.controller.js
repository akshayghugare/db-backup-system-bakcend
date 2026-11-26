"use strict";

const authService = require("../services/auth.service");
const { createRateLimiter } = require("../rate-limit");
const { validateLogin, validateRegister } = require("../validation");
const { readJsonBody, sendJson, wrap } = require("../http");

const loginLimiter = createRateLimiter({
  limit: 10,
  windowMs: 15 * 60_000,
  message: "Too many sign-in attempts.",
});
const registerLimiter = createRateLimiter({
  limit: 5,
  windowMs: 60 * 60_000,
  message: "Too many accounts created from this computer.",
});

const clientIp = (req) => req.socket.remoteAddress || "unknown";

const register = async (req, res) => {
  registerLimiter(clientIp(req));
  const input = validateRegister(await readJsonBody(req));
  const data = await authService.register(input);
  console.log(`[${new Date().toISOString()}] New account registered: ${data.user.email}`);
  sendJson(res, 201, { success: true, message: "Account created", data });
};

const login = async (req, res) => {
  const body = await readJsonBody(req);
  const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
  loginLimiter(`${clientIp(req)}|${email}`);
  const data = await authService.login(validateLogin(body));
  sendJson(res, 200, { success: true, message: "Signed in", data });
};

const me = async (req, res) => {
  sendJson(res, 200, { success: true, data: { user: req.user } });
};

module.exports = {
  login: wrap(login),
  me: wrap(me),
  register: wrap(register),
};
