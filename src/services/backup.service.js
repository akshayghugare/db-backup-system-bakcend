"use strict";

const config = require("../config");
const { AppError } = require("../errors");
const { assertConnectedToLocalServer, assertRestoreTargetAllowed } = require("../local-guard");
const {
  assertSupportedVersion,
  close,
  connect,
  fingerprint,
  prepareSession,
  redact,
  secretsOf,
} = require("./connection.service");
const {
  CopyStepError,
  PostgresCopier,
  destinationContents,
  listSourceTables,
  missingDestinationExtensions,
  sourceExtensions,
  tableKey,
  unreadableSourceObjects,
  unsupportedSourceFeatures,
} = require("./postgres-copier");

const DESTINATION_LOCK_TIMEOUT = "60s";
const DESTINATION_MAINTENANCE_WORK_MEM = "256MB";
const ADVISORY_LOCK_KEY = "db_backup_local_restore";

const log = (message) => console.log(`[${new Date().toISOString()}] ${message}`);

const formatDuration = (ms) => {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
};

const sameTarget = (from, to) => {
  const local = new Set(["localhost", "127.0.0.1", "::1"]);
  const host = (value) => {
    const lower = value.trim().toLowerCase();
    return local.has(lower) ? "localhost" : lower;
  };
  return host(from.DB_HOST) === host(to.DB_HOST) && from.DB_PORT === to.DB_PORT && from.DB_NAME === to.DB_NAME;
};

const isUserDatabase = (credentials) =>
  credentials.DB_NAME === config.database.database && credentials.DB_PORT === config.database.port;

const assertNotUserDatabase = (credentials) => {
  if (isUserDatabase(credentials)) {
    throw new AppError(
      `Restore TO cannot be "${credentials.DB_NAME}" — that database holds this tool's user accounts. Choose another database.`,
      422
    );
  }
};

const preflightSource = async (source) => {
  const unsupported = await unsupportedSourceFeatures(source);
  if (unsupported.length > 0) {
    throw new AppError(`The Backup FROM database uses features this tool cannot copy: ${unsupported.join("; ")}.`, 422);
  }
  const unreadable = await unreadableSourceObjects(source);
  if (unreadable.length > 0) {
    throw new AppError(
      `The Backup FROM user cannot read: ${unreadable.join(", ")}. Use a user that can read every table and sequence.`,
      422
    );
  }
};

const preflightDestinationPrivileges = async (destination) => {
  const { rows } = await destination.query(`
    SELECT has_database_privilege(current_database(), 'CREATE') AS can_create_schema,
           CASE WHEN EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'public')
                THEN has_schema_privilege('public', 'CREATE') END AS can_use_public
  `);
  const privileges = rows[0];
  if (privileges?.can_use_public === false) {
    throw new AppError(
      'The Restore TO user cannot create tables in the "public" schema. Use the database owner or a user with CREATE on public.',
      422
    );
  }
  if (privileges?.can_use_public === null && !privileges.can_create_schema) {
    throw new AppError("The Restore TO user cannot create schemas in this database. Use the database owner.", 422);
  }
};

const toAppError = (error, secrets, destinationTouched) => {
  if (error instanceof AppError) {
    error.message = redact(error.message, secrets);
    return error;
  }
  const unchanged = destinationTouched
    ? " Every change was rolled back — the Restore TO database was left exactly as it was."
    : " Nothing was changed in the Restore TO database.";

  if (error instanceof CopyStepError) {
    const code = error.cause?.code;
    const where = error.object ? `${error.step} (${error.object})` : error.step;
    const hint =
      code === "55P03"
        ? " Another connection is holding a lock on the destination — stop apps using it and try again."
        : code === "42501"
          ? " The Restore TO user lacks a privilege it needs — use the database owner."
          : /terminated|ECONNRESET|ETIMEDOUT|EPIPE|Connection/i.test(error.message)
            ? " The network connection to a database dropped — check your connection (and VPN) and run it again."
            : "";
    return new AppError(
      `Backup & restore failed while ${where.charAt(0).toLowerCase()}${where.slice(1)}: ${redact(error.message, secrets)}.${hint}${unchanged}`,
      500
    );
  }
  const raw = error instanceof Error ? error.message : String(error);
  return new AppError(`Backup & restore failed: ${redact(raw, secrets)}.${unchanged}`, 500);
};

const testConnection = async ({ side, credentials, target = "local" }) => {
  if (side === "to") {
    await assertRestoreTargetAllowed(credentials.DB_HOST, target);
    assertNotUserDatabase(credentials);
  }
  const secrets = secretsOf(credentials);
  const client = await connect(credentials, side, secrets, log);
  try {
    if (side === "to" && target === "local") await assertConnectedToLocalServer(client, config);
    const info = await fingerprint(client);
    assertSupportedVersion(info, side);
    const contents = await destinationContents(client);
    return {
      side,
      database: info.database,
      server_version: info.version,
      tables: contents.tables,
      objects: contents.objects,
      empty: contents.objects === 0,
    };
  } catch (error) {
    throw toAppError(error, secrets, false);
  } finally {
    await close(client);
  }
};

const listTables = async (credentials) => {
  const secrets = secretsOf(credentials);
  const client = await connect(credentials, "from", secrets, log);
  try {
    const info = await fingerprint(client);
    assertSupportedVersion(info, "from");
    const tables = await listSourceTables(client);
    return {
      database: info.database,
      server_version: info.version,
      tables,
      total_tables: tables.length,
      total_bytes: tables.reduce((sum, table) => sum + table.total_bytes, 0),
      estimated_rows: tables.reduce((sum, table) => sum + table.estimated_rows, 0),
    };
  } catch (error) {
    throw toAppError(error, secrets, false);
  } finally {
    await close(client);
  }
};

const assertRunnable = async (body) => {
  const { from, to } = body;
  const target = body.restore_target || "local";
  await assertRestoreTargetAllowed(to.DB_HOST, target);
  if (target === "remote" && body.confirm_remote_restore !== true) {
    throw new AppError("Restoring into a deployed database replaces its data — confirm it to continue.", 422);
  }
  assertNotUserDatabase(to);
  if (body.confirm_destination_name !== to.DB_NAME) {
    throw new AppError(
      `Confirmation does not match. Type the Restore TO database name exactly ("${to.DB_NAME}") to confirm.`,
      422
    );
  }
  if (sameTarget(from, to)) {
    throw new AppError("Backup FROM and Restore TO point to the same database. Choose a different destination.", 422);
  }
};

const resolveDataTables = (plan, selected) => {
  const available = new Set(plan.tables.map((table) => tableKey(table.schema, table.name)));
  const wanted = selected.map((table) => tableKey(table.schema, table.name));
  const missing = selected.filter((_table, index) => !available.has(wanted[index]));
  if (missing.length > 0) {
    throw new AppError(
      `These selected tables do not exist in Backup FROM: ${missing
        .slice(0, 10)
        .map((table) => `${table.schema}.${table.name}`)
        .join(", ")}. Reload the table list and select again.`,
      422
    );
  }
  const parents = new Map();
  for (const edge of plan.foreignKeyEdges) {
    if (!parents.has(edge.from)) parents.set(edge.from, []);
    parents.get(edge.from).push(edge.to);
  }
  const result = new Set(wanted);
  const queue = [...wanted];
  while (queue.length > 0) {
    const key = queue.pop();
    for (const parent of parents.get(key) || []) {
      if (!result.has(parent) && available.has(parent)) {
        result.add(parent);
        queue.push(parent);
      }
    }
  }
  const wantedSet = new Set(wanted);
  const autoIncluded = [...result].filter((key) => !wantedSet.has(key)).map((key) => JSON.parse(key).join("."));
  return { tables: result, autoIncluded, total: available.size };
};

let running = false;

const isRunning = () => running;

const backupAndRestore = async (
  body,
  { actor = "unknown", onStep = () => {}, onProgress = () => {}, onTable = () => {}, onBytes = () => {}, onSelection = () => {} } = {}
) => {
  const { from, to } = body;
  await assertRunnable(body);
  if (running) throw new AppError("A backup & restore is already running. Wait for it to finish.", 409);

  running = true;
  const secrets = secretsOf(from, to);
  const startedAt = new Date();
  let source = null;
  let destination = null;
  let destinationInTransaction = false;
  let selection = null;
  const report = (message) => {
    log(`[${from.DB_NAME} → ${to.DB_NAME}] ${message}`);
    try {
      onProgress(message);
    } catch {
      return;
    }
  };
  const releaseSource = async () => {
    const client = source;
    source = null;
    if (!client) return;
    await client.query("COMMIT").catch(() => undefined);
    await close(client);
  };

  try {
    log(
      `Backup & restore started by ${actor}: "${from.DB_NAME}" → "${to.DB_NAME}" (${body.restore_target === "remote" ? `DEPLOYED database on ${to.DB_HOST}` : "local database"}) ` +
        `(${body.mode === "SELECTED" ? `${body.selected_tables.length} selected tables` : "all tables"}, overwrite allowed: ${body.overwrite_destination})`
    );

    onStep("Connecting and checking both databases");
    report("Connecting to Backup FROM");
    source = await connect(from, "from", secrets, log, report);
    report("Connecting to Restore TO");
    destination = await connect(to, "to", secrets, log, report);
    if ((body.restore_target || "local") === "local") await assertConnectedToLocalServer(destination, config);
    report("Checking both databases");

    const sourceInfo = await fingerprint(source);
    const destinationInfo = await fingerprint(destination);
    assertSupportedVersion(sourceInfo, "from");
    assertSupportedVersion(destinationInfo, "to");
    if (
      sourceInfo.database === destinationInfo.database &&
      sourceInfo.database_oid === destinationInfo.database_oid &&
      sourceInfo.started_at === destinationInfo.started_at
    ) {
      throw new AppError(
        "Backup FROM and Restore TO are the same database on the same server (different host names point to it). Choose a different destination.",
        422
      );
    }

    await prepareSession(source);
    await source.query("BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY");
    await preflightSource(source);

    await prepareSession(destination);
    await destination.query(`SET check_function_bodies = false`);
    await destination.query(`SET lock_timeout = '${DESTINATION_LOCK_TIMEOUT}'`);
    await destination.query(`SET client_min_messages = warning`);
    await destination.query(`SET maintenance_work_mem = '${DESTINATION_MAINTENANCE_WORK_MEM}'`).catch(() => undefined);

    const missingExtensions = await missingDestinationExtensions(destination, await sourceExtensions(source));
    if (missingExtensions.length > 0) {
      throw new AppError(
        `The Restore TO server cannot install these PostgreSQL extensions that the source uses: ${missingExtensions.join(", ")}. Install them on the Restore TO PostgreSQL server first.`,
        422
      );
    }
    await preflightDestinationPrivileges(destination);

    const existing = await destinationContents(destination);
    const wasEmpty = existing.objects === 0;
    if (!wasEmpty && !body.overwrite_destination) {
      throw new AppError(
        `The Restore TO database "${to.DB_NAME}" is not empty (${existing.tables} tables, ${existing.objects} objects). ` +
          'Everything in it would be replaced. To continue, tick "Overwrite the destination" and run again.',
        409
      );
    }

    await destination.query("BEGIN");
    destinationInTransaction = true;
    const lock = await destination.query(`SELECT pg_try_advisory_xact_lock(hashtext($1)) AS locked`, [ADVISORY_LOCK_KEY]);
    if (!lock.rows[0]?.locked) {
      throw new AppError(`Another backup & restore into "${to.DB_NAME}" is already running. Wait for it to finish.`, 409);
    }

    const copier = new PostgresCopier(source, destination, {
      onStep: (name) => {
        log(`[${from.DB_NAME} → ${to.DB_NAME}] ${name}`);
        onStep(name);
      },
      onProgress: report,
      onTable,
      onBytes,
      releaseSource,
    });
    const selectTables =
      body.mode === "SELECTED"
        ? (plan) => {
            selection = resolveDataTables(plan, body.selected_tables);
            onSelection({ data_tables: selection.tables.size, auto_included: selection.autoIncluded });
            if (selection.autoIncluded.length > 0) {
              report(`Also copying ${selection.autoIncluded.length} referenced tables so relationships stay valid`);
            }
            return selection.tables;
          }
        : null;
    const result = await copier.copy(wasEmpty ? [] : existing.dropStatements, { selectTables });

    onStep("Committing");
    await destination.query("COMMIT");
    destinationInTransaction = false;
    await releaseSource();

    const finishedAt = new Date();
    const durationMs = finishedAt.getTime() - startedAt.getTime();
    const dataTables = result.tables.filter((table) => !table.skipped).length;
    const message =
      body.mode === "SELECTED"
        ? `Copied "${from.DB_NAME}" into "${to.DB_NAME}": full structure (${result.summary.tables} tables), data for ${dataTables} tables, ` +
          `${result.summary.rows.toLocaleString("en-US")} rows in ${formatDuration(durationMs)}.`
        : `Copied "${from.DB_NAME}" into "${to.DB_NAME}": ${result.summary.tables} tables, ` +
          `${result.summary.rows.toLocaleString("en-US")} rows in ${formatDuration(durationMs)}.`;
    log(message);

    return {
      status: "COMPLETED",
      message,
      mode: body.mode,
      data_tables: dataTables,
      auto_included_tables: selection ? selection.autoIncluded : [],
      source: { database: sourceInfo.database, server_version: sourceInfo.version },
      destination: {
        database: destinationInfo.database,
        server_version: destinationInfo.version,
        was_empty: wasEmpty,
        replaced_tables: wasEmpty ? 0 : existing.tables,
      },
      copied: result.summary,
      tables: result.tables,
      steps: result.steps,
      started_at: startedAt.toISOString(),
      finished_at: finishedAt.toISOString(),
      duration_ms: durationMs,
    };
  } catch (error) {
    if (destination && destinationInTransaction) {
      await destination.query("ROLLBACK").catch(() => undefined);
    }
    const failure = toAppError(error, secrets, destinationInTransaction);
    log(`Backup & restore "${from.DB_NAME}" → "${to.DB_NAME}" failed: ${failure.message}`);
    throw failure;
  } finally {
    await close(source);
    await close(destination);
    running = false;
  }
};

module.exports = { assertRunnable, backupAndRestore, isRunning, listTables, testConnection };
