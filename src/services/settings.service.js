"use strict";

/**
 * Admin-editable app settings (table app_settings), shared by the website and every desktop app because they use
 * the same database. Read through a short cache so a busy server does not query them on every request.
 */

const { pool } = require("../db");
const { AppError } = require("../errors");

/**
 * Features that can be offered on the free plan or only to subscribers. Each key is enforced on the server:
 * full_copy / selected_tables / overwrite_destination when a run starts, desktop_app when a desktop setup password
 * is issued or used.
 */
const FEATURES = [
  { key: "full_copy", label: "Full database copy", description: "Copy every table of a database." },
  { key: "selected_tables", label: "Selected tables only", description: "Pick only the tables you need; related tables come along." },
  { key: "overwrite_destination", label: "Replace an existing local database", description: "Restore into a database that already has tables." },
  { key: "desktop_app", label: "Desktop app", description: "Restore straight into PostgreSQL on your own computer." },
];
const FEATURE_KEYS = new Set(FEATURES.map((feature) => feature.key));

const DEFAULTS = {
  free_uses_limit: 3,
  features: Object.fromEntries(FEATURES.map((feature) => [feature.key, "free"])),
  auto_approve_new_users: false,
  // How many computers can use one license key with the desktop app (the website is always allowed).
  license_device_limit: 2,
  upgrade_headline: "Unlock unlimited backups & restores",
  upgrade_message: "You have used all your free operations. Subscribe to keep copying databases — on the website and in the desktop app.",
};

const CACHE_MS = 10_000;
let cache = null;

const getSettings = async () => {
  if (cache && cache.expires > Date.now()) return cache.value;
  const { rows } = await pool.query(`SELECT key, value FROM app_settings`);
  const stored = Object.fromEntries(rows.map((row) => [row.key, row.value]));
  const value = {
    ...DEFAULTS,
    ...stored,
    features: { ...DEFAULTS.features, ...(stored.features || {}) },
  };
  cache = { value, expires: Date.now() + CACHE_MS };
  return value;
};

const clearCache = () => {
  cache = null;
};

const cleanText = (value, name, max) => {
  if (typeof value !== "string") throw new AppError(`${name} must be text.`, 422);
  const text = value.trim();
  if (text.length < 3 || text.length > max) throw new AppError(`${name} must be 3 to ${max} characters long.`, 422);
  return text;
};

/** Validates a partial update; only known settings are accepted. */
const validatePatch = (input) => {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new AppError("Send the settings to change as an object.", 422);
  const patch = {};
  if ("free_uses_limit" in input) {
    const limit = Number(input.free_uses_limit);
    if (!Number.isInteger(limit) || limit < 0 || limit > 100) throw new AppError("Free uses must be a whole number from 0 to 100.", 422);
    patch.free_uses_limit = limit;
  }
  if ("features" in input) {
    if (!input.features || typeof input.features !== "object") throw new AppError("features must be an object.", 422);
    const features = {};
    for (const [key, tier] of Object.entries(input.features)) {
      if (!FEATURE_KEYS.has(key)) throw new AppError(`Unknown feature "${key}".`, 422);
      if (tier !== "free" && tier !== "paid") throw new AppError(`Feature "${key}" must be "free" or "paid".`, 422);
      features[key] = tier;
    }
    patch.features = features;
  }
  if ("auto_approve_new_users" in input) patch.auto_approve_new_users = input.auto_approve_new_users === true;
  if ("license_device_limit" in input) {
    const limit = Number(input.license_device_limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw new AppError("Devices per license must be a whole number from 1 to 20.", 422);
    patch.license_device_limit = limit;
  }
  if ("upgrade_headline" in input) patch.upgrade_headline = cleanText(input.upgrade_headline, "Upgrade headline", 120);
  if ("upgrade_message" in input) patch.upgrade_message = cleanText(input.upgrade_message, "Upgrade message", 400);
  return patch;
};

const updateSettings = async (admin, input) => {
  const patch = validatePatch(input);
  const current = await getSettings();
  if (patch.features) patch.features = { ...current.features, ...patch.features };
  for (const [key, value] of Object.entries(patch)) {
    await pool.query(
      `INSERT INTO app_settings (key, value, updated_at, updated_by) VALUES ($1, $2, now(), $3)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now(), updated_by = EXCLUDED.updated_by`,
      [key, JSON.stringify(value), admin.id]
    );
  }
  clearCache();
  console.log(`[${new Date().toISOString()}] ${admin.email} changed settings: ${Object.keys(patch).join(", ")}`);
  return getSettings();
};

module.exports = { DEFAULTS, FEATURES, clearCache, getSettings, updateSettings };
