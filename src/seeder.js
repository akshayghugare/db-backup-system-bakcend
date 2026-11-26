"use strict";

const fs = require("node:fs");
const path = require("node:path");

const { pool } = require("./db");

const SEEDS_DIR = path.resolve(__dirname, "..", "seeds");

/** Runs every seed file in its own transaction. Seeds are written to be safe to run repeatedly. */
const runSeeds = async (log = console.log) => {
  const files = fs
    .readdirSync(SEEDS_DIR)
    .filter((file) => /^\d{3,}_[a-z0-9_]+\.js$/.test(file))
    .sort();
  if (files.length === 0) {
    log("No seed files found.");
    return;
  }
  for (const file of files) {
    const seed = require(path.join(SEEDS_DIR, file));
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await seed.run(client, (message) => log(`  ${seed.name || file}: ${message}`));
      await client.query("COMMIT");
      log(`  ✓ ${file}`);
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw new Error(`Seed ${file} failed and was rolled back: ${error.message}`);
    } finally {
      client.release();
    }
  }
};

module.exports = { runSeeds };
