"use strict";

const crypto = require("node:crypto");

const { AppError } = require("../errors");
const googleAuth = require("../services/google-auth.service");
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

const googleLimiter = createRateLimiter({
  limit: 30,
  windowMs: 15 * 60_000,
  message: "Too many Google sign-in attempts.",
});
const pollLimiter = createRateLimiter({
  limit: 400,
  windowMs: 15 * 60_000,
  message: "Too many sign-in checks.",
});

const clientIp = (req) => req.socket.remoteAddress || "unknown";

const readCredential = (body) => {
  const credential = typeof body?.credential === "string" ? body.credential.trim() : "";
  if (!credential) throw new AppError("The Google sign-in response is missing. Try again.", 422);
  return credential;
};

const logGoogle = (data) =>
  console.log(`[${new Date().toISOString()}] ${data.created ? "New account registered with Google" : "Signed in with Google"}: ${data.user.email}`);

/** POST /api/auth/google { credential } — the website's "Continue with Google" (sign in and sign up). */
const google = async (req, res) => {
  googleLimiter(clientIp(req));
  const credential = readCredential(await readJsonBody(req));
  const data = await authService.googleSignIn(await googleAuth.verifyIdToken(credential));
  logGoogle(data);
  sendJson(res, data.created ? 201 : 200, { success: true, message: data.created ? "Account created" : "Signed in", data });
};

/*
 * Desktop app: Google does not allow its sign-in inside an embedded app window, so the app opens this website in the
 * normal browser with a random one-time "state" and polls for the result:
 *   browser  → POST /api/auth/google/desktop/complete { state, credential }   (signs in, keeps the session 5 minutes)
 *   desktop  → POST /api/auth/google/desktop/poll     { state }               (gets that session once)
 * Only the SHA-256 of the state is kept, in memory. Both pages show the same short code (derived from the state) so
 * the user can see the browser sign-in belongs to their own app.
 */
const DESKTOP_TTL_MS = 5 * 60_000;
const desktopSessions = new Map();
setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of desktopSessions) if (entry.expires <= now) desktopSessions.delete(key);
}, 60_000).unref();

const readState = (body) => {
  const state = typeof body?.state === "string" ? body.state : "";
  if (!/^[A-Za-z0-9_-]{32,128}$/.test(state)) throw new AppError("This sign-in link is not valid. Start again from the desktop app.", 422);
  return crypto.createHash("sha256").update(state).digest("hex");
};

const googleDesktopComplete = async (req, res) => {
  googleLimiter(clientIp(req));
  const body = await readJsonBody(req);
  const key = readState(body);
  const data = await authService.googleSignIn(await googleAuth.verifyIdToken(readCredential(body)));
  logGoogle(data);
  desktopSessions.set(key, { data, expires: Date.now() + DESKTOP_TTL_MS });
  if (desktopSessions.size > 1000) desktopSessions.delete(desktopSessions.keys().next().value);
  // The browser only learns who signed in — the session itself goes to the desktop app.
  sendJson(res, 200, { success: true, data: { user: { name: data.user.name, email: data.user.email }, created: data.created } });
};

const googleDesktopPoll = async (req, res) => {
  pollLimiter(clientIp(req));
  const key = readState(await readJsonBody(req));
  const entry = desktopSessions.get(key);
  if (!entry || entry.expires <= Date.now()) {
    sendJson(res, 202, { success: true, data: { pending: true } });
    return;
  }
  desktopSessions.delete(key); // one time only
  sendJson(res, 200, { success: true, message: "Signed in", data: entry.data });
};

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
  google: wrap(google),
  googleDesktopComplete: wrap(googleDesktopComplete),
  googleDesktopPoll: wrap(googleDesktopPoll),
  login: wrap(login),
  me: wrap(me),
  register: wrap(register),
};
