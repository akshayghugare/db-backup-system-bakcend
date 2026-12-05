"use strict";

/**
 * MongoDB → MongoDB (official driver, pure JavaScript — no mongodump needed).
 *
 * STAGED: each collection is created and filled under a temporary name in Restore TO (`__dbbr_<run>_<n>`), its indexes
 * are built, and only then is it renamed onto the real name (renameCollection with dropTarget — atomic per collection).
 * A failure or Cancel before that just drops the temporary collections: Restore TO is left exactly as it was.
 * (Servers that do not allow renameCollection, e.g. some shared hosting tiers, are copied directly instead — the run
 * says so.)
 *
 * Copied exactly: every document with its exact BSON types (Int32 / Int64 / Double / Decimal128 / dates / binary…),
 * collection options (capped, validation rules, collation, clustered, time series), all indexes (unique, partial, TTL,
 * text, geo, wildcard, hidden…) and views. Not copied: users and roles (they belong to the server).
 */

const crypto = require("node:crypto");

const { BSON, MongoClient } = require("mongodb");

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
  secretsOf,
  tableKey,
} = require("./common");

const STEPS = [
  CONNECTING_STEP,
  "Reading the source structure",
  "Copying documents",
  "Building indexes",
  CLEARING_STEP,
  "Swapping the new collections in",
  "Creating views",
];
const DATA_STEP = "Copying documents";
const SYSTEM_DATABASES = new Set(["admin", "local", "config"]);
const MAX_BATCH_DOCS = 1_000;
const MAX_BATCH_BYTES = 8 * 1024 * 1024;
const STAGE_PREFIX = "__dbbr_";
// Exact types on the way through: no Int64 → number, Double → Int32 or regex conversions.
const RAW_TYPES = { promoteValues: false, promoteLongs: false, promoteBuffers: false, bsonRegExp: true };

const describe = (error) => {
  const message = String(error?.message || "");
  if (error?.code === 18 || /Authentication failed|auth.*fail/i.test(message)) {
    return "the user name or password is wrong (or DB_AUTH_SOURCE is not the database where the user is defined). Check DB_USER, DB_PASSWORD and DB_AUTH_SOURCE.";
  }
  if (/querySrv|ENOTFOUND|getaddrinfo/i.test(message)) return "the host name could not be found. Check DB_HOST (and DB_SRV for mongodb+srv:// addresses).";
  if (/ECONNREFUSED/i.test(message)) return "the connection was refused. Check DB_HOST and DB_PORT, and that MongoDB is running and reachable.";
  if (/Server selection timed out|timed out/i.test(message)) {
    return "no server answered in time. Check DB_HOST, DB_PORT, Use SSL, that your IP address is allowed (e.g. Atlas Network Access), and DB_REPLICA_SET.";
  }
  if (/tls|ssl|certificate/i.test(message)) return "the TLS connection failed. Check Use SSL.";
  return null;
};

const clientFor = (credentials) => {
  const auth = credentials.DB_USER ? `${encodeURIComponent(credentials.DB_USER)}:${encodeURIComponent(credentials.DB_PASSWORD)}@` : "";
  const host = credentials.DB_SRV
    ? credentials.DB_HOST
    : `${credentials.DB_HOST.includes(":") ? `[${credentials.DB_HOST}]` : credentials.DB_HOST}:${credentials.DB_PORT}`;
  // Only validated fields go into the address; options are passed separately (never user-supplied URI options).
  return new MongoClient(`${credentials.DB_SRV ? "mongodb+srv" : "mongodb"}://${auth}${host}/`, {
    authSource: credentials.DB_USER ? credentials.DB_AUTH_SOURCE || undefined : undefined,
    replicaSet: credentials.DB_REPLICA_SET || undefined,
    tls: credentials.DB_SSL || credentials.DB_SRV,
    directConnection: !credentials.DB_SRV && !credentials.DB_REPLICA_SET ? true : undefined,
    serverSelectionTimeoutMS: 20_000,
    connectTimeoutMS: 20_000,
    socketTimeoutMS: 0,
    maxPoolSize: 4,
    appName: "db-backup-local",
  });
};

const connect = async (credentials, side) => {
  const client = clientFor(credentials);
  try {
    await client.connect();
    await client.db("admin").command({ ping: 1 });
    return client;
  } catch (error) {
    await client.close().catch(() => undefined);
    throw connectionError(error, { side, credentials, engine: "mongodb", secrets: secretsOf(credentials), describe });
  }
};

const close = async (client) => {
  if (client) await client.close().catch(() => undefined);
};

const serverVersion = async (client) => String((await client.db("admin").command({ buildInfo: 1 })).version);

const userCollections = async (db) =>
  (await db.listCollections({}, { nameOnly: false, authorizedCollections: true }).toArray()).filter((item) => !item.name.startsWith("system."));

const contents = async (db) => {
  const items = await userCollections(db);
  const collections = items.filter((item) => item.type !== "view").length;
  return { tables: collections, objects: items.length };
};

const errorFor = (error, credentials) => failureMessage(error, { secrets: secretsOf(credentials), engine: "mongodb", touched: false });

const test = async ({ side, credentials }) => {
  const client = await connect(credentials, side);
  try {
    const version = await serverVersion(client);
    const found = await contents(client.db(credentials.DB_NAME));
    return { side, database: credentials.DB_NAME, server_version: version, tables: found.tables, objects: found.objects, empty: found.objects === 0 };
  } catch (error) {
    throw errorFor(error, credentials);
  } finally {
    await close(client);
  }
};

const listDatabases = async ({ side, credentials }) => {
  const client = await connect(credentials, side);
  try {
    const version = await serverVersion(client);
    try {
      const result = await client.db("admin").command({ listDatabases: 1, nameOnly: false, authorizedDatabases: true });
      return {
        server_version: version,
        databases: result.databases
          .filter((item) => !SYSTEM_DATABASES.has(item.name))
          .map((item) => ({ name: item.name, size_bytes: Number(item.sizeOnDisk ?? 0) || null }))
          .sort((a, b) => a.name.localeCompare(b.name)),
      };
    } catch (error) {
      if (error?.code !== 13) throw error;
      // Not allowed to list databases: offer the ones we know about.
      const known = [...new Set([credentials.DB_NAME, credentials.DB_AUTH_SOURCE].filter((name) => name && !SYSTEM_DATABASES.has(name)))];
      return {
        server_version: version,
        databases: known.map((name) => ({ name, size_bytes: null })),
        note: "This user may not list the databases on the server. Type the database name.",
      };
    }
  } catch (error) {
    throw errorFor(error, credentials);
  } finally {
    await close(client);
  }
};

const collectionStats = async (db, name) => {
  try {
    const [stats] = await db.collection(name).aggregate([{ $collStats: { storageStats: {} } }]).toArray();
    return Number(stats?.storageStats?.size ?? 0) + Number(stats?.storageStats?.totalIndexSize ?? 0);
  } catch {
    return 0;
  }
};

const readCollections = async (db, database) => {
  const items = await userCollections(db);
  const collections = [];
  for (const item of items.filter((entry) => entry.type !== "view")) {
    collections.push({
      schema: database,
      name: item.name,
      type: item.type,
      options: item.options || {},
      estimated_rows: await db.collection(item.name).estimatedDocumentCount().catch(() => 0),
      total_bytes: await collectionStats(db, item.name),
      references: [],
    });
  }
  return { collections, views: items.filter((entry) => entry.type === "view") };
};

const listTables = async (credentials) => {
  const client = await connect(credentials, "from");
  try {
    const version = await serverVersion(client);
    const { collections } = await readCollections(client.db(credentials.DB_NAME), credentials.DB_NAME);
    const tables = collections.map(({ type, options, ...table }) => table);
    return {
      database: credentials.DB_NAME,
      server_version: version,
      tables,
      total_tables: tables.length,
      total_bytes: tables.reduce((sum, table) => sum + table.total_bytes, 0),
      estimated_rows: tables.reduce((sum, table) => sum + table.estimated_rows, 0),
    };
  } catch (error) {
    throw errorFor(error, credentials);
  } finally {
    await close(client);
  }
};

/** Collection options as createCollection expects them (listCollections adds an internal "v" to clustered indexes). */
const creationOptions = (options) => {
  const result = { ...options };
  if (result.clusteredIndex) {
    const { v, ...clustered } = result.clusteredIndex;
    result.clusteredIndex = clustered;
  }
  return result;
};

/** Index definitions as createIndexes expects them (everything listIndexes returns except internal fields). */
const indexSpecs = (indexes) =>
  indexes
    .filter((index) => index.name !== "_id_")
    .map(({ v, ns, background, ...spec }) => spec);

/** Can this user rename collections in Restore TO? (needed for the staged copy) */
const canRename = async (db, runId) => {
  const probe = `${STAGE_PREFIX}${runId}_probe`;
  try {
    await db.createCollection(probe);
    await db.renameCollection(probe, `${probe}2`, { dropTarget: true });
    await db.collection(`${probe}2`).drop();
    return true;
  } catch (error) {
    await db.collection(probe).drop().catch(() => undefined);
    await db.collection(`${probe}2`).drop().catch(() => undefined);
    if ([13, 115, 8000, 59].includes(error?.code) || /not allowed|unauthorized|not supported/i.test(error?.message || "")) return false;
    throw error;
  }
};

/** Streams one collection into target in ordered batches with exact BSON types. Returns the number of documents. */
const copyDocuments = async ({ sourceDb, targetDb, name, targetName, onBytes, tracker }) => {
  const cursor = sourceDb.collection(name).find({}, { ...RAW_TYPES, batchSize: MAX_BATCH_DOCS });
  const target = targetDb.collection(targetName);
  let batch = [];
  let batchBytes = 0;
  let count = 0;
  const flush = async () => {
    if (batch.length === 0) return;
    tracker.check();
    await target.insertMany(batch, { ordered: true, bypassDocumentValidation: true, checkKeys: false });
    count += batch.length;
    onBytes(batchBytes);
    batch = [];
    batchBytes = 0;
  };
  try {
    for await (const doc of cursor) {
      const size = BSON.calculateObjectSize(doc);
      if (batchBytes + size > MAX_BATCH_BYTES) await flush();
      batch.push(doc);
      batchBytes += size;
      if (batch.length >= MAX_BATCH_DOCS) await flush();
    }
    await flush();
  } finally {
    await cursor.close().catch(() => undefined);
  }
  return count;
};

const run = async (body, { signal = null, onStep = () => {}, onProgress = () => {}, onTable = () => {}, onBytes = () => {}, onSelection = () => {} } = {}) => {
  const { from, to } = body;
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
  let targetDb = null;
  let staged = [];
  let touched = false;
  let selection = null;
  let direct = false;

  try {
    let sourceVersion;
    let destinationVersion;
    await tracker.step(CONNECTING_STEP, async () => {
      report("Connecting to Backup FROM");
      source = await connect(from, "from");
      report("Connecting to Restore TO");
      destination = await connect(to, "to");
      sourceVersion = await serverVersion(source);
      destinationVersion = await serverVersion(destination);
    });
    assertTargetNotOlder("mongodb", sourceVersion, destinationVersion);
    const sourceDb = source.db(from.DB_NAME);
    targetDb = destination.db(to.DB_NAME);

    const existing = await contents(targetDb);
    if (existing.objects > 0 && !body.overwrite_destination) {
      throw new AppError(
        `The Restore TO database "${to.DB_NAME}" is not empty (${existing.tables} collections, ${existing.objects} collections and views). ` +
          'Everything in it would be replaced. To continue, tick "Overwrite the destination" and run again.',
        409
      );
    }

    const plan = await tracker.step("Reading the source structure", async () => {
      const read = await readCollections(sourceDb, from.DB_NAME);
      for (const collection of read.collections) {
        tracker.object = collection.name;
        collection.indexes = indexSpecs(await sourceDb.collection(collection.name).listIndexes().toArray());
      }
      direct = !(await canRename(targetDb, runId));
      if (direct) report("This server does not allow renaming collections — copying directly into Restore TO");
      return read;
    });
    if (body.mode === "SELECTED") {
      selection = resolveSelection(plan.collections, body.selected_tables, "collections");
      onSelection({ data_tables: selection.keys.size, auto_included: selection.autoIncluded });
    }
    const wantsData = (collection) => !selection || selection.keys.has(tableKey(collection.schema, collection.name));
    // Time-series collections cannot be renamed: they are copied straight into place during the swap.
    const stageable = direct ? [] : plan.collections.filter((collection) => collection.type !== "timeseries");
    const placeLater = direct ? plan.collections : plan.collections.filter((collection) => collection.type === "timeseries");

    const copiedTables = [];
    let totalDocs = 0;
    let indexCount = 0;
    const dataTotal = plan.collections.filter(wantsData).length;
    let done = 0;
    const fill = async (collection, targetName) => {
      if (!wantsData(collection)) {
        copiedTables.push({ table: collection.name, rows: 0, skipped: true });
        return;
      }
      tracker.object = collection.name;
      onTable({ table: collection.name, index: done, total: dataTotal, estimated_rows: collection.estimated_rows });
      const count = await copyDocuments({ sourceDb, targetDb, name: collection.name, targetName, onBytes, tracker });
      done += 1;
      totalDocs += count;
      copiedTables.push({ table: collection.name, rows: count, skipped: false });
      report(`Copied ${collection.name} (${count.toLocaleString("en-US")} documents) — ${done}/${dataTotal}`);
    };
    const buildIndexes = async (collection, targetName) => {
      if (collection.indexes.length === 0) return;
      tracker.object = collection.name;
      await targetDb.command({ createIndexes: targetName, indexes: collection.indexes });
      indexCount += collection.indexes.length;
    };

    await tracker.step(DATA_STEP, async () => {
      for (const [index, collection] of stageable.entries()) {
        const stageName = `${STAGE_PREFIX}${runId}_${index}`;
        tracker.object = collection.name;
        touched = true;
        await targetDb.createCollection(stageName, creationOptions(collection.options));
        staged.push(stageName);
        collection.stageName = stageName;
        await fill(collection, stageName);
      }
    });
    await tracker.step("Building indexes", async () => {
      for (const collection of stageable) {
        tracker.check();
        await buildIndexes(collection, collection.stageName);
      }
    });
    tracker.check(); // last moment a Cancel leaves Restore TO untouched

    touched = "swap";
    const keep = new Set([...plan.collections.map((collection) => collection.name), ...staged]);
    if (existing.objects > 0) {
      await tracker.step(CLEARING_STEP, async () => {
        for (const item of await userCollections(targetDb)) {
          // Views always go (re-created below); collections that are replaced by a rename are dropped by the rename.
          if (item.type === "view" || !keep.has(item.name) || direct || item.type === "timeseries") {
            tracker.object = item.name;
            await targetDb.collection(item.name).drop().catch((error) => {
              if (error?.code !== 26) throw error; // 26: already gone
            });
          }
        }
      });
    }

    await tracker.step("Swapping the new collections in", async () => {
      for (const collection of stageable) {
        tracker.object = collection.name;
        await targetDb.renameCollection(collection.stageName, collection.name, { dropTarget: true });
      }
      staged = [];
      for (const collection of placeLater) {
        tracker.object = collection.name;
        await targetDb.createCollection(collection.name, creationOptions(collection.options));
        await fill(collection, collection.name);
        await buildIndexes(collection, collection.name);
      }
    });

    await tracker.step("Creating views", async () => {
      for (const view of plan.views) {
        tracker.object = view.name;
        const { viewOn, pipeline, collation } = view.options || {};
        await targetDb.createCollection(view.name, { viewOn, pipeline, ...(collation ? { collation } : {}) });
      }
    });

    const copied = { tables: plan.collections.length, rows: totalDocs, indexes: indexCount, views: plan.views.length };
    return buildResult({
      engine: "mongodb",
      body,
      startedAt,
      source: { database: from.DB_NAME, server_version: sourceVersion },
      destination: { database: to.DB_NAME, server_version: destinationVersion, was_empty: existing.objects === 0, replaced_tables: existing.tables },
      copied,
      items: [
        { label: "Collections", value: copied.tables, primary: true },
        { label: "Documents", value: copied.rows, primary: true },
        { label: "Indexes", value: copied.indexes },
        { label: "Views", value: copied.views },
      ],
      tables: copiedTables,
      steps: tracker.steps,
      selection,
      notes: [
        "Users and roles are not copied — they belong to the server, not the database.",
        ...(direct ? ["This server does not allow renaming collections, so the data was copied straight into Restore TO."] : []),
      ],
    });
  } catch (rawError) {
    const error = tracker.wrap(rawError);
    if (targetDb && staged.length > 0) {
      for (const name of staged) await targetDb.collection(name).drop().catch(() => undefined);
    }
    throw failureMessage(error, { secrets, engine: "mongodb", touched, signal });
  } finally {
    await close(source);
    await close(destination);
  }
};

module.exports = { STEPS, dataStep: DATA_STEP, listDatabases, listTables, run, test };
