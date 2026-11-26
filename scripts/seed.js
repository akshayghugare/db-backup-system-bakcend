"use strict";

const fs = require("node:fs");
const path = require("node:path");

const config = require("../src/config");
const { assertMigrated, pool } = require("../src/db");

const SEEDS_DIR = path.resolve(__dirname, "..", "seeds");

const main = async () => {
  console.log(`Seeding database "${config.database.database}" on ${config.database.host}:${config.database.port}`);
  await assertMigrated();

  const files = fs
    .readdirSync(SEEDS_DIR)
    .filter((file) => /^\d{3,}_[a-z0-9_]+\.js$/.test(file))
    .sort();
  if (files.length === 0) {
    console.log("No seed files found.");
    return;
  }

  for (const file of files) {
    const seed = require(path.join(SEEDS_DIR, file));
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await seed.run(client, (message) => console.log(`  ${seed.name || file}: ${message}`));
      await client.query("COMMIT");
      console.log(`  ✓ ${file}`);
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw new Error(`Seed ${file} failed and was rolled back: ${error.message}`);
    } finally {
      client.release();
    }
  }
  console.log("Seeding finished.");
};

main()
  .catch((error) => {
    console.error(`Seed error: ${error.message}`);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
