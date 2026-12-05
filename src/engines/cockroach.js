"use strict";

/**
 * CockroachDB → CockroachDB (pg driver over CockroachDB's PostgreSQL wire protocol — nothing to install).
 *
 * Structure comes from CockroachDB itself (SHOW CREATE ALL SCHEMAS / TYPES / TABLES and SHOW CREATE FUNCTION /
 * PROCEDURE), so everything CockroachDB can describe is recreated exactly: schemas, enums, sequences, tables (columns,
 * defaults, computed columns, hidden rowid keys, indexes, constraints), functions, procedures, foreign keys, views and
 * materialized views. Rows are streamed with COPY. Sequence values are set at the end.
 *
 * CockroachDB does not support undoing schema changes reliably inside one transaction, so a run that fails half-way
 * can leave Restore TO partly restored (the run says so; run it again with Overwrite to finish).
 */

const { Transform } = require("node:stream");
const { pipeline } = require("node:stream/promises");

const { Client } = require("pg");
const { from: copyFrom, to: copyTo } = require("pg-copy-streams");

const { AppError } = require("../errors");
const {
  CLEARING_STEP,
  CONNECTING_STEP,
  CancelledError,
  assertTargetNotOlder,
  buildResult,
  connectionError,
  createTracker,
  failureMessage,
  log,
  resolveSelection,
  secretsOf,
  tableKey,
} = require("./common");

const STEPS = [
  CONNECTING_STEP,
  "Reading the source structure",
  CLEARING_STEP,
  "Creating schemas and types",
  "Creating tables and sequences",
  "Creating functions and procedures",
  "Copying table data",
  "Adding foreign keys (relationships)",
  "Creating views",
  "Setting sequence values",
];
const DATA_STEP = "Copying table data";
const SYSTEM_SCHEMAS = new Set(["pg_catalog", "information_schema", "crdb_internal", "pg_extension", "public"]);

const ident = (name) => (/^[a-z_][a-z0-9_]*$/.test(name) ? name : `"${String(name).replace(/"/g, '""')}"`);
const quote = (name) => `"${String(name).replace(/"/g, '""')}"`;
const qualified = (schema, name) => `${quote(schema)}.${quote(name)}`;

const describe = (error) => {
  switch (error?.code) {
    case "28P01":
      return "the user name or password is wrong. Check DB_USER and DB_PASSWORD.";
    case "3D000":
      return "that database does not exist on the cluster. Check DB_NAME — create the empty database first.";
    case "28000":
      return "the cluster refused this user or connection. Check DB_USER, Use SSL and the cluster's allowed IPs.";
    default:
      return /server does not support SSL/i.test(error?.message || "") ? "the server does not support SSL. Turn off Use SSL." : null;
  }
};

const connect = async (credentials, side, database = credentials.DB_NAME) => {
  const client = new Client({
    host: credentials.DB_HOST,
    port: credentials.DB_PORT,
    user: credentials.DB_USER,
    password: credentials.DB_PASSWORD || undefined,
    database: database || "defaultdb",
    ssl: credentials.DB_SSL ? { rejectUnauthorized: false } : false,
    connectionTimeoutMillis: 30_000,
    keepAlive: true,
    application_name: "db-backup-local",
  });
  client.on("error", () => undefined);
  try {
    await client.connect();
    return client;
  } catch (error) {
    await client.end().catch(() => undefined);
    throw connectionError(error, { side, credentials, engine: "cockroachdb", secrets: secretsOf(credentials), describe });
  }
};

const close = async (client) => {
  if (client) await client.end().catch(() => undefined);
};

const serverInfo = async (client) => {
  const { rows } = await client.query(`SELECT version() AS version, crdb_internal.cluster_id()::STRING AS cluster`);
  const full = String(rows[0].version);
  if (!/CockroachDB/i.test(full)) throw new AppError("This server is not CockroachDB. Choose PostgreSQL as the database type.", 422);
  return { version: /v(\d+\.\d+\.\d+)/.exec(full)?.[1] ?? full, cluster: rows[0].cluster };
};

const listObjects = async (client) => {
  const { rows } = await client.query(`SELECT schema_name, table_name, type, estimated_row_count FROM [SHOW TABLES]`);
  return rows.map((row) => ({ schema: row.schema_name, name: row.table_name, type: row.type, estimated_rows: Number(row.estimated_row_count || 0) }));
};

const contents = async (client) => {
  const objects = await listObjects(client);
  const functions = await client.query(`SELECT count(*)::INT AS count FROM [SHOW FUNCTIONS]`).catch(() => ({ rows: [{ count: 0 }] }));
  const tables = objects.filter((item) => item.type === "table").length;
  return { tables, objects: objects.length + Number(functions.rows[0].count) };
};

const errorFor = (error, credentials) => failureMessage(error, { secrets: secretsOf(credentials), engine: "cockroachdb", touched: false });

const test = async ({ side, credentials }) => {
  const client = await connect(credentials, side);
  try {
    const info = await serverInfo(client);
    const found = await contents(client);
    return { side, database: credentials.DB_NAME, server_version: info.version, tables: found.tables, objects: found.objects, empty: found.objects === 0 };
  } catch (error) {
    throw errorFor(error, credentials);
  } finally {
    await close(client);
  }
};

const listDatabases = async ({ side, credentials }) => {
  const client = await connect(credentials, side, credentials.DB_NAME || "defaultdb");
  try {
    const info = await serverInfo(client);
    const { rows } = await client.query(`SELECT database_name FROM [SHOW DATABASES] ORDER BY database_name`);
    return {
      server_version: info.version,
      databases: rows.filter((row) => row.database_name !== "system").map((row) => ({ name: row.database_name, size_bytes: null })),
    };
  } catch (error) {
    throw errorFor(error, credentials);
  } finally {
    await close(client);
  }
};

const foreignKeyEdges = async (client) => {
  const { rows } = await client.query(`
    SELECT cn.nspname AS schema, c.relname AS name, rn.nspname AS ref_schema, rc.relname AS ref_name
      FROM pg_catalog.pg_constraint con
      JOIN pg_catalog.pg_class c ON c.oid = con.conrelid JOIN pg_catalog.pg_namespace cn ON cn.oid = c.relnamespace
      JOIN pg_catalog.pg_class rc ON rc.oid = con.confrelid JOIN pg_catalog.pg_namespace rn ON rn.oid = rc.relnamespace
     WHERE con.contype = 'f'`);
  const references = new Map();
  for (const row of rows) {
    if (row.schema === row.ref_schema && row.name === row.ref_name) continue;
    const key = tableKey(row.schema, row.name);
    if (!references.has(key)) references.set(key, []);
    references.get(key).push({ schema: row.ref_schema, name: row.ref_name });
  }
  return references;
};

const readTables = async (client) => {
  const references = await foreignKeyEdges(client);
  return (await listObjects(client))
    .filter((item) => item.type === "table")
    .map((item) => ({ schema: item.schema, name: item.name, estimated_rows: item.estimated_rows, total_bytes: 0, references: references.get(tableKey(item.schema, item.name)) || [] }));
};

const listTables = async (credentials) => {
  const client = await connect(credentials, "from");
  try {
    const info = await serverInfo(client);
    const tables = await readTables(client);
    return {
      database: credentials.DB_NAME,
      server_version: info.version,
      tables,
      total_tables: tables.length,
      total_bytes: 0,
      estimated_rows: tables.reduce((sum, table) => sum + table.estimated_rows, 0),
    };
  } catch (error) {
    throw errorFor(error, credentials);
  } finally {
    await close(client);
  }
};

const statements = async (client, sql) => (await client.query(sql)).rows.map((row) => String(row.create_statement ?? Object.values(row)[0]));

/** Views name the source database (src.public.t); point them at Restore TO. */
const retarget = (sql, sourceDb, targetDb) => {
  if (sourceDb === targetDb) return sql;
  const escaped = ident(sourceDb).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return sql.replace(new RegExp(`(?<![\\w"])${escaped}\\.`, "g"), `${ident(targetDb)}.`);
};

const readPlan = async (source, database, tracker) => {
  tracker.object = "schemas";
  const schemas = (await statements(source, "SHOW CREATE ALL SCHEMAS"))
    .filter((sql) => !/^CREATE SCHEMA public;?$/i.test(sql.trim()))
    .map((sql) => sql.replace(/^CREATE SCHEMA /i, "CREATE SCHEMA IF NOT EXISTS "));
  tracker.object = "types";
  const types = await statements(source, "SHOW CREATE ALL TYPES");
  tracker.object = "tables";
  const all = await statements(source, "SHOW CREATE ALL TABLES");
  const creates = [];
  const views = [];
  const constraints = [];
  for (const sql of all) {
    const trimmed = sql.trim();
    if (/^CREATE (MATERIALIZED )?VIEW /i.test(trimmed)) views.push(retarget(trimmed, database, "\u0000TARGET\u0000"));
    else if (/^ALTER TABLE /i.test(trimmed)) constraints.push(trimmed);
    else if (/^--/.test(trimmed)) continue;
    else creates.push(trimmed);
  }

  const routines = [];
  for (const [list, kind] of [
    ["SHOW FUNCTIONS", "FUNCTION"],
    ["SHOW PROCEDURES", "PROCEDURE"],
  ]) {
    const rows = await source.query(list).then((result) => result.rows).catch(() => []);
    const seen = new Set();
    for (const row of rows) {
      const name = `${ident(row.schema_name)}.${ident(row.function_name ?? row.procedure_name)}`;
      if (seen.has(name)) continue;
      seen.add(name);
      tracker.object = name;
      for (const statement of await statements(source, `SHOW CREATE ${kind} ${name}`)) routines.push(statement);
    }
  }

  const objects = await listObjects(source);
  const sequences = objects.filter((item) => item.type === "sequence");
  for (const sequence of sequences) {
    tracker.object = `${sequence.schema}.${sequence.name}`;
    const { rows } = await source.query(`SELECT last_value::STRING AS last_value, is_called FROM ${qualified(sequence.schema, sequence.name)}`);
    sequence.last_value = rows[0].last_value;
    sequence.is_called = rows[0].is_called;
  }

  const tables = await readTables(source);
  const { rows: columns } = await source.query(`
    SELECT table_schema, table_name, column_name,
           (is_generated = 'ALWAYS' OR COALESCE(generation_expression, '') <> '') AS computed
      FROM information_schema.columns
     WHERE table_schema NOT IN ('pg_catalog', 'information_schema', 'crdb_internal', 'pg_extension')
     ORDER BY table_schema, table_name, ordinal_position`);
  const columnsOf = new Map();
  const computedIn = new Set();
  for (const column of columns) {
    const key = tableKey(column.table_schema, column.table_name);
    if (column.computed) {
      computedIn.add(key);
      continue;
    }
    if (!columnsOf.has(key)) columnsOf.set(key, []);
    columnsOf.get(key).push(column.column_name);
  }
  for (const table of tables) {
    const key = tableKey(table.schema, table.name);
    table.columns = columnsOf.get(key) || [];
    table.computed = computedIn.has(key);
  }
  return { schemas, types, creates, views, constraints, routines, sequences, tables };
};

const clearDestination = async (destination, tracker) => {
  const objects = await listObjects(destination);
  const order = ["materialized view", "view", "table", "sequence"];
  for (const type of order) {
    for (const item of objects.filter((object) => object.type === type)) {
      tracker.object = `${item.schema}.${item.name}`;
      const kind = type === "materialized view" ? "MATERIALIZED VIEW" : type.toUpperCase();
      await destination.query(`DROP ${kind} IF EXISTS ${qualified(item.schema, item.name)} CASCADE`);
    }
  }
  const functions = await destination.query(`SELECT schema_name, function_name, argument_data_types FROM [SHOW FUNCTIONS]`).then((r) => r.rows).catch(() => []);
  for (const fn of functions) {
    tracker.object = `${fn.schema_name}.${fn.function_name}`;
    await destination.query(`DROP FUNCTION IF EXISTS ${qualified(fn.schema_name, fn.function_name)}(${fn.argument_data_types || ""})`);
  }
  const procedures = await destination.query(`SELECT schema_name, procedure_name, argument_data_types FROM [SHOW PROCEDURES]`).then((r) => r.rows).catch(() => []);
  for (const proc of procedures) {
    tracker.object = `${proc.schema_name}.${proc.procedure_name}`;
    await destination.query(`DROP PROCEDURE IF EXISTS ${qualified(proc.schema_name, proc.procedure_name)}(${proc.argument_data_types || ""})`);
  }
  const types = await destination.query(`SELECT schema, name FROM [SHOW TYPES]`).then((r) => r.rows).catch(() => []);
  for (const type of types) {
    tracker.object = `${type.schema}.${type.name}`;
    await destination.query(`DROP TYPE IF EXISTS ${qualified(type.schema, type.name)}`);
  }
  const schemas = await destination.query(`SELECT schema_name FROM [SHOW SCHEMAS]`).then((r) => r.rows);
  for (const schema of schemas.filter((row) => !SYSTEM_SCHEMAS.has(row.schema_name))) {
    tracker.object = schema.schema_name;
    await destination.query(`DROP SCHEMA IF EXISTS ${quote(schema.schema_name)} CASCADE`);
  }
};

const copyTable = async (source, destination, table, onBytes, signal) => {
  if (table.columns.length === 0) return 0;
  const target = qualified(table.schema, table.name);
  const columns = table.columns.map(quote).join(", ");
  const reader = source.query(copyTo(`COPY ${target} (${columns}) TO STDOUT`));
  const writer = destination.query(copyFrom(`COPY ${target} (${columns}) FROM STDIN`));
  const counter = new Transform({
    transform(chunk, _encoding, callback) {
      onBytes(chunk.length);
      callback(null, chunk);
    },
  });
  await pipeline(reader, counter, writer, ...(signal ? [{ signal }] : []));
  return writer.rowCount;
};

// CockroachDB's COPY FROM cannot fill tables that have computed columns ("COPY didn't insert all buffered rows"),
// so those tables are copied with batched INSERTs instead. Values travel in their text form, exactly as the server
// prints them, and the destination parses them back using each column's own type.
const RAW_TEXT = { getTypeParser: () => (value) => value };
const MAX_PARAMS = 60000;
const MAX_BATCH_BYTES = 8 * 1024 * 1024;

const insertTable = async (source, destination, table, onBytes, signal) => {
  if (table.columns.length === 0) return 0;
  const target = qualified(table.schema, table.name);
  const columns = table.columns.map(quote).join(", ");
  const rowsPerBatch = Math.max(1, Math.min(1000, Math.floor(MAX_PARAMS / table.columns.length)));
  let total = 0;
  const flush = async (batch) => {
    if (batch.length === 0) return;
    const values = [];
    const tuples = batch.map((row) => `(${row.map((value) => {
      values.push(value);
      return "$" + values.length;
    }).join(", ")})`);
    await destination.query(`INSERT INTO ${target} (${columns}) VALUES ${tuples.join(", ")}`, values);
    total += batch.length;
  };
  await source.query("BEGIN AS OF SYSTEM TIME '-1us'").catch(() => source.query("BEGIN"));
  try {
    await source.query(`DECLARE dbbr_rows CURSOR FOR SELECT ${columns} FROM ${target}`);
    for (;;) {
      if (signal?.aborted) throw new CancelledError();
      const { rows } = await source.query({ text: `FETCH ${rowsPerBatch} FROM dbbr_rows`, rowMode: "array", types: RAW_TEXT });
      if (rows.length === 0) break;
      let batch = [];
      let bytes = 0;
      for (const row of rows) {
        const size = row.reduce((sum, value) => sum + (value === null ? 1 : Buffer.byteLength(value)), 0);
        if (batch.length > 0 && bytes + size > MAX_BATCH_BYTES) {
          await flush(batch);
          batch = [];
          bytes = 0;
        }
        batch.push(row);
        bytes += size;
        onBytes(size);
      }
      await flush(batch);
    }
  } finally {
    await source.query("CLOSE dbbr_rows").catch(() => undefined);
    await source.query("COMMIT").catch(() => undefined);
  }
  return total;
};

/** Runs statements whose order may depend on each other: retries failures while each round makes progress. */
const runWithRetries = async (destination, items, tracker, label) => {
  let pending = items;
  while (pending.length > 0) {
    const failed = [];
    for (const sql of pending) {
      tracker.object = label(sql);
      try {
        await destination.query(sql);
      } catch (error) {
        failed.push({ sql, error });
      }
    }
    if (failed.length === pending.length) {
      tracker.object = label(failed[0].sql);
      throw failed[0].error;
    }
    pending = failed.map((failure) => failure.sql);
  }
};

const nameOf = (sql) => /^(?:CREATE|ALTER)\s+(?:OR REPLACE\s+)?(?:MATERIALIZED\s+)?\w+\s+(?:IF NOT EXISTS\s+)?([^\s(]+)/i.exec(sql)?.[1] ?? null;

const run = async (body, { signal = null, onStep = () => {}, onProgress = () => {}, onTable = () => {}, onBytes = () => {}, onSelection = () => {} } = {}) => {
  const { from, to } = body;
  const secrets = secretsOf(from, to);
  const tracker = createTracker({ onStep, signal });
  const startedAt = new Date();
  const report = (message) => {
    log(`[${from.DB_NAME} → ${to.DB_NAME}] ${message}`);
    onProgress(message);
  };
  let source = null;
  let destination = null;
  let touched = false;
  let selection = null;

  try {
    let sourceInfo;
    let destinationInfo;
    await tracker.step(CONNECTING_STEP, async () => {
      report("Connecting to Backup FROM");
      source = await connect(from, "from");
      report("Connecting to Restore TO");
      destination = await connect(to, "to");
      sourceInfo = await serverInfo(source);
      destinationInfo = await serverInfo(destination);
    });
    assertTargetNotOlder("cockroachdb", sourceInfo.version, destinationInfo.version);
    if (sourceInfo.cluster === destinationInfo.cluster && from.DB_NAME === to.DB_NAME) {
      throw new AppError("Backup FROM and Restore TO are the same database on the same cluster. Choose a different destination.", 422);
    }
    await destination.query("SET sql_safe_updates = false");

    const existing = await contents(destination);
    if (existing.objects > 0 && !body.overwrite_destination) {
      throw new AppError(
        `The Restore TO database "${to.DB_NAME}" is not empty (${existing.tables} tables, ${existing.objects} objects). ` +
          'Everything in it would be replaced. To continue, tick "Overwrite the destination" and run again.',
        409
      );
    }

    // A consistent view of the source: everything is read AS OF the same moment.
    await source.query("BEGIN AS OF SYSTEM TIME '-1us'").catch(() => source.query("BEGIN"));
    const plan = await tracker.step("Reading the source structure", () => readPlan(source, from.DB_NAME, tracker));
    await source.query("COMMIT").catch(() => undefined);
    if (body.mode === "SELECTED") {
      selection = resolveSelection(plan.tables, body.selected_tables);
      onSelection({ data_tables: selection.keys.size, auto_included: selection.autoIncluded });
    }

    if (existing.objects > 0) {
      await tracker.step(CLEARING_STEP, async () => {
        touched = true;
        await clearDestination(destination, tracker);
      });
    }
    touched = true;
    await tracker.step("Creating schemas and types", async () => {
      for (const sql of [...plan.schemas, ...plan.types]) {
        tracker.object = nameOf(sql);
        await destination.query(sql);
      }
    });
    await tracker.step("Creating tables and sequences", () => runWithRetries(destination, plan.creates, tracker, nameOf));
    await tracker.step("Creating functions and procedures", () => runWithRetries(destination, plan.routines, tracker, nameOf));

    // A session that just dropped and recreated types keeps stale type information for INSERT placeholders
    // ("value type int doesn't match type <enum>"), so the data is written on a fresh connection.
    await close(destination);
    destination = null;
    destination = await connect(to, "to");
    await destination.query("SET sql_safe_updates = false");

    const copiedTables = [];
    let totalRows = 0;
    await tracker.step(DATA_STEP, async () => {
      const toCopy = plan.tables.filter((table) => !selection || selection.keys.has(tableKey(table.schema, table.name)));
      let done = 0;
      for (const table of plan.tables) {
        const label = `${table.schema}.${table.name}`;
        if (selection && !selection.keys.has(tableKey(table.schema, table.name))) {
          copiedTables.push({ table: label, rows: 0, skipped: true });
          continue;
        }
        tracker.check();
        tracker.object = label;
        onTable({ table: label, index: done, total: toCopy.length, estimated_rows: table.estimated_rows });
        const rows = await (table.computed ? insertTable : copyTable)(source, destination, table, onBytes, signal);
        done += 1;
        totalRows += rows;
        copiedTables.push({ table: label, rows, skipped: false });
        report(`Copied ${label} (${rows.toLocaleString("en-US")} rows) — ${done}/${toCopy.length}`);
      }
      onTable({ table: null, index: done, total: toCopy.length, estimated_rows: 0 });
    });

    await tracker.step("Adding foreign keys (relationships)", async () => {
      for (const sql of plan.constraints) {
        tracker.object = nameOf(sql);
        await destination.query(sql);
      }
    });
    await tracker.step("Creating views", () =>
      runWithRetries(destination, plan.views.map((sql) => sql.split("\u0000TARGET\u0000").join(ident(to.DB_NAME))), tracker, nameOf)
    );
    await tracker.step("Setting sequence values", async () => {
      for (const sequence of plan.sequences) {
        tracker.object = `${sequence.schema}.${sequence.name}`;
        await destination.query(`SELECT setval($1::REGCLASS, $2::INT8, $3::BOOL)`, [`${quote(sequence.schema)}.${quote(sequence.name)}`, sequence.last_value, sequence.is_called]);
      }
    });

    const foreignKeys = plan.constraints.filter((sql) => /FOREIGN KEY/i.test(sql)).length;
    const copied = {
      tables: plan.tables.length,
      rows: totalRows,
      schemas: plan.schemas.length,
      types: plan.types.length,
      sequences: plan.sequences.length,
      functions: plan.routines.length,
      foreign_keys: foreignKeys,
      views: plan.views.length,
    };
    return buildResult({
      engine: "cockroachdb",
      body,
      startedAt,
      source: { database: from.DB_NAME, server_version: sourceInfo.version },
      destination: { database: to.DB_NAME, server_version: destinationInfo.version, was_empty: existing.objects === 0, replaced_tables: existing.tables },
      copied,
      items: [
        { label: "Tables", value: copied.tables, primary: true },
        { label: "Rows", value: copied.rows, primary: true },
        { label: "Schemas", value: copied.schemas },
        { label: "Enums & types", value: copied.types },
        { label: "Sequences", value: copied.sequences },
        { label: "Relationships", value: copied.foreign_keys },
        { label: "Views", value: copied.views },
        { label: "Functions", value: copied.functions },
      ],
      tables: copiedTables,
      steps: tracker.steps,
      selection,
      notes: ["Users, roles and privileges are not copied — they belong to the cluster, not the database."],
    });
  } catch (rawError) {
    throw failureMessage(tracker.wrap(rawError), { secrets, engine: "cockroachdb", touched, signal });
  } finally {
    await close(source);
    await close(destination);
  }
};

module.exports = { STEPS, dataStep: DATA_STEP, listDatabases, listTables, run, test };
