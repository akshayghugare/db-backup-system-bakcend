"use strict";

const { Client } = require("pg");

const config = require("./config");
const { connectionOptions, createDatabaseIfMissing } = require("./db");
const { appliedMigrations, ensureMigrationsTable, loadMigrations } = require("./migrations");

const LOCK_KEY = "db_backup_local_migrations";

// The advisory lock makes it safe when two instances start at once (e.g. during a zero-downtime deploy).
const withClient = async (work) => {
  const client = new Client(connectionOptions(config.database.database));
  await client.connect();
  try {
    await client.query(`SELECT pg_advisory_lock(hashtext($1))`, [LOCK_KEY]);
    return await work(client);
  } finally {
    await client.query(`SELECT pg_advisory_unlock(hashtext($1))`, [LOCK_KEY]).catch(() => undefined);
    await client.end().catch(() => undefined);
  }
};

const warnChanged = (migrations, applied, log) => {
  for (const migration of migrations) {
    const row = applied.get(migration.name);
    if (row && row.checksum !== migration.checksum) {
      log(`  ! ${migration.name} was edited after it was applied (checksum differs). Create a new migration instead.`);
    }
  }
};

const up = async (client, log) => {
  await ensureMigrationsTable(client);
  const migrations = loadMigrations();
  const applied = await appliedMigrations(client);
  warnChanged(migrations, applied, log);
  const pending = migrations.filter((migration) => !applied.has(migration.name));
  if (pending.length === 0) {
    log("Database is up to date — no pending migrations.");
    return 0;
  }
  for (const migration of pending) {
    await client.query("BEGIN");
    try {
      await client.query(migration.up);
      await client.query(`INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)`, [migration.name, migration.checksum]);
      await client.query("COMMIT");
      log(`  ✓ applied ${migration.name}`);
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw new Error(`Migration ${migration.name} failed and was rolled back: ${error.message}`);
    }
  }
  log(`Applied ${pending.length} migration(s).`);
  return pending.length;
};

const down = async (client, log) => {
  await ensureMigrationsTable(client);
  const applied = await appliedMigrations(client);
  const last = [...applied.keys()].sort().pop();
  if (!last) {
    log("Nothing to roll back.");
    return;
  }
  const migration = loadMigrations().find((item) => item.name === last);
  if (!migration) throw new Error(`The file for applied migration ${last} is missing, so it cannot be rolled back.`);
  if (!migration.down) throw new Error(`Migration ${last} has no "-- migrate:down" section.`);
  await client.query("BEGIN");
  try {
    await client.query(migration.down);
    await client.query(`DELETE FROM schema_migrations WHERE name = $1`, [last]);
    await client.query("COMMIT");
    log(`  ✓ rolled back ${last}`);
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw new Error(`Rolling back ${last} failed and was undone: ${error.message}`);
  }
};

const status = async (client, log) => {
  const migrations = loadMigrations();
  const applied = await appliedMigrations(client);
  warnChanged(migrations, applied, log);
  for (const migration of migrations) {
    const row = applied.get(migration.name);
    log(`  ${row ? "✓ applied " : "· pending "} ${migration.name}${row ? `  (${new Date(row.applied_at).toISOString()})` : ""}`);
  }
  const pending = migrations.filter((migration) => !applied.has(migration.name)).length;
  log(pending === 0 ? "Database is up to date." : `${pending} pending migration(s). Run: npm run migrate`);
};

/** Creates the app database if needed, then applies every pending migration. */
const migrateUp = async (log = console.log) => {
  if (await createDatabaseIfMissing()) log(`  ✓ created database "${config.database.database}"`);
  return withClient((client) => up(client, log));
};

const migrateDown = (log = console.log) => withClient((client) => down(client, log));
const migrationStatus = (log = console.log) => withClient((client) => status(client, log));

module.exports = { migrateDown, migrateUp, migrationStatus };
