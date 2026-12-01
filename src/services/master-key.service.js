"use strict";

/**
 * Owner master key (table master_access_keys — managed only directly in the database).
 *
 * Read-only for the application: nothing here (or anywhere) creates, changes or returns a master key. The only
 * operation is "does what the user typed match an active master key?", compared in constant time. A wrong entry
 * gets the same "key not valid" answer as any wrong license key, so the feature is invisible to others.
 */

const crypto = require("node:crypto");

const { pool } = require("../db");

const digest = (text) => crypto.createHash("sha256").update(String(text), "utf8").digest();

/** The id of the active master key equal to `input`, or null. */
const matchMasterKey = async (input) => {
  if (typeof input !== "string") return null;
  const typed = input.trim();
  if (!typed || typed.length > 200) return null;
  const { rows } = await pool.query(`SELECT id, key_value FROM master_access_keys WHERE is_active`);
  const typedDigest = digest(typed);
  let match = null;
  for (const row of rows) {
    // Check every row (no early exit) so timing does not reveal anything.
    if (crypto.timingSafeEqual(typedDigest, digest(String(row.key_value).trim())) && match === null) match = row.id;
  }
  return match;
};

/** Gives the account permanent full access (and approves it). */
const grant = async (user, keyId) => {
  await pool.query(
    `UPDATE users SET master_key_id = $2, master_access_at = now(), approval_status = 'APPROVED',
                      reviewed_at = coalesce(reviewed_at, now()) WHERE id = $1`,
    [user.id, keyId]
  );
  await pool.query(`UPDATE master_access_keys SET last_used_at = now() WHERE id = $1`, [keyId]);
  console.log(`[${new Date().toISOString()}] Master access granted to ${user.email}`);
};

module.exports = { grant, matchMasterKey };
