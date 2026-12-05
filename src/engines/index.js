"use strict";

/**
 * The supported database engines. Every adapter (src/engines/<id>.js) implements the same interface:
 *
 *   STEPS                        the named steps of a run (shown as progress; the first is CONNECTING_STEP)
 *   dataStep                     the step that copies the data (weighted most in the progress bar)
 *   test({ side, credentials, target })        → { database, server_version, tables, objects, empty, … }
 *   listDatabases({ side, credentials })        → { server_version, databases: [{ name, size_bytes?, objects?, accessible? }] }
 *   listTables(credentials)                    → { database, server_version, tables: [{ schema, name, estimated_rows, total_bytes, references }] }
 *   run(body, { signal, onStep, onProgress, onTable, onBytes, onSelection }) → result (see common.buildResult)
 *
 * Adapters are loaded on first use, so a problem with one driver never affects the others.
 */

const config = require("../config");
const { AppError } = require("../errors");
const { ENGINE_IDS, ENGINE_SPECS } = require("./specs");

const MODULES = {
  postgres: "./postgres",
  mysql: "./mysql",
  mariadb: "./mysql",
  mongodb: "./mongodb",
  mssql: "./mssql",
  sqlite: "./sqlite",
  oracle: "./oracle",
  cockroachdb: "./cockroach",
  redis: "./redis",
};

const loaded = new Map();

const load = (id) => {
  if (!MODULES[id]) throw new AppError(`Unknown database type "${id}".`, 422);
  if (!loaded.has(id)) {
    const adapter = require(MODULES[id]);
    loaded.set(id, typeof adapter.forEngine === "function" ? adapter.forEngine(id) : adapter);
  }
  return loaded.get(id);
};

const SQLITE_DESKTOP_ONLY =
  "SQLite databases are files on your computer, which this server cannot open. Use the desktop app to back up and restore SQLite files.";

/** Whether this backend can run the engine (SQLite files: only the desktop app, or when ALLOW_SQLITE_FILES=true). */
const availability = (id) => {
  if (id === "sqlite") {
    if (!(config.agent.remoteUrl || config.allowSqliteFiles)) return { available: false, message: SQLITE_DESKTOP_ONLY, desktop_only: true };
    try {
      require("node:sqlite");
    } catch {
      return { available: false, message: "This server's Node.js has no built-in SQLite (Node.js 22.13 or newer is needed).", desktop_only: false };
    }
  }
  return { available: true, message: null, desktop_only: id === "sqlite" };
};

const get = (id) => {
  const status = availability(id);
  if (!status.available) {
    const error = new AppError(status.message, 409);
    error.code = status.desktop_only ? "ENGINE_NEEDS_DESKTOP" : "ENGINE_UNAVAILABLE";
    throw error;
  }
  return load(id);
};

/** Steps of a run of this engine (for progress); works for runs recorded by any backend. */
const stepsFor = (id) => {
  try {
    return load(id || "postgres").STEPS;
  } catch {
    return load("postgres").STEPS;
  }
};

const dataStepFor = (id) => {
  try {
    return load(id || "postgres").dataStep;
  } catch {
    return "Copying table data";
  }
};

/** For GET /api/config: every implemented engine, what it needs and whether it can run here. */
const catalog = () =>
  ENGINE_IDS.map((id) => {
    const spec = ENGINE_SPECS[id];
    return {
      id,
      label: spec.label,
      default_port: spec.port,
      user: spec.user,
      name_label: spec.name.label,
      name_required: spec.name.required,
      options: spec.options,
      objects: spec.objects,
      select: spec.select,
      safety: spec.safety,
      ...availability(id),
    };
  });

module.exports = { availability, catalog, dataStepFor, get, stepsFor };
