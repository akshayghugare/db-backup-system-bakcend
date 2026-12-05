"use strict";

/**
 * Backup & restore of any supported database engine (src/engines). This file holds what is the same for every engine
 * — the checks before a run, "one run at a time", cancellation — and hands the actual work to the engine's adapter.
 */

const config = require("../config");
const engines = require("../engines");
const { hostKey, log, redact, secretsOf } = require("../engines/common");
const { ENGINE_SPECS } = require("../engines/specs");
const { AppError } = require("../errors");
const { assertRestoreTargetAllowed } = require("../local-guard");

/** Identity of the database a connection points to, to refuse copying a database onto itself. */
const targetIdentity = (credentials) =>
  credentials.DB_ENGINE === "sqlite"
    ? `sqlite:${String(credentials.DB_FILE).replace(/\\/g, "/").toLowerCase()}`
    : `${credentials.DB_ENGINE}:${hostKey(credentials.DB_HOST)}:${credentials.DB_PORT}:${credentials.DB_SERVICE || ""}:${credentials.DB_INSTANCE || ""}:${credentials.DB_NAME}`;

const sameTarget = (from, to) => targetIdentity(from) === targetIdentity(to);

const isUserDatabase = (credentials) =>
  (credentials.DB_ENGINE || "postgres") === "postgres" &&
  credentials.DB_NAME === config.database.database &&
  credentials.DB_PORT === config.database.port;

const assertNotUserDatabase = (credentials) => {
  if (isUserDatabase(credentials)) {
    throw new AppError(
      `Restore TO cannot be "${credentials.DB_NAME}" — that database holds this tool's user accounts. Choose another database.`,
      422
    );
  }
};

/** Restore TO checks for the chosen target: SQLite files are always on this computer; servers by host. */
const assertTarget = async (credentials, target) => {
  if (credentials.DB_ENGINE === "sqlite") {
    if (target === "remote") throw new AppError('A SQLite file is on this computer — choose "Local database" for it.', 422);
    return;
  }
  await assertRestoreTargetAllowed(credentials.DB_HOST, target);
};

const withSecretsHidden = async (credentials, work) => {
  try {
    return await work();
  } catch (error) {
    if (error instanceof AppError) error.message = redact(error.message, secretsOf(credentials));
    throw error;
  }
};

const testConnection = async ({ side, credentials, target = "local" }) => {
  const engine = engines.get(credentials.DB_ENGINE);
  if (side === "to") {
    await assertTarget(credentials, target);
    assertNotUserDatabase(credentials);
  }
  const data = await withSecretsHidden(credentials, () => engine.test({ side, credentials, target }));
  return { engine: credentials.DB_ENGINE, engine_label: ENGINE_SPECS[credentials.DB_ENGINE].label, ...data };
};

/** The databases (Oracle: schemas, Redis: numbered databases) on a server, to pick Backup FROM / Restore TO from. */
const listDatabases = async ({ side, credentials, target = "local" }) => {
  const engine = engines.get(credentials.DB_ENGINE);
  if (side === "to") await assertTarget(credentials, target);
  const data = await withSecretsHidden(credentials, () => engine.listDatabases({ side, credentials, target }));
  const hidden = side === "to" && credentials.DB_ENGINE === "postgres" ? (name) => isUserDatabase({ ...credentials, DB_NAME: name }) : () => false;
  return {
    engine: credentials.DB_ENGINE,
    engine_label: ENGINE_SPECS[credentials.DB_ENGINE].label,
    name_label: ENGINE_SPECS[credentials.DB_ENGINE].name.label,
    server_version: data.server_version ?? null,
    databases: data.databases.filter((item) => !hidden(item.name)),
    note: data.note ?? null,
  };
};

const listTables = async (credentials) => {
  const engine = engines.get(credentials.DB_ENGINE);
  const data = await withSecretsHidden(credentials, () => engine.listTables(credentials));
  return { engine: credentials.DB_ENGINE, engine_label: ENGINE_SPECS[credentials.DB_ENGINE].label, ...data };
};

const assertRunnable = async (body) => {
  const { from, to } = body;
  engines.get(from.DB_ENGINE);
  const target = body.restore_target || "local";
  await assertTarget(to, target);
  if (target === "remote" && body.confirm_remote_restore !== true) {
    throw new AppError("Restoring into a deployed database replaces its data — confirm it to continue.", 422);
  }
  assertNotUserDatabase(to);
  if (body.confirm_destination_name !== to.DB_NAME) {
    throw new AppError(
      `Confirmation does not match. Type the Restore TO database name exactly ("${to.DB_NAME}") to confirm.`,
      422
    );
  }
  if (sameTarget(from, to)) {
    throw new AppError("Backup FROM and Restore TO point to the same database. Choose a different destination.", 422);
  }
};

let running = false;

const isRunning = () => running;

/**
 * Runs one backup & restore. callbacks: onStep, onProgress, onTable, onBytes, onSelection, and signal (AbortSignal):
 * aborting it cancels the run — the engine stops at the next safe point and cleans up / rolls back.
 */
const backupAndRestore = async (body, { actor = "unknown", ...callbacks } = {}) => {
  const { from, to } = body;
  await assertRunnable(body);
  if (running) throw new AppError("A backup & restore is already running. Wait for it to finish.", 409);
  const engine = engines.get(from.DB_ENGINE);

  running = true;
  try {
    log(
      `Backup & restore (${ENGINE_SPECS[from.DB_ENGINE].label}) started by ${actor}: "${from.DB_NAME}" → "${to.DB_NAME}" ` +
        `(${body.restore_target === "remote" ? `DEPLOYED database on ${to.DB_HOST}` : "local database"}) ` +
        `(${body.mode === "SELECTED" ? `${body.selected_tables.length} selected ${ENGINE_SPECS[from.DB_ENGINE].objects}` : "everything"}, overwrite allowed: ${body.overwrite_destination})`
    );
    const result = await engine.run(body, callbacks);
    log(result.message);
    return result;
  } catch (error) {
    if (error instanceof AppError) error.message = redact(error.message, secretsOf(from, to));
    log(`Backup & restore "${from.DB_NAME}" → "${to.DB_NAME}" failed: ${error.message}`);
    throw error;
  } finally {
    running = false;
  }
};

module.exports = { assertRunnable, backupAndRestore, isRunning, listDatabases, listTables, testConnection };
