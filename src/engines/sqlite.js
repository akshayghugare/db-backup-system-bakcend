"use strict";

/**
 * SQLite file → SQLite file (Node.js built-in node:sqlite — nothing to install). Desktop app only: the files are on
 * the user's computer (see engines/index.js availability).
 *
 * Uses SQLite's own ONLINE BACKUP API, which copies the database page by page from a consistent snapshot — an exact
 * copy of everything: tables, rows, indexes, views, triggers, AUTOINCREMENT counters, settings. The copy is written to
 * a temporary file next to Restore TO, checked (PRAGMA quick_check), and only then renamed over Restore TO in one step.
 * A failure or Cancel deletes the temporary file: Restore TO is left exactly as it was.
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const { AppError } = require("../errors");
const { CONNECTING_STEP, buildResult, createTracker, failureMessage, log, resolveSelection, secretsOf, tableKey } = require("./common");

const STEPS = [CONNECTING_STEP, "Copying the database (online backup)", "Preparing the copy", "Checking the copy", "Replacing the Restore TO file"];
const DATA_STEP = "Copying the database (online backup)";
const HEADER = Buffer.from("SQLite format 3\0", "latin1");
const APP_DIR = path.resolve(__dirname, "..", "..");

const sqlite = () => require("node:sqlite");
const q = (name) => `"${String(name).replace(/"/g, '""')}"`;

const sideLabel = (side) => (side === "from" ? "Backup FROM" : "Restore TO");

const isSqliteFile = (file) => {
  const handle = fs.openSync(file, "r");
  try {
    const head = Buffer.alloc(16);
    const read = fs.readSync(handle, head, 0, 16, 0);
    return read === 16 && head.equals(HEADER);
  } finally {
    fs.closeSync(handle);
  }
};

/** Checks the file before it is opened; returns { exists, empty } for Restore TO. */
const inspect = (credentials, side) => {
  const file = path.resolve(credentials.DB_FILE);
  const label = sideLabel(side);
  if (file.toLowerCase().startsWith(`${APP_DIR.toLowerCase()}${path.sep}`)) {
    throw new AppError(`${label}: choose a file outside the app's own folder.`, 422);
  }
  let stat = null;
  try {
    stat = fs.statSync(file);
  } catch (error) {
    if (error.code !== "ENOENT") throw new AppError(`${label}: the file cannot be read (${error.code}).`, 400);
  }
  if (side === "from") {
    if (!stat) throw new AppError(`${label}: the file ${path.basename(file)} does not exist. Check DB_FILE.`, 400);
    if (!stat.isFile()) throw new AppError(`${label}: ${path.basename(file)} is not a file.`, 400);
    if (!isSqliteFile(file)) throw new AppError(`${label}: ${path.basename(file)} is not a SQLite database file.`, 422);
    return { file, exists: true, size: stat.size };
  }
  if (!stat) {
    const dir = path.dirname(file);
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new AppError(`${label}: the folder ${dir} does not exist.`, 400);
    return { file, exists: false, size: 0 };
  }
  if (!stat.isFile()) throw new AppError(`${label}: ${path.basename(file)} is not a file.`, 400);
  if (stat.size > 0 && !isSqliteFile(file)) {
    throw new AppError(`${label}: ${path.basename(file)} exists but is not a SQLite database — it will not be replaced. Choose another file.`, 422);
  }
  return { file, exists: true, size: stat.size };
};

const open = (file, { readOnly = false } = {}) => {
  try {
    const db = new (sqlite().DatabaseSync)(file, { readOnly, timeout: 10_000 });
    db.exec("PRAGMA query_only = " + (readOnly ? "1" : "0"));
    return db;
  } catch (error) {
    throw new AppError(`Could not open ${path.basename(file)}: ${error.message}`, 400);
  }
};

const closeDb = (db) => {
  try {
    db?.close();
  } catch {
    /* already closed */
  }
};

const objectsOf = (db) => {
  const rows = db.prepare(`SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite\\_%' ESCAPE '\\'`).all();
  return { tables: rows.filter((row) => row.type === "table").length, objects: rows.length, rows };
};

const version = (db) => db.prepare("SELECT sqlite_version() AS v").get().v;

const test = async ({ side, credentials }) => {
  const found = inspect(credentials, side);
  if (!found.exists || found.size === 0) {
    return { side, database: path.basename(found.file), server_version: process.versions.sqlite || "", tables: 0, objects: 0, empty: true, note: "The file does not exist yet — it will be created." };
  }
  const db = open(found.file, { readOnly: true });
  try {
    const counts = objectsOf(db);
    return { side, database: path.basename(found.file), server_version: version(db), tables: counts.tables, objects: counts.objects, empty: counts.objects === 0 };
  } finally {
    closeDb(db);
  }
};

const listDatabases = async ({ credentials }) => ({
  server_version: process.versions.sqlite || null,
  databases: [{ name: path.basename(credentials.DB_FILE), size_bytes: null }],
  note: "A SQLite file holds one database — choose the file itself.",
});

const readTables = (db) => {
  const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name`).all();
  let sizes = new Map();
  try {
    sizes = new Map(db.prepare("SELECT name, SUM(pgsize) AS bytes FROM dbstat GROUP BY name").all().map((row) => [row.name, Number(row.bytes)]));
  } catch {
    /* dbstat not compiled in */
  }
  return tables.map(({ name }) => {
    const references = db
      .prepare(`SELECT DISTINCT "table" AS parent FROM pragma_foreign_key_list(?)`)
      .all(name)
      .filter((row) => row.parent !== name)
      .map((row) => ({ schema: "main", name: row.parent }));
    let rows = 0;
    try {
      rows = Number(db.prepare(`SELECT count(*) AS c FROM ${q(name)}`).get().c);
    } catch {
      /* virtual table without a module */
    }
    return { schema: "main", name, estimated_rows: rows, total_bytes: sizes.get(name) ?? 0, references };
  });
};

const listTables = async (credentials) => {
  const found = inspect(credentials, "from");
  const db = open(found.file, { readOnly: true });
  try {
    const tables = readTables(db);
    return {
      database: path.basename(found.file),
      server_version: version(db),
      tables,
      total_tables: tables.length,
      total_bytes: found.size,
      estimated_rows: tables.reduce((sum, table) => sum + table.estimated_rows, 0),
    };
  } finally {
    closeDb(db);
  }
};

const LOCKED = new Set(["EBUSY", "EPERM", "EACCES"]);
/** Windows: antivirus / search indexing may hold a just-written file for a moment — retry briefly before giving up. */
const withLockRetry = async (work) => {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return work();
    } catch (error) {
      if (!LOCKED.has(error.code) || attempt >= 10) throw error;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
};

const removeIfExists = async (file) => {
  try {
    await withLockRetry(() => fs.rmSync(file, { force: true }));
  } catch (error) {
    if (error.code === "EBUSY" || error.code === "EPERM") {
      throw new AppError(`${path.basename(file)} is in use by another program. Close every program using the Restore TO file and run again.`, 409);
    }
    throw error;
  }
};

const run = async (body, { signal = null, onStep = () => {}, onProgress = () => {}, onTable = () => {}, onBytes = () => {}, onSelection = () => {} } = {}) => {
  const { from, to } = body;
  const secrets = secretsOf(from, to);
  const tracker = createTracker({ onStep, signal });
  const startedAt = new Date();
  const report = (message) => {
    log(`[sqlite ${from.DB_NAME} → ${to.DB_NAME}] ${message}`);
    onProgress(message);
  };
  let source = null;
  let copy = null;
  let temp = null;
  let selection = null;

  try {
    let src;
    let dst;
    let existing = { tables: 0, objects: 0 };
    let sourceTables = [];
    await tracker.step(CONNECTING_STEP, async () => {
      src = inspect(from, "from");
      dst = inspect(to, "to");
      if (fs.realpathSync(src.file).toLowerCase() === (dst.exists ? fs.realpathSync(dst.file) : dst.file).toLowerCase()) {
        throw new AppError("Backup FROM and Restore TO are the same file. Choose a different destination.", 422);
      }
      source = open(src.file, { readOnly: true });
      if (dst.exists && dst.size > 0) {
        const target = open(dst.file, { readOnly: true });
        try {
          existing = objectsOf(target);
        } finally {
          closeDb(target);
        }
      }
      sourceTables = readTables(source);
    });
    if (existing.objects > 0 && !body.overwrite_destination) {
      throw new AppError(
        `The Restore TO file "${to.DB_NAME}" is not empty (${existing.tables} tables, ${existing.objects} objects). ` +
          'Everything in it would be replaced. To continue, tick "Overwrite the destination" and run again.',
        409
      );
    }
    if (body.mode === "SELECTED") {
      selection = resolveSelection(sourceTables, body.selected_tables);
      onSelection({ data_tables: selection.keys.size, auto_included: selection.autoIncluded });
    }

    temp = path.join(path.dirname(dst.file), `.${path.basename(dst.file)}.dbbr-${crypto.randomBytes(3).toString("hex")}.tmp`);
    const sourceVersion = version(source);
    await tracker.step(DATA_STEP, async () => {
      const pageSize = Number(source.prepare("PRAGMA page_size").get().page_size) || 4096;
      let copiedPages = 0;
      onTable({ table: "pages", index: 0, total: 1, estimated_rows: 0 });
      await sqlite().backup(source, temp, {
        rate: 256,
        progress: ({ totalPages, remainingPages }) => {
          tracker.check(); // throwing here stops the backup
          const done = totalPages - remainingPages;
          onBytes((done - copiedPages) * pageSize);
          copiedPages = done;
          onTable({ table: `pages ${done.toLocaleString("en-US")} / ${totalPages.toLocaleString("en-US")}`, index: done, total: totalPages, estimated_rows: 0 });
        },
      });
      report("Online backup finished");
    });
    closeDb(source);
    source = null;

    copy = open(temp);
    const copiedTables = [];
    let rows = 0;
    await tracker.step("Preparing the copy", async () => {
      copy.exec("PRAGMA foreign_keys = OFF");
      for (const table of sourceTables) {
        const keep = !selection || selection.keys.has(tableKey(table.schema, table.name));
        if (!keep) {
          tracker.object = table.name;
          copy.exec(`DELETE FROM ${q(table.name)}`);
          copiedTables.push({ table: table.name, rows: 0, skipped: true });
          continue;
        }
        copiedTables.push({ table: table.name, rows: table.estimated_rows, skipped: false });
        rows += table.estimated_rows;
      }
      if (selection) copy.exec("VACUUM");
    });
    const counts = objectsOf(copy);
    await tracker.step("Checking the copy", async () => {
      const result = copy.prepare("PRAGMA quick_check").all().map((row) => Object.values(row)[0]);
      if (result.length !== 1 || result[0] !== "ok") throw new AppError(`The copy did not pass SQLite's integrity check: ${result.slice(0, 3).join("; ")}`, 500);
    });
    closeDb(copy);
    copy = null;
    tracker.check(); // last moment a Cancel leaves Restore TO untouched

    await tracker.step("Replacing the Restore TO file", async () => {
      if (dst.exists && dst.size > 0) {
        // Fold any write-ahead log into the old file, then make sure no stale -wal/-shm can be applied to the new one.
        const old = open(dst.file);
        try {
          old.exec("PRAGMA wal_checkpoint(TRUNCATE)");
        } catch {
          /* not in WAL mode */
        } finally {
          closeDb(old);
        }
      }
      await removeIfExists(`${dst.file}-wal`);
      await removeIfExists(`${dst.file}-shm`);
      await removeIfExists(`${dst.file}-journal`);
      try {
        await withLockRetry(() => fs.renameSync(temp, dst.file));
      } catch (error) {
        if (error.code === "EBUSY" || error.code === "EPERM" || error.code === "EACCES") {
          throw new AppError(`${path.basename(dst.file)} is in use by another program (or not writable). Close every program using it and run again.`, 409);
        }
        throw error;
      }
      temp = null;
    });

    const byType = (type) => counts.rows.filter((row) => row.type === type).length;
    const copied = { tables: counts.tables, rows, indexes: byType("index"), views: byType("view"), triggers: byType("trigger") };
    return buildResult({
      engine: "sqlite",
      body,
      startedAt,
      source: { database: from.DB_NAME, server_version: sourceVersion },
      destination: { database: to.DB_NAME, server_version: sourceVersion, was_empty: existing.objects === 0, replaced_tables: existing.tables },
      copied,
      items: [
        { label: "Tables", value: copied.tables, primary: true },
        { label: "Rows", value: copied.rows, primary: true },
        { label: "Indexes", value: copied.indexes },
        { label: "Views", value: copied.views },
        { label: "Triggers", value: copied.triggers },
      ],
      tables: copiedTables,
      steps: tracker.steps,
      selection,
    });
  } catch (rawError) {
    closeDb(source);
    closeDb(copy);
    if (temp) fs.rmSync(temp, { force: true });
    throw failureMessage(tracker.wrap(rawError), { secrets, engine: "sqlite", touched: false, signal });
  } finally {
    closeDb(source);
    closeDb(copy);
  }
};

module.exports = { STEPS, dataStep: DATA_STEP, listDatabases, listTables, run, test };
