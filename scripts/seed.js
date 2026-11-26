"use strict";

const config = require("../src/config");
const { assertMigrated, pool } = require("../src/db");
const { runSeeds } = require("../src/seeder");

const main = async () => {
  console.log(`Seeding database "${config.database.database}" on ${config.database.host}:${config.database.port}`);
  await assertMigrated();
  await runSeeds(console.log);
  console.log("Seeding finished.");
};

main()
  .catch((error) => {
    console.error(`Seed error: ${error.message}`);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
