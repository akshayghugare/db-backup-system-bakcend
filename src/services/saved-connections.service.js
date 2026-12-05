"use strict";

/**
 * Saved database connections ("connection history"), so a user does not have to type the same details again.
 *
 * Security:
 *  - Every query is scoped to the signed-in user: nobody (admins included) can list or read another user's connections.
 *  - The password is encrypted with AES-256-GCM. The key is derived from CREDENTIALS_SECRET (→ LICENSE_SECRET → JWT_SECRET)
 *    and the ciphertext is bound to the row id and owner (additional authenticated data), so it cannot be copied to
 *    another row or account and still decrypt.
 *  - List answers never contain the password, only whether one is stored. It is decrypted only when its owner picks the
 *    connection (GET /api/connections/:id/credentials), which is rate-limited.
 *  - Nothing here is logged.
 */

const crypto = require("node:crypto");

const config = require("../config");
const { pool } = require("../db");
const { ENGINE_SPECS } = require("../engines/specs");
const { AppError } = require("../errors");

const MAX_PER_USER = 50;
const LABEL_MAX = 100;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

const cipherKey = () =>
  config.credentialsSecret ? crypto.createHash("sha256").update(`saved-connection:v1:${config.credentialsSecret}`).digest() : null;

const notConfigured = () =>
  new AppError(
    "Saving connections is not set up on this server. Set CREDENTIALS_SECRET (or JWT_SECRET) in the server environment.",
    503,
    "CREDENTIALS_STORE_DISABLED"
  );

const aad = (id, userId) => Buffer.from(`${id}:${userId}`, "utf8");

const encrypt = (text, id, userId) => {
  const key = cipherKey();
  if (!key) throw notConfigured();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad(id, userId));
  const data = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
  return `v1.${iv.toString("base64")}.${cipher.getAuthTag().toString("base64")}.${data.toString("base64")}`;
};

/** Returns the password, or null when it cannot be decrypted (e.g. the secret was changed). */
const decrypt = (value, id, userId) => {
  const key = cipherKey();
  if (!key || !value) return null;
  try {
    const [version, iv, tag, data] = String(value).split(".");
    if (version !== "v1") return null;
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64"));
    decipher.setAAD(aad(id, userId));
    decipher.setAuthTag(Buffer.from(tag, "base64"));
    return Buffer.concat([decipher.update(Buffer.from(data, "base64")), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
};

const cleanLabel = (value, fallback) => {
  if (value === undefined || value === null || value === "") return fallback.slice(0, LABEL_MAX);
  if (typeof value !== "string") throw new AppError("label must be text", 422);
  const label = value.trim().replace(/\s+/g, " ");
  if (!label) return fallback.slice(0, LABEL_MAX);
  if (label.length > LABEL_MAX || CONTROL_CHARS.test(label)) throw new AppError(`label must be at most ${LABEL_MAX} characters`, 422);
  return label;
};

const defaultLabel = (credentials) =>
  credentials.DB_ENGINE === "sqlite"
    ? `${credentials.DB_NAME} (SQLite file)`
    : credentials.DB_ENGINE === "redis"
      ? `Redis db ${credentials.DB_NAME} @ ${credentials.DB_HOST}`
      : `${credentials.DB_NAME} @ ${credentials.DB_HOST}`;

/** The engine's extra, non-secret settings (Oracle service, MongoDB auth database, SQLite file…), stored as JSON. */
const optionsOf = (credentials) => {
  const options = {};
  for (const key of ENGINE_SPECS[credentials.DB_ENGINE || "postgres"].options) {
    if (credentials[key] !== undefined && credentials[key] !== "" && credentials[key] !== false) options[key] = credentials[key];
  }
  return options;
};

/** What makes two saved connections "the same" (then saving again updates the existing one). */
const targetKey = (credentials) => {
  const engine = credentials.DB_ENGINE || "postgres";
  const extra =
    engine === "sqlite"
      ? String(credentials.DB_FILE).replace(/\\/g, "/").toLowerCase()
      : engine === "mongodb"
        ? `${credentials.DB_SRV ? "srv" : ""}:${credentials.DB_AUTH_SOURCE || ""}:${credentials.DB_REPLICA_SET || ""}`
        : engine === "mssql"
          ? credentials.DB_INSTANCE || ""
          : engine === "oracle"
            ? credentials.DB_SERVICE || ""
            : "";
  return [engine, credentials.DB_HOST.toLowerCase(), credentials.DB_PORT, credentials.DB_NAME, credentials.DB_USER, extra].join("|");
};

/** Public shape — never includes the password. */
const toEntry = (row) => ({
  id: row.id,
  engine: row.engine || "postgres",
  engine_label: ENGINE_SPECS[row.engine || "postgres"]?.label ?? row.engine,
  options: row.options || {},
  label: row.label,
  host: row.host,
  port: row.port,
  database: row.database_name,
  user: row.db_user,
  ssl: row.ssl,
  has_password: Boolean(row.password_encrypted),
  last_side: row.last_side,
  use_count: row.use_count,
  last_used_at: row.last_used_at,
  created_at: row.created_at,
  updated_at: row.updated_at,
});

const SELECT_COLUMNS = `id, engine, options, label, host, port, database_name, db_user, ssl, password_encrypted, last_side, use_count, last_used_at, created_at, updated_at`;

const list = async (userId) => {
  const { rows } = await pool.query(
    `SELECT ${SELECT_COLUMNS} FROM saved_connections WHERE user_id = $1 ORDER BY last_used_at DESC NULLS LAST, created_at DESC LIMIT $2`,
    [userId, MAX_PER_USER]
  );
  return { items: rows.map(toEntry), limit: MAX_PER_USER, enabled: Boolean(cipherKey()) };
};

/**
 * Saves a connection, or updates the existing one with the same host / port / database / user
 * (new password, SSL, label if given, and "last used").
 */
const save = async (userId, { credentials, label, side, savePassword = true }) => {
  if (!cipherKey()) throw notConfigured();
  const host = credentials.DB_HOST.toLowerCase();
  const values = { ...credentials, DB_ENGINE: credentials.DB_ENGINE || "postgres", DB_HOST: host };
  const key = targetKey(values);
  const options = JSON.stringify(optionsOf(values));
  const existing = await pool.query(`SELECT id FROM saved_connections WHERE user_id = $1 AND target_key = $2`, [userId, key]);
  const id = existing.rows[0]?.id ?? crypto.randomUUID();
  const passwordEncrypted = savePassword && values.DB_PASSWORD ? encrypt(values.DB_PASSWORD, id, userId) : null;

  if (existing.rows[0]) {
    const { rows } = await pool.query(
      `UPDATE saved_connections
          SET ssl = $3,
              password_encrypted = $4,
              label = COALESCE($5, label),
              last_side = COALESCE($6, last_side),
              options = $7,
              use_count = use_count + 1,
              last_used_at = now(),
              updated_at = now()
        WHERE id = $1 AND user_id = $2
        RETURNING ${SELECT_COLUMNS}`,
      [id, userId, values.DB_SSL, passwordEncrypted, label === undefined ? null : cleanLabel(label, defaultLabel(values)), side ?? null, options]
    );
    return { entry: toEntry(rows[0]), created: false };
  }

  const count = await pool.query(`SELECT count(*)::int AS count FROM saved_connections WHERE user_id = $1`, [userId]);
  if (count.rows[0].count >= MAX_PER_USER) {
    // Make room by dropping the least recently used connection instead of refusing.
    await pool.query(
      `DELETE FROM saved_connections WHERE id = (
         SELECT id FROM saved_connections WHERE user_id = $1 ORDER BY last_used_at ASC NULLS FIRST, created_at ASC LIMIT 1
       )`,
      [userId]
    );
  }
  try {
    const { rows } = await pool.query(
      `INSERT INTO saved_connections (id, user_id, label, host, port, database_name, db_user, ssl, password_encrypted, last_side, use_count, last_used_at,
                                     engine, options, target_key)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 1, now(), $11, $12, $13)
       RETURNING ${SELECT_COLUMNS}`,
      [id, userId, cleanLabel(label, defaultLabel(values)), host, values.DB_PORT, values.DB_NAME, values.DB_USER, values.DB_SSL, passwordEncrypted, side ?? null,
        values.DB_ENGINE, options, key]
    );
    return { entry: toEntry(rows[0]), created: true };
  } catch (error) {
    // Saved at the same moment from another tab: update that one instead.
    if (error.code === "23505") return save(userId, { credentials, label, side, savePassword });
    throw error;
  }
};

const findOwned = async (userId, id) => {
  const { rows } = await pool.query(`SELECT ${SELECT_COLUMNS} FROM saved_connections WHERE id = $1 AND user_id = $2`, [id, userId]);
  if (!rows[0]) throw new AppError("Saved connection not found", 404);
  return rows[0];
};

/** The full details (with the decrypted password) for the owner, to fill the form. Marks the connection as used. */
const reveal = async (userId, id) => {
  const row = await findOwned(userId, id);
  const password = row.password_encrypted ? decrypt(row.password_encrypted, row.id, userId) : "";
  await pool.query(`UPDATE saved_connections SET last_used_at = now(), use_count = use_count + 1 WHERE id = $1 AND user_id = $2`, [id, userId]);
  return {
    id: row.id,
    label: row.label,
    credentials: {
      DB_ENGINE: row.engine || "postgres",
      ...(row.options || {}),
      DB_HOST: row.host,
      DB_PORT: row.port,
      DB_USER: row.db_user,
      DB_PASSWORD: password ?? "",
      DB_NAME: row.database_name,
      DB_SSL: row.ssl,
    },
    // true when a password was saved but can no longer be decrypted (server secret changed).
    password_unavailable: Boolean(row.password_encrypted) && password === null,
  };
};

const rename = async (userId, id, label) => {
  const row = await findOwned(userId, id);
  const { rows } = await pool.query(
    `UPDATE saved_connections SET label = $3, updated_at = now() WHERE id = $1 AND user_id = $2 RETURNING ${SELECT_COLUMNS}`,
    [id, userId, cleanLabel(label, `${row.database_name} @ ${row.host}`)]
  );
  return toEntry(rows[0]);
};

/**
 * Edits a saved connection in place: new details (and password — an empty password keeps the saved one unless
 * keep_password is false) and/or a new label. Refused if the new details match another saved connection.
 */
const update = async (userId, id, { credentials, label, keepPassword = true }) => {
  const row = await findOwned(userId, id);
  const values = { ...credentials, DB_ENGINE: credentials.DB_ENGINE || "postgres", DB_HOST: credentials.DB_HOST.toLowerCase() };
  const key = targetKey(values);
  const clash = await pool.query(`SELECT id FROM saved_connections WHERE user_id = $1 AND target_key = $2 AND id <> $3`, [userId, key, id]);
  if (clash.rows[0]) throw new AppError("Another saved connection already has exactly these details.", 409);
  if (!cipherKey()) throw notConfigured();
  const password = values.DB_PASSWORD ? encrypt(values.DB_PASSWORD, id, userId) : keepPassword ? row.password_encrypted : null;
  const { rows } = await pool.query(
    `UPDATE saved_connections
        SET engine = $3, host = $4, port = $5, database_name = $6, db_user = $7, ssl = $8, password_encrypted = $9,
            options = $10, target_key = $11, label = $12, updated_at = now()
      WHERE id = $1 AND user_id = $2
      RETURNING ${SELECT_COLUMNS}`,
    [id, userId, values.DB_ENGINE, values.DB_HOST, values.DB_PORT, values.DB_NAME, values.DB_USER, values.DB_SSL, password,
      JSON.stringify(optionsOf(values)), key, label === undefined ? row.label : cleanLabel(label, defaultLabel(values))]
  );
  return toEntry(rows[0]);
};

const remove = async (userId, id) => {
  const { rowCount } = await pool.query(`DELETE FROM saved_connections WHERE id = $1 AND user_id = $2`, [id, userId]);
  if (rowCount === 0) throw new AppError("Saved connection not found", 404);
};

module.exports = { MAX_PER_USER, list, remove, rename, reveal, save, update };
