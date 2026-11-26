"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const MIGRATIONS_DIR = path.resolve(__dirname, "..", "migrations");
const FILE_PATTERN = /^\d{3,}_[a-z0-9_]+\.sql$/;
const UP_MARKER = /^--\s*migrate:up\s*$/im;
const DOWN_MARKER = /^--\s*migrate:down\s*$/im;

const parseMigration = (name, content) => {
  const upMatch = UP_MARKER.exec(content);
  const downMatch = DOWN_MARKER.exec(content);
  if (!upMatch) throw new Error(`Migration ${name} has no "-- migrate:up" section`);
  const upStart = upMatch.index + upMatch[0].length;
  const up = downMatch && downMatch.index > upStart ? content.slice(upStart, downMatch.index) : content.slice(upStart);
  const down = downMatch ? content.slice(downMatch.index + downMatch[0].length) : "";
  return {
    name,
    up: up.trim(),
    down: down.trim(),
    checksum: crypto.createHash("sha256").update(content.replace(/\r\n/g, "\n")).digest("hex"),
  };
};

const loadMigrations = () =>
  fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((file) => FILE_PATTERN.test(file))
    .sort()
    .map((file) => parseMigration(file, fs.readFileSync(path.join(MIGRATIONS_DIR, file), "utf8")));

const ensureMigrationsTable = async (client) => {
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name varchar(255) PRIMARY KEY,
      checksum char(64) NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `);
};

const appliedMigrations = async (client) => {
  const exists = await client.query(`SELECT to_regclass('public.schema_migrations') IS NOT NULL AS present`);
  if (!exists.rows[0].present) return new Map();
  const { rows } = await client.query(`SELECT name, checksum, applied_at FROM schema_migrations ORDER BY name`);
  return new Map(rows.map((row) => [row.name, row]));
};

const pendingMigrations = async (client) => {
  const applied = await appliedMigrations(client);
  return loadMigrations().filter((migration) => !applied.has(migration.name));
};

module.exports = { MIGRATIONS_DIR, appliedMigrations, ensureMigrationsTable, loadMigrations, pendingMigrations };
