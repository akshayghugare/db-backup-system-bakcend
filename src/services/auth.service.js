"use strict";

const crypto = require("node:crypto");
const jwt = require("jsonwebtoken");

const config = require("../config");
const { pool } = require("../db");
const { AppError } = require("../errors");
const { burnTime, hashPassword, verifyPassword } = require("./password.service");
const { getSettings } = require("./settings.service");

const ISSUER = "db-backup-local";
const AUDIENCE = "db-backup-local";

const publicUser = (row) => ({
  id: row.id,
  name: row.name,
  email: row.email,
  role: row.role,
  approval_status: row.approval_status,
  created_at: row.created_at,
  last_login_at: row.last_login_at,
});

/** One mailbox written differently (Gmail dots, +tags) counts as one person — stops free-run farming with aliases. */
const canonicalEmail = (email) => {
  const [local = "", domain = ""] = String(email).toLowerCase().split("@");
  const base = local.split("+")[0];
  if (domain === "gmail.com" || domain === "googlemail.com") return `${base.replace(/./g, "")}@gmail.com`;
  return `${base}@${domain}`;
};

const BLOCKED_MESSAGE = "Your account has been blocked by an admin, so you cannot use the website or the desktop app. Contact an admin if this is a mistake.";
const blockedError = (reason) => new AppError(reason ? `${BLOCKED_MESSAGE} Reason: ${reason}` : BLOCKED_MESSAGE, 403, "ACCOUNT_BLOCKED");

const NOT_APPROVED_MESSAGES = {
  PENDING: "You are not verified by an admin yet. You can use Backup & Restore once an admin approves your account.",
  REJECTED: "Your account was rejected by an admin, so you cannot use Backup & Restore. Contact an admin if this is a mistake.",
};

const assertAccess = (user, access) => {
  if (access === "admin" && user.role !== "admin") {
    throw new AppError("Only admins can use this page.", 403);
  }
  if (access === "approved" && user.role !== "admin" && user.approval_status !== "APPROVED") {
    const error = new AppError(NOT_APPROVED_MESSAGES[user.approval_status] ?? NOT_APPROVED_MESSAGES.PENDING, 403);
    error.code = "NOT_APPROVED";
    throw error;
  }
};

const issueToken = (user) => {
  const token = jwt.sign({ name: user.name, email: user.email }, config.jwtSecret, {
    algorithm: "HS256",
    expiresIn: config.jwtExpiresIn,
    issuer: ISSUER,
    audience: AUDIENCE,
    subject: user.id,
  });
  const { exp } = jwt.decode(token);
  return { token, token_type: "Bearer", expires_at: new Date(exp * 1000).toISOString() };
};

const register = async ({ name, email, password }) => {
  if (!config.allowRegistration) {
    throw new AppError("Registration is turned off on this server (ALLOW_REGISTRATION=false).", 403);
  }
  const canonical = canonicalEmail(email);
  const duplicate = await pool.query(`SELECT 1 FROM users WHERE email_canonical = $1 OR lower(email) = lower($2) LIMIT 1`, [canonical, email]);
  if (duplicate.rows[0]) throw new AppError("An account with this email already exists. Sign in instead.", 409);
  const settings = await getSettings();
  const passwordHash = await hashPassword(password);
  try {
    const { rows } = await pool.query(
      `INSERT INTO users (id, name, email, password_hash, last_login_at, email_canonical, free_uses_reset_at, approval_status)
       VALUES ($1, $2, $3, $4, now(), $5, now(), $6)
       RETURNING id, name, email, role, approval_status, created_at, last_login_at`,
      [crypto.randomUUID(), name, email, passwordHash, canonical, settings.auto_approve_new_users ? "APPROVED" : "PENDING"]
    );
    const user = publicUser(rows[0]);
    return { user, ...issueToken(user) };
  } catch (error) {
    if (error.code === "23505") throw new AppError("An account with this email already exists. Sign in instead.", 409);
    throw error;
  }
};

const login = async ({ email, password }) => {
  const { rows } = await pool.query(
    `SELECT id, name, email, role, approval_status, password_hash, created_at, last_login_at, blocked_at, blocked_reason FROM users WHERE lower(email) = lower($1)`,
    [email]
  );
  const row = rows[0];
  if (!row) {
    await burnTime(password);
    throw new AppError("The email or password is wrong.", 401);
  }
  if (!(await verifyPassword(password, row.password_hash))) {
    throw new AppError("The email or password is wrong.", 401);
  }
  if (row.blocked_at) throw blockedError(row.blocked_reason);
  const updated = await pool.query(
    `UPDATE users SET last_login_at = now() WHERE id = $1 RETURNING id, name, email, role, approval_status, created_at, last_login_at`,
    [row.id]
  );
  const user = publicUser(updated.rows[0]);
  return { user, ...issueToken(user) };
};

const authenticate = async (authorizationHeader) => {
  const match = /^Bearer\s+([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(String(authorizationHeader || "").trim());
  if (!match) throw new AppError("Sign in to continue.", 401);
  let payload;
  try {
    payload = jwt.verify(match[1], config.jwtSecret, { algorithms: ["HS256"], issuer: ISSUER, audience: AUDIENCE });
  } catch (error) {
    throw new AppError(
      error.name === "TokenExpiredError" ? "Your session has expired. Sign in again." : "Your session is not valid. Sign in again.",
      401
    );
  }
  const { rows } = await pool.query(
    `SELECT id, name, email, role, approval_status, created_at, last_login_at, blocked_at, blocked_reason FROM users WHERE id = $1`,
    [payload.sub]
  );
  if (!rows[0]) throw new AppError("This account no longer exists. Sign in again.", 401);
  if (rows[0].blocked_at) throw blockedError(rows[0].blocked_reason);
  return publicUser(rows[0]);
};

module.exports = { assertAccess, authenticate, canonicalEmail, login, publicUser, register };
