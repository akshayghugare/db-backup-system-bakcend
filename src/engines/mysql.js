"use strict";

/**
 * MySQL → MySQL and MariaDB → MariaDB (mysql2 driver, pure JavaScript — nothing to install).
 *
 * MySQL cannot roll back schema changes, so the copy is STAGED: every table is created and filled under a temporary
 * name inside Restore TO first (`_dbbr_<run>_<n>`). Only when all data is in does the short "swap" replace the old
 * contents: drop them, rename the temporary tables to their real names in ONE atomic RENAME TABLE, then add the
 * foreign keys, routines, views, triggers and events. A failure (or Cancel) before the swap just drops the temporary
 * tables — Restore TO is left exactly as it was.
 *
 * Copied: tables (columns, defaults, AUTO_INCREMENT counters, indexes, CHECK constraints, partitions), all rows
 * (streamed from a consistent snapshot, in batches), foreign keys, views, stored procedures and functions, triggers,
 * events and (MariaDB) sequences. DEFINER clauses are dropped, so the objects belong to the Restore TO user.
 * Not copied: users and grants (they belong to the server, not the database).
 */

const crypto = require("node:crypto");

const mysql = require("mysql2/promise");

const { AppError } = require("../errors");
const {
  CLEARING_STEP,
  CONNECTING_STEP,
  assertTargetNotOlder,
  buildResult,
  connectionError,
  createTracker,
  failureMessage,
  log,
  resolveSelection,
  rowBytes,
  secretsOf,
  tableKey,
} = require("./common");
const { ENGINE_SPECS } = require("./specs");

const STEPS = [
  CONNECTING_STEP,
  "Reading the source structure",
  "Creating tables (temporary names)",
  "Copying table data",
  CLEARING_STEP,
  "Swapping the new tables in",
  "Adding foreign keys (relationships)",
  "Creating routines (procedures and functions)",
  "Creating views",
  "Creating triggers and events",
];
const DATA_STEP = "Copying table data";
const SYSTEM_DATABASES = new Set(["information_schema", "mysql", "performance_schema", "sys"]);
const MAX_BATCH_ROWS = 2_000;
const MAX_BATCH_BYTES = 8 * 1024 * 1024;

const q = (name) => `\`${String(name).replace(/`/g, "``")}\``;

const describe = (error) => {
  switch (error?.code) {
    case "ER_ACCESS_DENIED_ERROR":
      return "the user name or password is wrong. Check DB_USER and DB_PASSWORD.";
    case "ER_BAD_DB_ERROR":
      return "that database does not exist on the server. Check DB_NAME — create the empty database first.";
    case "ER_DBACCESS_DENIED_ERROR":
      return "this user may not use that database. Check DB_USER and DB_NAME.";
    case "ER_HOST_NOT_PRIVILEGED":
    case "ER_HOST_IS_BLOCKED":
      return "the server does not allow connections from your IP address for this user.";
    case "ER_SECURE_TRANSPORT_REQUIRED":
      return "the server requires SSL. Turn on Use SSL.";
    case "HANDSHAKE_NO_SSL_SUPPORT":
      return "the server does not support SSL. Turn off Use SSL.";
    case "ER_CON_COUNT_ERROR":
      return "the server has too many connections open. Try again shortly.";
    default:
      return /does not support secure connection/i.test(error?.message || "") ? "the server does not support SSL. Turn off Use SSL." : null;
  }
};

const typeCast = (field, next) => {
  // JSON as its exact text (not parsed), geometry as its raw internal bytes — both inserted back unchanged.
  if (field.type === "JSON") return field.string("utf8");
  if (field.type === "GEOMETRY") return field.buffer();
  return next();
};

const connect = async (credentials, side, { database = credentials.DB_NAME } = {}) => {
  const secrets = secretsOf(credentials);
  try {
    const connection = await mysql.createConnection({
      host: credentials.DB_HOST,
      port: credentials.DB_PORT,
      user: credentials.DB_USER,
      password: credentials.DB_PASSWORD,
      database: database || undefined,
      ssl: credentials.DB_SSL ? { rejectUnauthorized: false } : undefined,
      // MySQL 8's default login (caching_sha2_password) needs the server's RSA key on a connection without TLS — the
      // same as `mysql --get-server-public-key`. Without TLS the whole session is unencrypted anyway; with TLS it is unused.
      allowPublicKeyRetrieval: !credentials.DB_SSL,
      connectTimeout: 30_000,
      charset: "UTF8MB4_GENERAL_CI",
      // Exact values: dates as text (no time-zone shifts), big integers and decimals as text.
      dateStrings: true,
      supportBigNumbers: true,
      bigNumberStrings: true,
      decimalNumbers: false,
      // JSON stays its exact text — also MariaDB's JSON (a LONGTEXT the driver would otherwise parse into an object).
      jsonStrings: true,
      timezone: "Z",
      multipleStatements: false,
      typeCast,
      // Never let a server read local files (LOAD DATA LOCAL).
      flags: ["-LOCAL_FILES"],
    });
    connection.on("error", () => undefined);
    await connection.query("SET SESSION time_zone = '+00:00'");
    return connection;
  } catch (error) {
    throw connectionError(error, { side, credentials, engine: credentials.DB_ENGINE, secrets, describe });
  }
};

const close = async (connection) => {
  if (!connection) return;
  await connection.end().catch(() => connection.destroy());
};

const serverInfo = async (connection) => {
  const [rows] = await connection.query("SELECT VERSION() AS version, @@hostname AS hostname, @@port AS port, @@max_allowed_packet AS packet");
  const version = String(rows[0].version);
  return {
    version,
    flavor: /mariadb/i.test(version) ? "mariadb" : "mysql",
    identity: `${rows[0].hostname}:${rows[0].port}`,
    maxPacket: Number(rows[0].packet) || 16 * 1024 * 1024,
  };
};

const flavorNote = (engine, flavor) =>
  engine !== flavor ? `This server is ${ENGINE_SPECS[flavor].label}, not ${ENGINE_SPECS[engine].label}. Choose ${ENGINE_SPECS[flavor].label} as the database type.` : null;

const contents = async (connection, database) => {
  const [[counts]] = await connection.query(
    `SELECT (SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_TYPE <> 'VIEW') AS tables,
            (SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = 'VIEW') AS views,
            (SELECT COUNT(*) FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ?) AS routines,
            (SELECT COUNT(*) FROM information_schema.EVENTS WHERE EVENT_SCHEMA = ?) AS events`,
    [database, database, database, database]
  );
  const tables = Number(counts.tables);
  return { tables, objects: tables + Number(counts.views) + Number(counts.routines) + Number(counts.events) };
};

const test = async ({ side, credentials }) => {
  const connection = await connect(credentials, side);
  try {
    const info = await serverInfo(connection);
    const found = await contents(connection, credentials.DB_NAME);
    return {
      side,
      database: credentials.DB_NAME,
      server_version: info.version,
      tables: found.tables,
      objects: found.objects,
      empty: found.objects === 0,
      note: flavorNote(credentials.DB_ENGINE, info.flavor),
    };
  } catch (error) {
    throw failureMessage(error, { secrets: secretsOf(credentials), engine: credentials.DB_ENGINE, touched: false });
  } finally {
    await close(connection);
  }
};

const listDatabases = async ({ side, credentials }) => {
  const connection = await connect(credentials, side, { database: null });
  try {
    const info = await serverInfo(connection);
    const [rows] = await connection.query(
      `SELECT s.SCHEMA_NAME AS name,
              (SELECT SUM(t.DATA_LENGTH + t.INDEX_LENGTH) FROM information_schema.TABLES t WHERE t.TABLE_SCHEMA = s.SCHEMA_NAME) AS size_bytes,
              (SELECT COUNT(*) FROM information_schema.TABLES t WHERE t.TABLE_SCHEMA = s.SCHEMA_NAME) AS objects
         FROM information_schema.SCHEMATA s ORDER BY s.SCHEMA_NAME`
    );
    return {
      server_version: info.version,
      note: flavorNote(credentials.DB_ENGINE, info.flavor),
      databases: rows
        .filter((row) => !SYSTEM_DATABASES.has(String(row.name).toLowerCase()))
        .map((row) => ({ name: row.name, size_bytes: row.size_bytes === null ? null : Number(row.size_bytes), objects: Number(row.objects) })),
    };
  } catch (error) {
    throw failureMessage(error, { secrets: secretsOf(credentials), engine: credentials.DB_ENGINE, touched: false });
  } finally {
    await close(connection);
  }
};

const readTables = async (connection, database) => {
  const [rows] = await connection.query(
    `SELECT TABLE_NAME AS name, TABLE_TYPE AS type, COALESCE(TABLE_ROWS, 0) AS rows_estimate,
            COALESCE(DATA_LENGTH, 0) + COALESCE(INDEX_LENGTH, 0) AS bytes
       FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME`,
    [database]
  );
  const [refs] = await connection.query(
    `SELECT DISTINCT TABLE_NAME AS child, REFERENCED_TABLE_NAME AS parent
       FROM information_schema.KEY_COLUMN_USAGE
      WHERE TABLE_SCHEMA = ? AND REFERENCED_TABLE_SCHEMA = ? AND REFERENCED_TABLE_NAME IS NOT NULL AND REFERENCED_TABLE_NAME <> TABLE_NAME`,
    [database, database]
  );
  const references = new Map();
  for (const ref of refs) {
    if (!references.has(ref.child)) references.set(ref.child, []);
    references.get(ref.child).push({ schema: database, name: ref.parent });
  }
  return rows.map((row) => ({
    schema: database,
    name: row.name,
    type: row.type,
    estimated_rows: Number(row.rows_estimate),
    total_bytes: Number(row.bytes),
    references: references.get(row.name) || [],
  }));
};

const isDataTable = (table) => table.type === "BASE TABLE" || table.type === "SYSTEM VERSIONED";

const listTables = async (credentials) => {
  const connection = await connect(credentials, "from");
  try {
    const info = await serverInfo(connection);
    const tables = (await readTables(connection, credentials.DB_NAME)).filter(isDataTable).map(({ type, ...table }) => table);
    return {
      database: credentials.DB_NAME,
      server_version: info.version,
      tables,
      total_tables: tables.length,
      total_bytes: tables.reduce((sum, table) => sum + table.total_bytes, 0),
      estimated_rows: tables.reduce((sum, table) => sum + table.estimated_rows, 0),
    };
  } catch (error) {
    throw failureMessage(error, { secrets: secretsOf(credentials), engine: credentials.DB_ENGINE, touched: false });
  } finally {
    await close(connection);
  }
};

const DEFINER = /\sDEFINER\s*=\s*(?:`(?:[^`]|``)*`|'(?:[^']|'')*'|[^\s@]+)\s*@\s*(?:`(?:[^`]|``)*`|'(?:[^']|'')*'|[^\s(]+)/i;
const withoutDefiner = (sql) => sql.replace(DEFINER, "");

/** Views and routines name the source database explicitly (`src`.`table`); point them at Restore TO instead. */
const retarget = (sql, sourceDb, targetDb) => (sourceDb === targetDb ? sql : sql.split(`${q(sourceDb)}.`).join(`${q(targetDb)}.`));

const readPlan = async (source, database, flavor, tracker) => {
  const all = await readTables(source, database);
  const tables = [];
  for (const table of all.filter(isDataTable)) {
    tracker.object = table.name;
    const [[created]] = await source.query(`SHOW CREATE TABLE ${q(database)}.${q(table.name)}`);
    const [columns] = await source.query(
      `SELECT COLUMN_NAME AS name, EXTRA AS extra, COALESCE(GENERATION_EXPRESSION, '') AS generation
         FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`,
      [database, table.name]
    );
    tables.push({
      ...table,
      ddl: created["Create Table"],
      // Generated and system-versioning columns are computed by the server; everything else is copied (invisible ones too).
      // MySQL 8 marks columns with an expression DEFAULT as "DEFAULT_GENERATED" (and puts that expression in
      // GENERATION_EXPRESSION) — those hold real data and must be copied.
      columns: columns
        .filter((column) => {
          const extra = String(column.extra || "").replace(/DEFAULT_GENERATED/gi, "");
          return !/GENERATED|VIRTUAL|STORED|PERSISTENT|ROW START|ROW END/i.test(extra);
        })
        .map((column) => column.name),
    });
  }

  const views = [];
  for (const view of all.filter((item) => item.type === "VIEW")) {
    tracker.object = view.name;
    const [[created]] = await source.query(`SHOW CREATE VIEW ${q(database)}.${q(view.name)}`);
    views.push({ name: view.name, sql: withoutDefiner(created["Create View"]) });
  }

  const sequences = [];
  for (const sequence of all.filter((item) => item.type === "SEQUENCE")) {
    tracker.object = sequence.name;
    const [[created]] = await source.query(`SHOW CREATE SEQUENCE ${q(database)}.${q(sequence.name)}`);
    const [[state]] = await source.query(`SELECT next_not_cached_value AS next FROM ${q(database)}.${q(sequence.name)}`);
    sequences.push({ name: sequence.name, sql: created["Create Table"], next: String(state.next) });
  }

  const routines = [];
  const [routineRows] = await source.query(
    `SELECT ROUTINE_NAME AS name, ROUTINE_TYPE AS type FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ? ORDER BY ROUTINE_TYPE, ROUTINE_NAME`,
    [database]
  );
  for (const routine of routineRows) {
    tracker.object = routine.name;
    const kind = routine.type === "FUNCTION" ? "FUNCTION" : routine.type === "PACKAGE" || routine.type === "PACKAGE BODY" ? null : "PROCEDURE";
    if (!kind) continue;
    const [[created]] = await source.query(`SHOW CREATE ${kind} ${q(database)}.${q(routine.name)}`);
    const sql = created[kind === "FUNCTION" ? "Create Function" : "Create Procedure"];
    if (!sql) {
      throw new AppError(
        `The Backup FROM user cannot read the definition of ${kind.toLowerCase()} "${routine.name}". ` +
          "Use the database owner (or grant SHOW_ROUTINE / SELECT on mysql.proc).",
        422
      );
    }
    routines.push({ name: routine.name, kind, sql: withoutDefiner(sql), sqlMode: created.sql_mode });
  }

  const triggers = [];
  const [triggerRows] = await source.query(
    `SELECT TRIGGER_NAME AS name FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ? ORDER BY EVENT_OBJECT_TABLE, ACTION_ORDER`,
    [database]
  );
  for (const trigger of triggerRows) {
    tracker.object = trigger.name;
    const [[created]] = await source.query(`SHOW CREATE TRIGGER ${q(database)}.${q(trigger.name)}`);
    triggers.push({ name: trigger.name, sql: withoutDefiner(created["SQL Original Statement"]), sqlMode: created.sql_mode });
  }

  const events = [];
  const [eventRows] = await source.query(`SELECT EVENT_NAME AS name FROM information_schema.EVENTS WHERE EVENT_SCHEMA = ?`, [database]);
  for (const event of eventRows) {
    tracker.object = event.name;
    const [[created]] = await source.query(`SHOW CREATE EVENT ${q(database)}.${q(event.name)}`);
    events.push({ name: event.name, sql: withoutDefiner(created["Create Event"]), sqlMode: created.sql_mode });
  }

  const [[indexCount]] = await source.query(
    `SELECT COUNT(DISTINCT TABLE_NAME, INDEX_NAME) AS count FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ?`,
    [database]
  );
  return { tables, views, sequences, routines, triggers, events, indexes: Number(indexCount.count) };
};

/**
 * The CREATE TABLE of a temporary copy: same definition under the temporary name, without foreign keys (added after
 * the swap, when the tables have their real names). Custom-named CHECK constraints that already exist in Restore TO
 * (MySQL names them per database) are added after the swap too.
 */
const stagingDdl = (table, stageName, takenCheckNames) => {
  const foreignKeys = [];
  const deferredChecks = [];
  const lines = table.ddl.split("\n");
  const head = lines[0].replace(/^CREATE TABLE `(?:[^`]|``)*`/, `CREATE TABLE ${q(stageName)}`);
  const body = [];
  for (const line of lines.slice(1)) {
    const trimmed = line.trim().replace(/,$/, "");
    if (/^CONSTRAINT `(?:[^`]|``)*` FOREIGN KEY /i.test(trimmed)) {
      foreignKeys.push(trimmed);
      continue;
    }
    const check = /^CONSTRAINT `((?:[^`]|``)*)` CHECK /i.exec(trimmed);
    if (check) {
      const name = check[1].replace(/``/g, "`");
      if (new RegExp(`^${table.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}_chk_\\d+$`).test(name)) {
        // Generated name: let the server generate it again (it follows the table on rename).
        body.push(line.replace(/CONSTRAINT `(?:[^`]|``)*` /, ""));
        continue;
      }
      if (takenCheckNames.has(name)) {
        deferredChecks.push(trimmed);
        continue;
      }
    }
    body.push(line);
  }
  // Fix the comma before the closing ") ENGINE=…" after removing lines.
  const closing = body.findIndex((line) => /^\)/.test(line));
  if (closing > 0) body[closing - 1] = body[closing - 1].replace(/,\s*$/, "");
  return { sql: [head, ...body].join("\n"), foreignKeys, deferredChecks };
};

/** Streams one table into its temporary copy in batches. Returns the number of rows. */
const copyTable = async ({ source, destination, sourceDb, table, stageName, maxBatchBytes, onBytes, tracker }) => {
  if (table.columns.length === 0) return 0;
  const columnList = table.columns.map(q).join(", ");
  const insertHead = `INSERT INTO ${q(stageName)} (${columnList}) VALUES `;
  const stream = source.connection.query({ sql: `SELECT ${columnList} FROM ${q(sourceDb)}.${q(table.name)}`, rowsAsArray: true }).stream({ highWaterMark: 500 });
  let batch = [];
  let batchBytes = 0;
  let rows = 0;
  const flush = async () => {
    if (batch.length === 0) return;
    tracker.check();
    await destination.query(insertHead + batch.join(","));
    rows += batch.length;
    onBytes(batchBytes);
    batch = [];
    batchBytes = 0;
  };
  try {
    for await (const row of stream) {
      const values = `(${row.map((value) => destination.escape(value)).join(",")})`;
      batch.push(values);
      batchBytes += rowBytes(row);
      if (batch.length >= MAX_BATCH_ROWS || batchBytes >= maxBatchBytes) await flush();
    }
    await flush();
  } finally {
    stream.destroy();
  }
  return rows;
};

/** Creates objects whose order is unknown (views on views): retries the failures while each round makes progress. */
const createWithRetries = async (destination, items, tracker) => {
  let pending = items;
  while (pending.length > 0) {
    const failed = [];
    for (const item of pending) {
      tracker.object = item.name;
      try {
        await destination.query(item.sql);
      } catch (error) {
        failed.push({ item, error });
      }
    }
    if (failed.length === pending.length) {
      tracker.object = failed[0].item.name;
      throw failed[0].error;
    }
    pending = failed.map((failure) => failure.item);
  }
};

const run = async (body, { signal = null, onStep = () => {}, onProgress = () => {}, onTable = () => {}, onBytes = () => {}, onSelection = () => {} } = {}) => {
  const { from, to } = body;
  const engine = from.DB_ENGINE;
  const secrets = secretsOf(from, to);
  const tracker = createTracker({ onStep, signal });
  const startedAt = new Date();
  const runId = crypto.randomBytes(3).toString("hex");
  const report = (message) => {
    log(`[${from.DB_NAME} → ${to.DB_NAME}] ${message}`);
    onProgress(message);
  };
  let source = null;
  let destination = null;
  let staged = []; // temporary tables created in Restore TO (dropped on failure)
  let phase = "none"; // none → staging → swap → done
  let selection = null;

  try {
    await tracker.step(CONNECTING_STEP, async () => {
      report("Connecting to Backup FROM");
      source = await connect(from, "from");
      report("Connecting to Restore TO");
      destination = await connect(to, "to");
    });
    const sourceInfo = await serverInfo(source);
    const destinationInfo = await serverInfo(destination);
    if (sourceInfo.flavor !== destinationInfo.flavor) {
      throw new AppError(
        `Backup FROM is ${ENGINE_SPECS[sourceInfo.flavor].label} but Restore TO is ${ENGINE_SPECS[destinationInfo.flavor].label}. Both must be the same database type.`,
        422
      );
    }
    assertTargetNotOlder(engine, sourceInfo.version, destinationInfo.version);
    if (sourceInfo.identity === destinationInfo.identity && from.DB_NAME === to.DB_NAME) {
      throw new AppError("Backup FROM and Restore TO are the same database on the same server. Choose a different destination.", 422);
    }

    // A consistent snapshot of every table; long pauses while Restore TO writes must not time the stream out.
    await source.query("SET SESSION net_write_timeout = 3600, net_read_timeout = 3600");
    await source.query("SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    await source.query("START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY");
    await destination.query("SET SESSION sql_mode = 'NO_AUTO_VALUE_ON_ZERO', foreign_key_checks = 0, unique_checks = 0");
    await destination.query("SET SESSION net_read_timeout = 3600, net_write_timeout = 3600, wait_timeout = 28800");

    const existing = await contents(destination, to.DB_NAME);
    if (existing.objects > 0 && !body.overwrite_destination) {
      throw new AppError(
        `The Restore TO database "${to.DB_NAME}" is not empty (${existing.tables} tables, ${existing.objects} objects). ` +
          'Everything in it would be replaced. To continue, tick "Overwrite the destination" and run again.',
        409
      );
    }

    const plan = await tracker.step("Reading the source structure", () => readPlan(source, from.DB_NAME, sourceInfo.flavor, tracker));
    if (body.mode === "SELECTED") {
      selection = resolveSelection(plan.tables, body.selected_tables);
      onSelection({ data_tables: selection.keys.size, auto_included: selection.autoIncluded });
      if (selection.autoIncluded.length > 0) report(`Also copying ${selection.autoIncluded.length} referenced tables so relationships stay valid`);
    }

    // CHECK constraint names already used in Restore TO (MySQL: unique per database).
    const takenChecks = new Set();
    if (sourceInfo.flavor === "mysql") {
      const [rows] = await destination
        .query(`SELECT CONSTRAINT_NAME AS name FROM information_schema.CHECK_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = ?`, [to.DB_NAME])
        .catch(() => [[]]);
      for (const row of rows) takenChecks.add(row.name);
    }

    phase = "staging";
    const prepared = [];
    await tracker.step("Creating tables (temporary names)", async () => {
      for (const [index, table] of plan.tables.entries()) {
        tracker.check();
        tracker.object = table.name;
        const stageName = `_dbbr_${runId}_${index}`;
        const ddl = stagingDdl(table, stageName, takenChecks);
        await destination.query(ddl.sql);
        staged.push(stageName);
        prepared.push({ table, stageName, ...ddl });
      }
    });

    const copiedTables = [];
    let totalRows = 0;
    const maxBatchBytes = Math.max(256 * 1024, Math.min(MAX_BATCH_BYTES, Math.floor(destinationInfo.maxPacket / 2)));
    await tracker.step(DATA_STEP, async () => {
      const toCopy = prepared.filter((item) => !selection || selection.keys.has(tableKey(item.table.schema, item.table.name)));
      let done = 0;
      for (const item of prepared) {
        if (selection && !selection.keys.has(tableKey(item.table.schema, item.table.name))) {
          copiedTables.push({ table: item.table.name, rows: 0, skipped: true });
          continue;
        }
        tracker.object = item.table.name;
        onTable({ table: item.table.name, index: done, total: toCopy.length, estimated_rows: item.table.estimated_rows });
        const rows = await copyTable({ source, destination, sourceDb: from.DB_NAME, table: item.table, stageName: item.stageName, maxBatchBytes, onBytes, tracker });
        done += 1;
        totalRows += rows;
        copiedTables.push({ table: item.table.name, rows, skipped: false });
        report(`Copied ${item.table.name} (${rows.toLocaleString("en-US")} rows) — ${done}/${toCopy.length}`);
      }
      onTable({ table: null, index: done, total: toCopy.length, estimated_rows: 0 });
    });
    await source.query("COMMIT").catch(() => undefined);
    tracker.check(); // last moment a Cancel leaves Restore TO untouched

    phase = "swap";
    if (existing.objects > 0) {
      await tracker.step(CLEARING_STEP, async () => {
        const current = await readTables(destination, to.DB_NAME);
        for (const view of current.filter((item) => item.type === "VIEW")) {
          tracker.object = view.name;
          await destination.query(`DROP VIEW IF EXISTS ${q(view.name)}`);
        }
        const [routineRows] = await destination.query(
          `SELECT ROUTINE_NAME AS name, ROUTINE_TYPE AS type FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ? AND ROUTINE_TYPE IN ('PROCEDURE', 'FUNCTION')`,
          [to.DB_NAME]
        );
        for (const routine of routineRows) {
          tracker.object = routine.name;
          await destination.query(`DROP ${routine.type} IF EXISTS ${q(routine.name)}`);
        }
        const [eventRows] = await destination.query(`SELECT EVENT_NAME AS name FROM information_schema.EVENTS WHERE EVENT_SCHEMA = ?`, [to.DB_NAME]);
        for (const event of eventRows) {
          tracker.object = event.name;
          await destination.query(`DROP EVENT IF EXISTS ${q(event.name)}`);
        }
        const stagedSet = new Set(staged);
        for (const table of current.filter((item) => item.type !== "VIEW" && !stagedSet.has(item.name))) {
          tracker.object = table.name;
          await destination.query(`DROP ${table.type === "SEQUENCE" ? "SEQUENCE" : "TABLE"} IF EXISTS ${q(table.name)}`);
        }
      });
    }

    await tracker.step("Swapping the new tables in", async () => {
      if (prepared.length > 0) {
        // One statement: every table gets its real name at the same moment.
        await destination.query(`RENAME TABLE ${prepared.map((item) => `${q(item.stageName)} TO ${q(item.table.name)}`).join(", ")}`);
      }
      staged = [];
      for (const sequence of plan.sequences) {
        tracker.object = sequence.name;
        await destination.query(retarget(sequence.sql, from.DB_NAME, to.DB_NAME));
        await destination.query(`SELECT SETVAL(${q(sequence.name)}, ?, 0)`, [sequence.next]);
      }
    });

    let foreignKeys = 0;
    await tracker.step("Adding foreign keys (relationships)", async () => {
      for (const item of prepared) {
        const additions = [...item.foreignKeys, ...item.deferredChecks];
        if (additions.length === 0) continue;
        tracker.object = item.table.name;
        await destination.query(`ALTER TABLE ${q(item.table.name)} ${additions.map((clause) => `ADD ${clause}`).join(", ")}`);
        foreignKeys += item.foreignKeys.length;
      }
    });

    const withSqlMode = async (item) => {
      tracker.object = item.name;
      await destination.query("SET SESSION sql_mode = ?", [item.sqlMode ?? ""]);
      await destination.query(retarget(item.sql, from.DB_NAME, to.DB_NAME));
    };
    await tracker.step("Creating routines (procedures and functions)", async () => {
      for (const routine of plan.routines) await withSqlMode(routine);
    });
    await destination.query("SET SESSION sql_mode = 'NO_AUTO_VALUE_ON_ZERO'");
    await tracker.step("Creating views", () =>
      createWithRetries(destination, plan.views.map((view) => ({ name: view.name, sql: retarget(view.sql, from.DB_NAME, to.DB_NAME) })), tracker)
    );
    await tracker.step("Creating triggers and events", async () => {
      for (const trigger of plan.triggers) await withSqlMode(trigger);
      for (const event of plan.events) await withSqlMode(event);
    });
    phase = "done";

    const routines = plan.routines.length;
    const copied = {
      tables: plan.tables.length,
      rows: totalRows,
      views: plan.views.length,
      routines,
      triggers: plan.triggers.length,
      events: plan.events.length,
      foreign_keys: foreignKeys,
      indexes: plan.indexes,
      sequences: plan.sequences.length,
    };
    return buildResult({
      engine,
      body,
      startedAt,
      source: { database: from.DB_NAME, server_version: sourceInfo.version },
      destination: { database: to.DB_NAME, server_version: destinationInfo.version, was_empty: existing.objects === 0, replaced_tables: existing.tables },
      copied,
      items: [
        { label: "Tables", value: copied.tables, primary: true },
        { label: "Rows", value: copied.rows, primary: true },
        { label: "Indexes", value: copied.indexes },
        { label: "Relationships", value: copied.foreign_keys },
        { label: "Views", value: copied.views },
        { label: "Procedures & functions", value: copied.routines },
        { label: "Triggers", value: copied.triggers },
        { label: "Events", value: copied.events },
        ...(copied.sequences ? [{ label: "Sequences", value: copied.sequences }] : []),
      ],
      tables: copiedTables,
      steps: tracker.steps,
      selection,
      notes: ["Users and privileges are not copied — they belong to the server, not the database."],
    });
  } catch (rawError) {
    const error = tracker.wrap(rawError);
    if (destination && staged.length > 0) {
      await destination.query("SET SESSION foreign_key_checks = 0").catch(() => undefined);
      await destination.query(`DROP TABLE IF EXISTS ${staged.map(q).join(", ")}`).catch(() => undefined);
    }
    const hint = /\b1419\b|log_bin_trust_function_creators/i.test(error.message)
      ? " The Restore TO server has binary logging on: use a user with SUPER (or SET_USER_ID), or set log_bin_trust_function_creators = 1."
      : /\b1142\b|\b1044\b|command denied/i.test(error.message)
        ? " The Restore TO user lacks a privilege it needs (CREATE, DROP, ALTER, INSERT, CREATE VIEW, CREATE ROUTINE, TRIGGER, EVENT)."
        : /max_allowed_packet|\b1153\b/i.test(error.message)
          ? " A row is larger than the server's max_allowed_packet — raise it on the Restore TO server."
          : "";
    throw failureMessage(error, { secrets, engine, touched: phase === "swap" ? "swap" : phase === "staging" ? true : false, signal, hint });
  } finally {
    await close(source);
    await close(destination);
  }
};

const forEngine = (id) => ({ STEPS, dataStep: DATA_STEP, test, listDatabases, listTables, run, id });

module.exports = { forEngine };
