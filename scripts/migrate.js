"use strict";

const config = require("../src/config");
const { migrateDown, migrateUp, migrationStatus } = require("../src/migrator");

const command = (process.argv[2] || "up").toLowerCase();
const COMMANDS = { up: migrateUp, down: migrateDown, status: migrationStatus };

const main = async () => {
  const run = COMMANDS[command];
  if (!run) {
    console.error(`Unknown command "${command}". Use: up | down | status`);
    process.exit(1);
  }
  console.log(`Database "${config.database.database}" on ${config.database.host}:${config.database.port}`);
  await run(console.log);
};

main().catch((error) => {
  console.error(`Migration error: ${error.message}`);
  process.exit(1);
});
