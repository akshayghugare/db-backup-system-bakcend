"use strict";

/**
 * What each supported database engine needs from a connection (pure data, shared by validation, the engines and
 * GET /api/config). Adding an engine: add its spec here and an adapter in src/engines/<id>.js (see index.js).
 *
 *  label        shown in the UI and in messages
 *  port         default port (0 = no network connection, e.g. SQLite files)
 *  user         "required" | "optional" | "none"
 *  name         how the "database" being copied is called, its pattern / max length, and whether it may be empty
 *  options      extra (non-secret) connection settings this engine accepts, besides host/port/user/password/SSL
 *  objects      what a copy unit is called ("tables" / "collections" / "keys") — used in messages
 *  select       whether "Only selected tables" is possible
 *  safety       what happens to Restore TO if a copy fails half-way:
 *                 "transaction" – everything is rolled back
 *                 "staged"      – the copy is built in temporary tables/collections and swapped in at the end
 *                 "none"        – the engine cannot undo schema changes; Restore TO may be left partly restored
 */

const NAME = /^[A-Za-z0-9_$-]+$/;

const ENGINE_SPECS = {
  postgres: {
    label: "PostgreSQL",
    port: 5432,
    user: "required",
    name: { label: "database", pattern: NAME, max: 63, required: true },
    options: [],
    objects: "tables",
    select: true,
    safety: "transaction",
  },
  mysql: {
    label: "MySQL",
    port: 3306,
    user: "required",
    name: { label: "database", pattern: NAME, max: 64, required: true },
    options: [],
    objects: "tables",
    select: true,
    safety: "staged",
  },
  mariadb: {
    label: "MariaDB",
    port: 3306,
    user: "required",
    name: { label: "database", pattern: NAME, max: 64, required: true },
    options: [],
    objects: "tables",
    select: true,
    safety: "staged",
  },
  mongodb: {
    label: "MongoDB",
    port: 27017,
    user: "optional",
    // MongoDB database names cannot contain . $ / \ space or quotes.
    name: { label: "database", pattern: /^[A-Za-z0-9_-]+$/, max: 63, required: true },
    options: ["DB_AUTH_SOURCE", "DB_SRV", "DB_REPLICA_SET"],
    objects: "collections",
    select: true,
    safety: "staged",
  },
  mssql: {
    label: "SQL Server",
    port: 1433,
    user: "required",
    name: { label: "database", pattern: NAME, max: 128, required: true },
    options: ["DB_INSTANCE"],
    objects: "tables",
    select: true,
    safety: "transaction",
  },
  sqlite: {
    label: "SQLite",
    port: 0,
    user: "none",
    name: { label: "file", pattern: null, max: 128, required: false },
    options: ["DB_FILE"],
    objects: "tables",
    select: true,
    safety: "transaction",
  },
  oracle: {
    label: "Oracle",
    port: 1521,
    user: "required",
    // The "database" copied in Oracle is a schema (defaults to the user's own schema).
    name: { label: "schema", pattern: /^[A-Za-z0-9_$#]+$/, max: 128, required: false },
    options: ["DB_SERVICE"],
    objects: "tables",
    select: true,
    safety: "none",
  },
  cockroachdb: {
    label: "CockroachDB",
    port: 26257,
    user: "required",
    name: { label: "database", pattern: NAME, max: 63, required: true },
    options: [],
    objects: "tables",
    select: true,
    safety: "none",
  },
  redis: {
    label: "Redis",
    port: 6379,
    user: "optional",
    // A Redis "database" is a numbered keyspace (0, 1, 2 …).
    name: { label: "database number", pattern: /^\d{1,5}$/, max: 5, required: false, fallback: "0" },
    options: [],
    objects: "keys",
    select: false,
    safety: "none",
  },
};

const ENGINE_IDS = Object.keys(ENGINE_SPECS);
const DEFAULT_ENGINE = "postgres";

module.exports = { DEFAULT_ENGINE, ENGINE_IDS, ENGINE_SPECS };
