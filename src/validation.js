"use strict";

const { AppError } = require("./errors");

const HOST_PATTERN = /^[A-Za-z0-9._:-]+$/;
const NAME_PATTERN = /^[A-Za-z0-9_$-]+$/;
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

const validateCredentials = (input, side) => {
  const label = SIDE_LABEL[side];
  if (!isPlainObject(input)) throw new AppError(`${label} database details are required`, 422);

  const host = typeof input.DB_HOST === "string" ? input.DB_HOST.trim() : "";
  if (!host) throw new AppError(`${label}: DB_HOST is required`, 422);
  if (host.length > 255 || !HOST_PATTERN.test(host)) {
    throw new AppError(`${label}: DB_HOST must be a host name or IP address only, without postgres://, a port or a path`, 422);
  }

  const port = input.DB_PORT === undefined || input.DB_PORT === "" ? 5432 : Number(input.DB_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new AppError(`${label}: DB_PORT must be a number from 1 to 65535`, 422);
  }

  const user = typeof input.DB_USER === "string" ? input.DB_USER.trim() : "";
  if (!user) throw new AppError(`${label}: DB_USER is required`, 422);
  if (user.length > 63 || CONTROL_CHARS.test(user)) throw new AppError(`${label}: DB_USER is not valid`, 422);

  const password = input.DB_PASSWORD === undefined || input.DB_PASSWORD === null ? "" : input.DB_PASSWORD;
  if (typeof password !== "string" || password.length > 1024 || /\u0000/.test(password)) {
    throw new AppError(`${label}: DB_PASSWORD is not valid`, 422);
  }

  const name = typeof input.DB_NAME === "string" ? input.DB_NAME.trim() : "";
  if (!name) throw new AppError(`${label}: DB_NAME is required`, 422);
  if (name.length > 63 || !NAME_PATTERN.test(name)) {
    throw new AppError(`${label}: DB_NAME can only contain letters, digits, _, $ and - (at most 63 characters)`, 422);
  }

  if (input.DB_SSL !== undefined && typeof input.DB_SSL !== "boolean") {
    throw new AppError(`${label}: DB_SSL must be true or false`, 422);
  }

  return { DB_HOST: host, DB_PORT: port, DB_USER: user, DB_PASSWORD: password, DB_NAME: name, DB_SSL: input.DB_SSL === true };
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
  if (body.overwrite_destination !== undefined && typeof body.overwrite_destination !== "boolean") {
    throw new AppError("overwrite_destination must be true or false", 422);
  }
  const confirm = typeof body.confirm_destination_name === "string" ? body.confirm_destination_name.trim() : "";
  if (!confirm) {
    throw new AppError("Type the Restore TO database name in confirm_destination_name to confirm", 422);
  }
  const mode = body.mode === undefined ? "FULL" : body.mode;
  if (mode !== "FULL" && mode !== "SELECTED") throw new AppError('mode must be "FULL" or "SELECTED"', 422);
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
    if (!schema || !name || schema.length > 63 || name.length > 63 || CONTROL_CHARS.test(schema + name)) {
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
  validateJobId,
  validateListTables,
  validateLogin,
  validateRegister,
  validateSaveConnection,
  validateTestConnection,
};
