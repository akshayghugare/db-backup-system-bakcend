"use strict";

const { DEFAULT_ENGINE, ENGINE_IDS, ENGINE_SPECS } = require("./engines/specs");
const { AppError } = require("./errors");

const HOST_PATTERN = /^[A-Za-z0-9._:-]+$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

const SIDE_LABEL = { from: "Backup FROM", to: "Restore TO" };
// Where Restore TO points: "local" = a database on the computer running the backend (localhost only),
// "remote" = a deployed database (staging, production…). Defaults to "local" for older clients.
const RESTORE_TARGETS = new Set(["local", "remote"]);

const validateRestoreTarget = (value) => {
  const target = value === undefined || value === null || value === "" ? "local" : value;
  if (!RESTORE_TARGETS.has(target)) throw new AppError('restore_target must be "local" or "remote"', 422);
  return target;
};

const isPlainObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

const SQLITE_EXTENSIONS = /\.(db|sqlite|sqlite3|db3|s3db|sl3)$/i;

/**
 * A SQLite database file. Checked without touching the disk (the website also validates runs that happen in a desktop
 * app on another operating system), so both Windows ("C:\…") and POSIX ("/…") absolute paths are accepted.
 * Relative paths, "..", network shares and other file types are refused.
 */
const validateSqliteFile = (value, label) => {
  const file = typeof value === "string" ? value.trim() : "";
  if (!file) throw new AppError(`${label}: choose the SQLite database file (DB_FILE)`, 422);
  if (file.length > 1024 || CONTROL_CHARS.test(file)) throw new AppError(`${label}: DB_FILE is not a valid file path`, 422);
  const windows = /^[A-Za-z]:[\\/]/.test(file);
  const posix = file.startsWith("/") && !file.startsWith("//");
  if (!windows && !posix) throw new AppError(`${label}: DB_FILE must be a full path, e.g. C:\\data\\app.db or /home/me/app.db`, 422);
  if (file.split(/[\\/]+/).some((segment) => segment === "..")) throw new AppError(`${label}: DB_FILE cannot contain ".."`, 422);
  if (!SQLITE_EXTENSIONS.test(file)) {
    throw new AppError(`${label}: DB_FILE must be a SQLite file ending in .db, .sqlite, .sqlite3, .db3, .s3db or .sl3`, 422);
  }
  return file;
};

const optionalText = (input, key, pattern, label, message) => {
  const value = typeof input[key] === "string" ? input[key].trim() : "";
  if (value && !pattern.test(value)) throw new AppError(`${label}: ${message}`, 422);
  return value;
};

/**
 * Database connection details. DB_ENGINE picks the database type (default "postgres", so older clients keep working);
 * the other keys are checked for what that engine needs (src/engines/specs.js). Only known keys are returned.
 * requireName: false for database discovery, where the database is what the user is about to pick.
 */
const validateCredentials = (input, side, { requireName = true } = {}) => {
  const label = SIDE_LABEL[side];
  if (!isPlainObject(input)) throw new AppError(`${label} database details are required`, 422);

  const engine = input.DB_ENGINE === undefined || input.DB_ENGINE === null || input.DB_ENGINE === "" ? DEFAULT_ENGINE : input.DB_ENGINE;
  const spec = ENGINE_SPECS[engine];
  if (typeof engine !== "string" || !spec) throw new AppError(`${label}: DB_ENGINE must be one of ${ENGINE_IDS.join(", ")}`, 422);

  if (input.DB_SSL !== undefined && typeof input.DB_SSL !== "boolean") {
    throw new AppError(`${label}: DB_SSL must be true or false`, 422);
  }
  const password = input.DB_PASSWORD === undefined || input.DB_PASSWORD === null ? "" : input.DB_PASSWORD;
  if (typeof password !== "string" || password.length > 1024 || /\u0000/.test(password)) {
    throw new AppError(`${label}: DB_PASSWORD is not valid`, 422);
  }

  // A file on this computer: no host, port or user.
  if (engine === "sqlite") {
    const file = validateSqliteFile(input.DB_FILE, label);
    const base = file.split(/[\\/]/).pop();
    return {
      DB_ENGINE: engine,
      DB_HOST: "localhost",
      DB_PORT: 0,
      DB_USER: "",
      DB_PASSWORD: "",
      DB_NAME: base.slice(0, spec.name.max),
      DB_SSL: false,
      DB_FILE: file,
    };
  }

  const srv = engine === "mongodb" && input.DB_SRV === true;
  if (input.DB_SRV !== undefined && typeof input.DB_SRV !== "boolean") throw new AppError(`${label}: DB_SRV must be true or false`, 422);

  const host = typeof input.DB_HOST === "string" ? input.DB_HOST.trim() : "";
  if (!host) throw new AppError(`${label}: DB_HOST is required`, 422);
  if (host.length > 255 || !HOST_PATTERN.test(host)) {
    throw new AppError(`${label}: DB_HOST must be a host name or IP address only, without a scheme (like ${engine}://), a port or a path`, 422);
  }

  const port = input.DB_PORT === undefined || input.DB_PORT === "" || input.DB_PORT === null || srv ? spec.port : Number(input.DB_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new AppError(`${label}: DB_PORT must be a number from 1 to 65535`, 422);
  }

  const user = typeof input.DB_USER === "string" ? input.DB_USER.trim() : "";
  if (!user && spec.user === "required") throw new AppError(`${label}: DB_USER is required`, 422);
  if (user.length > 128 || CONTROL_CHARS.test(user)) throw new AppError(`${label}: DB_USER is not valid`, 422);

  let name = typeof input.DB_NAME === "string" ? input.DB_NAME.trim() : typeof input.DB_NAME === "number" ? String(input.DB_NAME) : "";
  if (engine === "oracle") name = (name || user).toUpperCase();
  if (!name && spec.name.fallback !== undefined) name = spec.name.fallback;
  if (!name && requireName && spec.name.required) throw new AppError(`${label}: DB_NAME is required`, 422);
  if (name && (name.length > spec.name.max || !spec.name.pattern.test(name))) {
    throw new AppError(
      engine === "redis"
        ? `${label}: DB_NAME must be the Redis database number (0, 1, 2 …)`
        : `${label}: DB_NAME can only contain letters, digits, ${engine === "oracle" ? "_, $ and #" : engine === "mongodb" ? "_ and -" : "_, $ and -"} (at most ${spec.name.max} characters)`,
      422
    );
  }

  const credentials = { DB_ENGINE: engine, DB_HOST: host, DB_PORT: port, DB_USER: user, DB_PASSWORD: password, DB_NAME: name, DB_SSL: input.DB_SSL === true };

  if (engine === "mongodb") {
    credentials.DB_SRV = srv;
    credentials.DB_AUTH_SOURCE = optionalText(input, "DB_AUTH_SOURCE", /^[A-Za-z0-9_$-]{1,63}$/, label, "DB_AUTH_SOURCE must be a database name");
    credentials.DB_REPLICA_SET = optionalText(input, "DB_REPLICA_SET", /^[A-Za-z0-9_.-]{1,128}$/, label, "DB_REPLICA_SET is not valid");
    if (srv && !/^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+){2,}$/.test(host)) {
      throw new AppError(`${label}: with DB_SRV (mongodb+srv://) DB_HOST must be the cluster's DNS name, e.g. cluster0.abcde.mongodb.net`, 422);
    }
  }
  if (engine === "mssql") {
    credentials.DB_INSTANCE = optionalText(input, "DB_INSTANCE", /^[A-Za-z0-9_$-]{1,16}$/, label, "DB_INSTANCE must be an instance name such as SQLEXPRESS");
  }
  if (engine === "oracle") {
    const service = optionalText(input, "DB_SERVICE", /^[A-Za-z0-9_.$#-]{1,128}$/, label, "DB_SERVICE must be a service name such as ORCLPDB1 or FREEPDB1");
    if (!service) throw new AppError(`${label}: DB_SERVICE (the Oracle service name, e.g. ORCLPDB1) is required`, 422);
    credentials.DB_SERVICE = service;
  }
  return credentials;
};

const validateTestConnection = (body) => {
  if (!isPlainObject(body)) throw new AppError("The request body must be a JSON object", 422);
  if (body.side !== "from" && body.side !== "to") throw new AppError('side must be "from" or "to"', 422);
  return {
    side: body.side,
    credentials: validateCredentials(body.credentials, body.side),
    target: body.side === "to" ? validateRestoreTarget(body.restore_target) : null,
  };
};

const validateBackupRestore = (body) => {
  if (!isPlainObject(body)) throw new AppError("The request body must be a JSON object", 422);
  const from = validateCredentials(body.from, "from");
  const to = validateCredentials(body.to, "to");
  if (from.DB_ENGINE !== to.DB_ENGINE) {
    throw new AppError(
      `Backup FROM is ${ENGINE_SPECS[from.DB_ENGINE].label} but Restore TO is ${ENGINE_SPECS[to.DB_ENGINE].label}. Both must be the same database type.`,
      422
    );
  }
  if (body.overwrite_destination !== undefined && typeof body.overwrite_destination !== "boolean") {
    throw new AppError("overwrite_destination must be true or false", 422);
  }
  const confirm = typeof body.confirm_destination_name === "string" ? body.confirm_destination_name.trim() : "";
  if (!confirm) {
    throw new AppError("Type the Restore TO database name in confirm_destination_name to confirm", 422);
  }
  const mode = body.mode === undefined ? "FULL" : body.mode;
  if (mode !== "FULL" && mode !== "SELECTED") throw new AppError('mode must be "FULL" or "SELECTED"', 422);
  if (mode === "SELECTED" && !ENGINE_SPECS[from.DB_ENGINE].select) {
    throw new AppError(`${ENGINE_SPECS[from.DB_ENGINE].label} is always copied in full — choose all ${ENGINE_SPECS[from.DB_ENGINE].objects}.`, 422);
  }
  const selected = mode === "SELECTED" ? validateSelectedTables(body.selected_tables) : [];
  const restoreTarget = validateRestoreTarget(body.restore_target);
  if (restoreTarget === "remote" && body.confirm_remote_restore !== true) {
    throw new AppError(
      "Restoring into a deployed database replaces its data. Tick the confirmation (confirm_remote_restore) to continue.",
      422
    );
  }
  return {
    from,
    to,
    restore_target: restoreTarget,
    confirm_remote_restore: body.confirm_remote_restore === true,
    mode,
    selected_tables: selected,
    overwrite_destination: body.overwrite_destination === true,
    confirm_destination_name: confirm,
  };
};

const MAX_SELECTED_TABLES = 10_000;

const validateSelectedTables = (value) => {
  if (!Array.isArray(value) || value.length === 0) {
    throw new AppError("Select at least one table, or choose to copy all tables", 422);
  }
  if (value.length > MAX_SELECTED_TABLES) throw new AppError(`At most ${MAX_SELECTED_TABLES} tables can be selected`, 422);
  const seen = new Set();
  const tables = [];
  for (const item of value) {
    const schema = typeof item?.schema === "string" ? item.schema : "";
    const name = typeof item?.name === "string" ? item.name : "";
    if (!schema || !name || schema.length > 128 || name.length > 255 || CONTROL_CHARS.test(schema + name)) {
      throw new AppError("Each selected table needs a valid schema and name", 422);
    }
    const key = JSON.stringify([schema, name]);
    if (seen.has(key)) continue;
    seen.add(key);
    tables.push({ schema, name });
  }
  return tables;
};

const validateListTables = (body) => {
  if (!isPlainObject(body)) throw new AppError("The request body must be a JSON object", 422);
  return { credentials: validateCredentials(body.credentials, "from") };
};

/** POST /api/databases: { side, credentials (DB_NAME optional), restore_target? } — lists the databases on that server. */
const validateDiscovery = (body) => {
  if (!isPlainObject(body)) throw new AppError("The request body must be a JSON object", 422);
  const side = body.side === "to" ? "to" : "from";
  return {
    side,
    credentials: validateCredentials(body.credentials, side, { requireName: false }),
    target: side === "to" ? validateRestoreTarget(body.restore_target) : null,
  };
};

/** POST /api/connections: { credentials, side?: "from" | "to", label?, save_password? } */
const validateSaveConnection = (body) => {
  if (!isPlainObject(body)) throw new AppError("The request body must be a JSON object", 422);
  const side = body.side === undefined || body.side === null ? null : body.side;
  if (side !== null && side !== "from" && side !== "to") throw new AppError('side must be "from" or "to"', 422);
  if (body.save_password !== undefined && typeof body.save_password !== "boolean") {
    throw new AppError("save_password must be true or false", 422);
  }
  return {
    credentials: validateCredentials(body.credentials, side ?? "from"),
    side,
    label: body.label,
    savePassword: body.save_password !== false,
  };
};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const validateJobId = (value) => {
  if (!UUID_PATTERN.test(String(value || ""))) throw new AppError("Job not found", 404);
  return String(value).toLowerCase();
};

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const validateEmail = (value) => {
  const email = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!email) throw new AppError("Enter your email address", 422);
  if (email.length > 254 || !EMAIL_PATTERN.test(email)) throw new AppError("Enter a valid email address", 422);
  return email;
};

const validateRegister = (body) => {
  if (!isPlainObject(body)) throw new AppError("The request body must be a JSON object", 422);
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!name) throw new AppError("Enter your name", 422);
  if (name.length > 100 || CONTROL_CHARS.test(name)) throw new AppError("Name must be at most 100 characters", 422);
  const email = validateEmail(body.email);
  const password = typeof body.password === "string" ? body.password : "";
  if (password.length < 8) throw new AppError("Password must be at least 8 characters", 422);
  if (password.length > 128) throw new AppError("Password must be at most 128 characters", 422);
  if (!/[A-Za-z]/.test(password) || !/\d/.test(password)) {
    throw new AppError("Password must contain at least one letter and one number", 422);
  }
  return { name, email, password };
};

const validateLogin = (body) => {
  if (!isPlainObject(body)) throw new AppError("The request body must be a JSON object", 422);
  const email = validateEmail(body.email);
  const password = typeof body.password === "string" ? body.password : "";
  if (!password) throw new AppError("Enter your password", 422);
  if (password.length > 128) throw new AppError("The email or password is wrong.", 401);
  return { email, password };
};

module.exports = {
  validateBackupRestore,
  validateCredentials,
  validateDiscovery,
  validateJobId,
  validateListTables,
  validateLogin,
  validateRegister,
  validateSaveConnection,
  validateTestConnection,
};
