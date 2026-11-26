"use strict";

const { Client } = require("pg");

const config = require("../src/config");
const { connectionOptions, createDatabaseIfMissing } = require("../src/db");
const { appliedMigrations, ensureMigrationsTable, loadMigrations } = require("../src/migrations");

const LOCK_KEY = "db_backup_local_migrations";
const command = (process.argv[2] || "up").toLowerCase();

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

const warnChanged = (migrations, applied) => {
  for (const migration of migrations) {
    const row = applied.get(migration.name);
    if (row && row.checksum !== migration.checksum) {
      console.warn(`  ! ${migration.name} was edited after it was applied (checksum differs). Create a new migration instead.`);
    }
  }
};

const up = async (client) => {
  await ensureMigrationsTable(client);
  const migrations = loadMigrations();
  const applied = await appliedMigrations(client);
  warnChanged(migrations, applied);
  const pending = migrations.filter((migration) => !applied.has(migration.name));
  if (pending.length === 0) {
    console.log("Database is up to date — no pending migrations.");
    return;
  }
  for (const migration of pending) {
    await client.query("BEGIN");
    try {
      await client.query(migration.up);
      await client.query(`INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)`, [migration.name, migration.checksum]);
      await client.query("COMMIT");
      console.log(`  ✓ applied ${migration.name}`);
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw new Error(`Migration ${migration.name} failed and was rolled back: ${error.message}`);
    }
  }
  console.log(`Applied ${pending.length} migration(s).`);
};

const down = async (client) => {
  await ensureMigrationsTable(client);
  const applied = await appliedMigrations(client);
  const last = [...applied.keys()].sort().pop();
  if (!last) {
    console.log("Nothing to roll back.");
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
    console.log(`  ✓ rolled back ${last}`);
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw new Error(`Rolling back ${last} failed and was undone: ${error.message}`);
  }
};

const status = async (client) => {
  const migrations = loadMigrations();
  const applied = await appliedMigrations(client);
  warnChanged(migrations, applied);
  for (const migration of migrations) {
    const row = applied.get(migration.name);
    console.log(`  ${row ? "✓ applied " : "· pending "} ${migration.name}${row ? `  (${new Date(row.applied_at).toISOString()})` : ""}`);
  }
  const pending = migrations.filter((migration) => !applied.has(migration.name)).length;
  console.log(pending === 0 ? "Database is up to date." : `${pending} pending migration(s). Run: npm run migrate`);
};

const COMMANDS = { up, down, status };

const main = async () => {
  const run = COMMANDS[command];
  if (!run) {
    console.error(`Unknown command "${command}". Use: up | down | status`);
    process.exit(1);
  }
  console.log(`Database "${config.database.database}" on ${config.database.host}:${config.database.port}`);
  if (command === "up" && (await createDatabaseIfMissing())) {
    console.log(`  ✓ created database "${config.database.database}"`);
  }
  await withClient(run);
};

main().catch((error) => {
  console.error(`Migration error: ${error.message}`);
  process.exit(1);
});
