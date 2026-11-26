"use strict";

const { Client, Pool } = require("pg");

const config = require("./config");
const { pendingMigrations } = require("./migrations");

const connectionOptions = (database) => ({
  host: config.database.host,
  port: config.database.port,
  user: config.database.user,
  password: config.database.password,
  database,
  ssl: config.database.ssl ? { rejectUnauthorized: false } : false,
  connectionTimeoutMillis: 10_000,
  application_name: "db-backup-local-app",
});

const pool = new Pool({ ...connectionOptions(config.database.database), max: 5, idleTimeoutMillis: 30_000 });
pool.on("error", (error) => console.error(`[${new Date().toISOString()}] App database connection error: ${error.message}`));

const quoteIdent = (name) => `"${String(name).replace(/"/g, '""')}"`;

const createDatabaseIfMissing = async () => {
  const probe = new Client(connectionOptions(config.database.database));
  try {
    await probe.connect();
    return false;
  } catch (error) {
    if (error.code !== "3D000") throw error;
  } finally {
    await probe.end().catch(() => undefined);
  }

  // Connect to a database that always exists to run CREATE DATABASE. Managed providers differ:
  // plain PostgreSQL has "postgres", Aiven has "defaultdb", and "template1" exists everywhere.
  const candidates = ["postgres", "defaultdb", "template1"];
  let lastError = null;
  for (const name of candidates) {
    const maintenance = new Client(connectionOptions(name));
    try {
      await maintenance.connect();
    } catch (error) {
      lastError = error;
      await maintenance.end().catch(() => undefined);
      if (error.code === "3D000") continue; // that maintenance database does not exist here — try the next one
      throw error;
    }
    try {
      await maintenance.query(`CREATE DATABASE ${quoteIdent(config.database.database)}`);
      return true;
    } catch (error) {
      if (error.code === "42P04") return false; // created by someone else in the meantime
      if (error.code === "42501") {
        throw new Error(
          `The user "${config.database.user}" is not allowed to create the database "${config.database.database}". ` +
            "Create it in your PostgreSQL provider's console, or set DB_NAME to an existing database (for example defaultdb on Aiven)."
        );
      }
      throw error;
    } finally {
      await maintenance.end().catch(() => undefined);
    }
  }
  throw new Error(
    `Could not connect to any maintenance database (${candidates.join(", ")}) to create "${config.database.database}": ${lastError?.message}. ` +
      "Create the database in your PostgreSQL provider's console, or set DB_NAME to an existing database."
  );
};

const assertMigrated = async () => {
  const client = await pool.connect().catch((error) => {
    if (error.code === "3D000") {
      throw new Error(`The database "${config.database.database}" does not exist yet. Run: npm run migrate`);
    }
    throw error;
  });
  try {
    const pending = await pendingMigrations(client);
    if (pending.length > 0) {
      throw new Error(
        `The database has ${pending.length} pending migration(s): ${pending.map((item) => item.name).join(", ")}. Run: npm run migrate`
      );
    }
  } finally {
    client.release();
  }
};

module.exports = { assertMigrated, connectionOptions, createDatabaseIfMissing, pool };
