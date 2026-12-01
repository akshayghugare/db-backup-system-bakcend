"use strict";

/**
 * License keys.
 *
 *  - A key (DBR-XXXXX-XXXXX-XXXXX-XXXXX) is generated when a user buys a subscription and is bound to that
 *    user's account and subscription. Renewals keep the key; a new subscription after expiry re-uses it.
 *  - The key is valid only while its subscription is paid up. One account has one usable key at a time;
 *    a new key (or an admin revoke) revokes the old one.
 *  - Activation: the website is activated automatically at purchase. Each desktop computer must enter the key
 *    once (POST /api/license/activate); the number of computers per key is an admin setting.
 *  - Refusals: invalid key, key of another account (already used), revoked, expired subscription, device limit.
 *
 * Only a SHA-256 hash is used for lookups; the key itself is stored encrypted so its owner can view it again.
 */

const crypto = require("node:crypto");

const config = require("../config");
const { pool } = require("../db");
const { AppError } = require("../errors");
const masterKeys = require("./master-key.service");
const { getSettings } = require("./settings.service");
const { subscriptionIsPremium } = require("./subscription-status");

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no look-alikes (0/O, 1/I)
const PREFIX = "DBR";
const BODY_LENGTH = 20; // 100 random bits
const log = (text) => console.log(`[${new Date().toISOString()}] ${text}`);

const generateKey = () => {
  const body = Array.from(crypto.randomBytes(BODY_LENGTH), (byte) => ALPHABET[byte & 31]).join("");
  return `${PREFIX}-${body.match(/.{5}/g).join("-")}`;
};

/** Canonical body of a key typed with or without dashes/spaces/lower case, or null if it cannot be a key. */
const normaliseKey = (value) => {
  if (typeof value !== "string" || value.length > 64) return null;
  const compact = value.toUpperCase().replace(/[\s-]/g, "");
  if (!compact.startsWith(PREFIX)) return null;
  const body = compact.slice(PREFIX.length);
  if (body.length !== BODY_LENGTH || [...body].some((char) => !ALPHABET.includes(char))) return null;
  return body;
};

const hashKey = (body) => crypto.createHash("sha256").update(`${PREFIX}:${body}`).digest("hex");

const cipherKey = () => (config.licenseSecret ? crypto.createHash("sha256").update(`license-key:${config.licenseSecret}`).digest() : null);

const encrypt = (text) => {
  const key = cipherKey();
  if (!key) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
  return `${iv.toString("base64")}.${cipher.getAuthTag().toString("base64")}.${data.toString("base64")}`;
};

const decrypt = (value) => {
  const key = cipherKey();
  if (!key || !value) return null;
  try {
    const [iv, tag, data] = value.split(".").map((part) => Buffer.from(part, "base64"));
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
  } catch {
    return null; // secret changed — the owner can generate a new key
  }
};

const fail = (message, status, code) => {
  throw new AppError(message, status, code);
};

/* ------------------------------------------------------------------ */
/* Reading                                                             */
/* ------------------------------------------------------------------ */

const LICENSE_SQL = `SELECT l.*, s.status AS sub_status, s.current_period_end AS sub_period_end, s.cancel_at_period_end AS sub_cancel_at_period_end
                       FROM licenses l LEFT JOIN subscriptions s ON s.id = l.subscription_id`;

/** The user's usable (not revoked) license, or null. */
const activeLicense = async (userId, db = pool) => {
  const { rows } = await db.query(`${LICENSE_SQL} WHERE l.user_id = $1 AND l.status = 'active'`, [userId]);
  return rows[0] ?? null;
};

const latestLicense = async (userId, db = pool) => {
  const { rows } = await db.query(`${LICENSE_SQL} WHERE l.user_id = $1 ORDER BY (l.status = 'active') DESC, l.created_at DESC LIMIT 1`, [userId]);
  return rows[0] ?? null;
};

const licenseIsValid = (row) =>
  Boolean(row) && row.status === "active" && subscriptionIsPremium({ status: row.sub_status, current_period_end: row.sub_period_end });

/** "active" | "expired" | "revoked" | "none" */
const licenseState = (row) => (!row ? "none" : row.status === "revoked" ? "revoked" : licenseIsValid(row) ? "active" : "expired");

const activationsOf = async (licenseId, db = pool) => {
  if (!licenseId) return [];
  const { rows } = await db.query(
    `SELECT id, device_id, device_name, platform, activated_at, last_seen_at FROM license_activations
      WHERE license_id = $1 AND deactivated_at IS NULL ORDER BY platform DESC, activated_at`,
    [licenseId]
  );
  return rows;
};

/** Is this license activated on this device? The website counts as activated once the user owns a license. */
const isActivatedOn = (activations, device) => {
  if (!device) return false;
  if (device.platform === "web") return activations.some((item) => item.platform === "web");
  return Boolean(device.id) && activations.some((item) => item.device_id === device.id);
};

/** Summary for the owner (Plans & billing, activation screen). `reveal` includes the full key. */
const describe = async (user, device, { reveal = false, db = pool } = {}) => {
  const row = await latestLicense(user.id, db);
  if (!row) return { state: "none", key: null, last4: null, activations: [], device_limit: (await getSettings()).license_device_limit, activated_here: false };
  const activations = row.status === "active" ? await activationsOf(row.id, db) : [];
  const settings = await getSettings();
  return {
    id: row.id,
    state: licenseState(row),
    key: reveal && row.status === "active" ? decrypt(row.key_encrypted) : null,
    last4: row.key_last4,
    created_at: row.created_at,
    revoked_at: row.revoked_at,
    revoked_reason: row.revoked_reason,
    subscription_status: row.sub_status ?? null,
    valid_until: row.sub_period_end ?? null,
    device_limit: settings.license_device_limit,
    activated_here: row.status === "active" && isActivatedOn(activations, device),
    activations: activations.map((item) => ({
      id: item.id,
      platform: item.platform,
      device_name: item.device_name,
      this_device: Boolean(device) && (device.platform === "web" ? item.platform === "web" : item.device_id === device.id),
      activated_at: item.activated_at,
      last_seen_at: item.last_seen_at,
    })),
  };
};

/* ------------------------------------------------------------------ */
/* Issuing                                                             */
/* ------------------------------------------------------------------ */

const insertLicense = async (db, userId, subscriptionId) => {
  const key = generateKey();
  const id = crypto.randomUUID();
  await db.query(
    `INSERT INTO licenses (id, user_id, subscription_id, key_hash, key_last4, key_encrypted) VALUES ($1, $2, $3, $4, $5, $6)`,
    [id, userId, subscriptionId, hashKey(normaliseKey(key)), key.slice(-4), encrypt(key)]
  );
  // Bought on the website → the website is activated straight away.
  await db.query(
    `INSERT INTO license_activations (id, license_id, user_id, device_id, device_name, platform) VALUES ($1, $2, $3, 'web', 'Website', 'web')`,
    [crypto.randomUUID(), id, userId]
  );
  return { id, key };
};

/**
 * Makes sure a subscriber has a license linked to their current subscription. Called when a subscription is
 * created or synced. Returns the license row id (or null). Never creates a second active key, and never replaces
 * a revoked key on its own — after a revoke only an admin (force) can issue a new one.
 */
const ensureLicense = async (userId, subscriptionId, { force = false } = {}) => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`license:${userId}`]);
    const current = await activeLicense(userId, client);
    let id;
    if (current) {
      id = current.id;
      if (subscriptionId && current.subscription_id !== subscriptionId) {
        await client.query(`UPDATE licenses SET subscription_id = $2, updated_at = now() WHERE id = $1`, [id, subscriptionId]);
      }
    } else {
      const revoked = force ? null : (await client.query(`SELECT 1 FROM licenses WHERE user_id = $1 LIMIT 1`, [userId])).rows[0];
      if (revoked) {
        await client.query("COMMIT");
        return null; // the old key was revoked — do not issue a new one automatically
      }
      ({ id } = await insertLicense(client, userId, subscriptionId));
      log(`License key issued for user ${userId}`);
    }
    await client.query("COMMIT");
    return id;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
};

/** The owner replaces their key (lost or shared). The old key and its desktop activations stop working. */
const regenerate = async (user) => {
  const current = await activeLicense(user.id);
  if (!current) fail("You do not have a license key yet. Subscribe to Premium to get one.", 404, "LICENSE_NONE");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `UPDATE licenses SET status = 'revoked', revoked_at = now(), revoked_reason = 'Replaced by a new key', revoked_by = $2, updated_at = now() WHERE id = $1`,
      [current.id, user.id]
    );
    await client.query(`UPDATE license_activations SET deactivated_at = now() WHERE license_id = $1 AND deactivated_at IS NULL`, [current.id]);
    const { key } = await insertLicense(client, user.id, current.subscription_id);
    await client.query("COMMIT");
    log(`${user.email} replaced their license key`);
    return { key, last4: key.slice(-4) };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
};

/* ------------------------------------------------------------------ */
/* Activation                                                          */
/* ------------------------------------------------------------------ */

const activate = async (user, rawKey, device) => {
  // Owner master key (database-only): permanent full access for this account, on every device.
  const masterId = await masterKeys.matchMasterKey(rawKey);
  if (masterId) {
    await masterKeys.grant(user, masterId);
    return { master: true };
  }
  const body = normaliseKey(rawKey);
  if (!body) fail("That license key is not valid. Check it and try again — keys look like DBR-XXXXX-XXXXX-XXXXX-XXXXX.", 400, "LICENSE_INVALID");
  const { rows } = await pool.query(`${LICENSE_SQL} WHERE l.key_hash = $1`, [hashKey(body)]);
  const row = rows[0];
  if (!row) fail("That license key is not valid. Check it and try again.", 404, "LICENSE_INVALID");
  if (row.user_id !== user.id) {
    fail("This license key is already registered to another account. Sign in with the account that bought it.", 409, "LICENSE_ALREADY_USED");
  }
  if (row.status === "revoked") {
    fail(
      row.revoked_reason === "Replaced by a new key"
        ? "This license key was replaced by a newer key. Use the current key from Plans & billing."
        : "This license key has been revoked by an admin. Contact support if this is a mistake.",
      403,
      "LICENSE_REVOKED"
    );
  }
  if (!licenseIsValid(row)) {
    fail("This license key has expired because the subscription is not active. Renew your subscription to use it again.", 402, "LICENSE_EXPIRED");
  }
  if (!device || (device.platform === "desktop" && !device.id)) {
    fail("This device could not be identified. Update the desktop app and try again.", 400, "LICENSE_DEVICE_UNKNOWN");
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`license:${user.id}`]);
    const activations = await activationsOf(row.id, client);
    if (isActivatedOn(activations, device)) {
      await client.query(`UPDATE license_activations SET last_seen_at = now() WHERE license_id = $1 AND device_id = $2 AND deactivated_at IS NULL`, [
        row.id,
        device.id,
      ]);
    } else {
      if (device.platform === "desktop") {
        const { license_device_limit: limit } = await getSettings();
        const used = activations.filter((item) => item.platform === "desktop").length;
        if (used >= limit) {
          fail(
            `This license key is already active on ${used} computer${used === 1 ? "" : "s"} (the limit is ${limit}). Remove a computer in Plans & billing on the website, then try again.`,
            409,
            "LICENSE_DEVICE_LIMIT"
          );
        }
      }
      await client.query(
        `INSERT INTO license_activations (id, license_id, user_id, device_id, device_name, platform) VALUES ($1, $2, $3, $4, $5, $6)`,
        [crypto.randomUUID(), row.id, user.id, device.id, device.name, device.platform]
      );
      log(`${user.email} activated their license on ${device.platform === "web" ? "the website" : `"${device.name}"`}`);
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
};

/** Activates the owner's valid key on this desktop computer (after buying from the app). No-op when not possible. */
const activateOwnDevice = async (user, device) => {
  if (device?.platform !== "desktop" || !device.id) return false;
  const row = await activeLicense(user.id);
  if (!licenseIsValid(row)) return false;
  const activations = await activationsOf(row.id);
  if (isActivatedOn(activations, device)) return true;
  const { license_device_limit: limit } = await getSettings();
  if (activations.filter((item) => item.platform === "desktop").length >= limit) return false;
  await pool.query(
    `INSERT INTO license_activations (id, license_id, user_id, device_id, device_name, platform) VALUES ($1, $2, $3, $4, $5, 'desktop')
     ON CONFLICT DO NOTHING`,
    [crypto.randomUUID(), row.id, user.id, device.id, device.name]
  );
  log(`${user.email}'s license was activated on "${device.name}" after buying from the desktop app`);
  return true;
};

/** Remove one of the owner's computers (frees a device slot). The website cannot be removed. */
const deactivateDevice = async (user, activationId) => {
  const { rowCount } = await pool.query(
    `UPDATE license_activations SET deactivated_at = now()
      WHERE id = $1 AND user_id = $2 AND platform = 'desktop' AND deactivated_at IS NULL`,
    [activationId, user.id]
  );
  if (!rowCount) fail("That computer was not found.", 404);
};

/** Keeps "last seen" fresh (at most once an hour per device). */
const touch = (licenseId, device) => {
  if (!licenseId || !device?.id) return;
  void pool
    .query(
      `UPDATE license_activations SET last_seen_at = now()
        WHERE license_id = $1 AND device_id = $2 AND deactivated_at IS NULL AND last_seen_at < now() - interval '1 hour'`,
      [licenseId, device.id]
    )
    .catch(() => undefined);
};

/* ------------------------------------------------------------------ */
/* Admin                                                               */
/* ------------------------------------------------------------------ */

const listLicenses = async ({ search = "" } = {}) => {
  const values = [];
  let where = "";
  if (search) {
    values.push(`%${search.replace(/[%_\\]/g, "\\$&")}%`);
    where = `WHERE u.name ILIKE $1 OR u.email ILIKE $1 OR l.key_last4 ILIKE $1`;
  }
  const { rows } = await pool.query(
    `SELECT l.id, l.key_last4, l.status, l.created_at, l.revoked_at, l.revoked_reason, l.user_id, u.name AS user_name, u.email AS user_email,
            s.status AS sub_status, s.current_period_end AS sub_period_end,
            (SELECT count(*)::int FROM license_activations a WHERE a.license_id = l.id AND a.deactivated_at IS NULL AND a.platform = 'desktop') AS desktops,
            (SELECT max(a.last_seen_at) FROM license_activations a WHERE a.license_id = l.id) AS last_seen_at
       FROM licenses l JOIN users u ON u.id = l.user_id LEFT JOIN subscriptions s ON s.id = l.subscription_id
       ${where} ORDER BY l.created_at DESC LIMIT 500`,
    values
  );
  return rows.map((row) => ({
    id: row.id,
    last4: row.key_last4,
    state: licenseState({ status: row.status, sub_status: row.sub_status, sub_period_end: row.sub_period_end }),
    subscription_status: row.sub_status,
    valid_until: row.sub_period_end,
    desktops: row.desktops,
    last_seen_at: row.last_seen_at,
    created_at: row.created_at,
    revoked_at: row.revoked_at,
    revoked_reason: row.revoked_reason,
    user: { id: row.user_id, name: row.user_name, email: row.user_email },
  }));
};

const adminRevoke = async (admin, licenseId, reason) => {
  const text = typeof reason === "string" && reason.trim() ? reason.trim().slice(0, 300) : "Revoked by an admin";
  const { rows } = await pool.query(
    `UPDATE licenses SET status = 'revoked', revoked_at = now(), revoked_reason = $2, revoked_by = $3, updated_at = now()
      WHERE id = $1 AND status = 'active' RETURNING user_id`,
    [licenseId, text, admin.id]
  );
  if (!rows[0]) fail("License not found or already revoked.", 404);
  await pool.query(`UPDATE license_activations SET deactivated_at = now() WHERE license_id = $1 AND deactivated_at IS NULL`, [licenseId]);
  log(`${admin.email} revoked license ${licenseId}: ${text}`);
};

/** Admin: sign the key out of every computer (the user enters it again on the computers they still use). */
const adminResetDevices = async (admin, licenseId) => {
  const { rowCount } = await pool.query(
    `UPDATE license_activations SET deactivated_at = now() WHERE license_id = $1 AND platform = 'desktop' AND deactivated_at IS NULL`,
    [licenseId]
  );
  log(`${admin.email} reset ${rowCount} desktop activation(s) of license ${licenseId}`);
  return { reset: rowCount };
};

/** Admin: give a user whose key was revoked a new one (their subscription must still be active to use it). */
const adminIssue = async (admin, userId) => {
  const sub = await pool.query(
    `SELECT id FROM subscriptions WHERE user_id = $1 ORDER BY (status IN ('active', 'trialing', 'past_due')) DESC, created_at DESC LIMIT 1`,
    [userId]
  );
  const id = await ensureLicense(userId, sub.rows[0]?.id ?? null, { force: true });
  log(`${admin.email} issued a license key for user ${userId}`);
  return { id };
};

module.exports = {
  activate,
  activateOwnDevice,
  activationsOf,
  activeLicense,
  adminIssue,
  adminResetDevices,
  adminRevoke,
  deactivateDevice,
  describe,
  ensureLicense,
  isActivatedOn,
  licenseIsValid,
  licenseState,
  listLicenses,
  normaliseKey,
  regenerate,
  touch,
};
