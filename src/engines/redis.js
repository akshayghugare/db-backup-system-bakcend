"use strict";

/**
 * Redis → Redis, one numbered database (keyspace) into another (node-redis, pure JavaScript).
 *
 * Every key is copied with its exact value and remaining time-to-live: DUMP on Backup FROM, RESTORE on Restore TO (all
 * types — strings, hashes, lists, sets, sorted sets, streams, module types). When Restore TO runs an older Redis that
 * cannot read the source's DUMP format, keys are rebuilt type by type instead (strings, hashes, lists, sets, sorted
 * sets, streams). Keys are read with SCAN in batches, so large databases never sit in memory.
 *
 * Redis has no transactions for this: with Overwrite, Restore TO is emptied first; if the copy fails half-way it is
 * partly filled (the run says so). Redis Cluster is not supported (use one node).
 */

const { RESP_TYPES, createClient } = require("@redis/client");

const { AppError } = require("../errors");
const { CLEARING_STEP, CONNECTING_STEP, buildResult, connectionError, createTracker, failureMessage, log, secretsOf } = require("./common");

const STEPS = [CONNECTING_STEP, CLEARING_STEP, "Copying keys", "Checking the copy"];
const DATA_STEP = "Copying keys";
const SCAN_COUNT = 1_000;
const CHUNK = 1_000;

const describe = (error) => {
  const message = String(error?.message || "");
  if (/WRONGPASS|invalid username-password|invalid password/i.test(message)) return "the user name or password is wrong. Check DB_USER and DB_PASSWORD.";
  if (/NOAUTH|Authentication required/i.test(message)) return "the server needs a password. Enter DB_PASSWORD.";
  if (/DB index is out of range/i.test(message)) return "that database number does not exist on the server. Check DB_NAME (usually 0–15).";
  if (/NOPERM/i.test(message)) return "this user lacks a permission it needs (see the server's ACL).";
  return null;
};

const connect = async (credentials, side) => {
  const client = createClient({
    socket: {
      host: credentials.DB_HOST,
      port: credentials.DB_PORT,
      tls: credentials.DB_SSL,
      rejectUnauthorized: false,
      connectTimeout: 20_000,
      reconnectStrategy: false,
    },
    username: credentials.DB_USER || undefined,
    password: credentials.DB_PASSWORD || undefined,
    database: Number(credentials.DB_NAME || 0),
  }).withTypeMapping({ [RESP_TYPES.BLOB_STRING]: Buffer });
  client.on("error", () => undefined);
  try {
    await client.connect();
    return client;
  } catch (error) {
    await client.destroy?.();
    throw connectionError(error, { side, credentials, engine: "redis", secrets: secretsOf(credentials), describe });
  }
};

const close = async (client) => {
  if (!client) return;
  try {
    await client.close();
  } catch {
    client.destroy?.();
  }
};

const cmd = (client, ...args) => client.sendCommand(args.map((arg) => (Buffer.isBuffer(arg) ? arg : String(arg))));
const text = (value) => (Buffer.isBuffer(value) ? value.toString("utf8") : String(value ?? ""));

const info = async (client, section) => {
  const raw = text(await cmd(client, "INFO", section));
  const values = {};
  for (const line of raw.split(/\r?\n/)) {
    const index = line.indexOf(":");
    if (index > 0) values[line.slice(0, index)] = line.slice(index + 1).trim();
  }
  return values;
};

const serverInfo = async (client) => {
  const server = await info(client, "server");
  const cluster = await info(client, "cluster").catch(() => ({}));
  return { version: server.redis_version || server.valkey_version || "unknown", runId: server.run_id || "", cluster: cluster.cluster_enabled === "1" };
};

const assertNotCluster = (server, side) => {
  if (server.cluster) {
    throw new AppError(`${side === "from" ? "Backup FROM" : "Restore TO"} is a Redis Cluster, which is not supported. Connect to a single (non-cluster) Redis server.`, 422);
  }
};

const dbSize = async (client) => Number(await cmd(client, "DBSIZE"));

const test = async ({ side, credentials }) => {
  const client = await connect(credentials, side);
  try {
    const server = await serverInfo(client);
    assertNotCluster(server, side);
    const keys = await dbSize(client);
    return { side, database: credentials.DB_NAME, server_version: server.version, tables: keys, objects: keys, empty: keys === 0 };
  } catch (error) {
    throw failureMessage(error, { secrets: secretsOf(credentials), engine: "redis", touched: false });
  } finally {
    await close(client);
  }
};

const listDatabases = async ({ side, credentials }) => {
  const client = await connect(credentials, side);
  try {
    const server = await serverInfo(client);
    let count = 16;
    try {
      const reply = await cmd(client, "CONFIG", "GET", "databases");
      const values = Array.isArray(reply) ? reply : Object.entries(reply || {}).flat();
      count = Number(text(values[1])) || 16;
    } catch {
      /* CONFIG is often disabled on hosted Redis: assume the default 16 */
    }
    const keyspace = await info(client, "keyspace");
    const keys = (index) => Number(/keys=(\d+)/.exec(keyspace[`db${index}`] || "")?.[1] ?? 0);
    return {
      server_version: server.version,
      databases: Array.from({ length: Math.min(count, 64) }, (_value, index) => ({ name: String(index), objects: keys(index), size_bytes: null })),
    };
  } catch (error) {
    throw failureMessage(error, { secrets: secretsOf(credentials), engine: "redis", touched: false });
  } finally {
    await close(client);
  }
};

const listTables = async (credentials) => {
  const client = await connect(credentials, "from");
  try {
    const server = await serverInfo(client);
    const keys = await dbSize(client);
    return { database: credentials.DB_NAME, server_version: server.version, tables: [], total_tables: 0, total_bytes: 0, estimated_rows: keys };
  } catch (error) {
    throw failureMessage(error, { secrets: secretsOf(credentials), engine: "redis", touched: false });
  } finally {
    await close(client);
  }
};

/** Rebuilds one key value by value (when RESTORE cannot read the source's DUMP format). Returns bytes written. */
const copyByType = async (source, destination, key, ttl) => {
  const type = text(await cmd(source, "TYPE", key));
  let bytes = 0;
  const scanAll = async (command, onChunk) => {
    let cursor = "0";
    do {
      const [next, items] = await cmd(source, command, key, cursor, "COUNT", CHUNK);
      cursor = text(next);
      if (items.length > 0) await onChunk(items);
    } while (cursor !== "0");
  };
  switch (type) {
    case "none":
      return 0;
    case "string": {
      const value = await cmd(source, "GET", key);
      if (value === null) return 0;
      await cmd(destination, "SET", key, value);
      bytes = value.length;
      break;
    }
    case "hash":
      await scanAll("HSCAN", async (items) => {
        await cmd(destination, "HSET", key, ...items);
        bytes += items.reduce((sum, item) => sum + item.length, 0);
      });
      break;
    case "set":
      await scanAll("SSCAN", async (items) => {
        await cmd(destination, "SADD", key, ...items);
        bytes += items.reduce((sum, item) => sum + item.length, 0);
      });
      break;
    case "zset":
      await scanAll("ZSCAN", async (items) => {
        const pairs = [];
        for (let i = 0; i < items.length; i += 2) pairs.push(items[i + 1], items[i]); // score, member
        await cmd(destination, "ZADD", key, ...pairs);
        bytes += items.reduce((sum, item) => sum + item.length, 0);
      });
      break;
    case "list": {
      const length = Number(await cmd(source, "LLEN", key));
      for (let start = 0; start < length; start += CHUNK) {
        const items = await cmd(source, "LRANGE", key, start, start + CHUNK - 1);
        if (items.length > 0) await cmd(destination, "RPUSH", key, ...items);
        bytes += items.reduce((sum, item) => sum + item.length, 0);
      }
      break;
    }
    case "stream": {
      let start = "-";
      for (;;) {
        const entries = await cmd(source, "XRANGE", key, start, "+", "COUNT", CHUNK);
        for (const [id, fields] of entries) {
          await cmd(destination, "XADD", key, id, ...fields);
          bytes += fields.reduce((sum, item) => sum + item.length, 0);
        }
        if (entries.length < CHUNK) break;
        start = `(${text(entries[entries.length - 1][0])}`;
      }
      break;
    }
    default:
      throw new AppError(`Key "${text(key).slice(0, 80)}" has the type "${type}", which cannot be copied into this older Redis version.`, 422);
  }
  if (ttl > 0) await cmd(destination, "PEXPIRE", key, ttl);
  return bytes;
};

const run = async (body, { signal = null, onStep = () => {}, onProgress = () => {}, onTable = () => {}, onBytes = () => {} } = {}) => {
  const { from, to } = body;
  const secrets = secretsOf(from, to);
  const tracker = createTracker({ onStep, signal });
  const startedAt = new Date();
  const report = (message) => {
    log(`[redis db ${from.DB_NAME} → db ${to.DB_NAME}] ${message}`);
    onProgress(message);
  };
  let source = null;
  let destination = null;
  let touched = false;

  try {
    let sourceServer;
    let destinationServer;
    await tracker.step(CONNECTING_STEP, async () => {
      report("Connecting to Backup FROM");
      source = await connect(from, "from");
      report("Connecting to Restore TO");
      destination = await connect(to, "to");
      sourceServer = await serverInfo(source);
      destinationServer = await serverInfo(destination);
    });
    assertNotCluster(sourceServer, "from");
    assertNotCluster(destinationServer, "to");
    if (sourceServer.runId && sourceServer.runId === destinationServer.runId && from.DB_NAME === to.DB_NAME) {
      throw new AppError("Backup FROM and Restore TO are the same Redis database. Choose a different database number or server.", 422);
    }

    const existing = await dbSize(destination);
    if (existing > 0 && !body.overwrite_destination) {
      throw new AppError(
        `Restore TO (Redis database ${to.DB_NAME}) is not empty (${existing.toLocaleString("en-US")} keys). ` +
          'Everything in it would be replaced. To continue, tick "Overwrite the destination" and run again.',
        409
      );
    }
    const total = await dbSize(source);

    if (existing > 0) {
      await tracker.step(CLEARING_STEP, async () => {
        touched = true;
        try {
          await cmd(destination, "FLUSHDB");
        } catch {
          // FLUSHDB disabled (common on hosted Redis): delete key by key.
          let cursor = "0";
          do {
            const [next, keys] = await cmd(destination, "SCAN", cursor, "COUNT", SCAN_COUNT);
            cursor = text(next);
            if (keys.length > 0) await cmd(destination, "UNLINK", ...keys);
          } while (cursor !== "0");
        }
      });
    }

    let copiedKeys = 0;
    let withExpiry = 0;
    let rebuilt = 0;
    let byType = false;
    await tracker.step(DATA_STEP, async () => {
      let cursor = "0";
      onTable({ table: "keys", index: 0, total, estimated_rows: total });
      do {
        tracker.check();
        const [next, keys] = await cmd(source, "SCAN", cursor, "COUNT", SCAN_COUNT);
        cursor = text(next);
        if (keys.length === 0) continue;
        touched = true;
        // Pipelined: all DUMP / PTTL of the batch go out together.
        const ttls = await Promise.all(keys.map((key) => cmd(source, "PTTL", key)));
        const dumps = byType ? keys.map(() => null) : await Promise.all(keys.map((key) => cmd(source, "DUMP", key)));
        let bytes = 0;
        await Promise.all(
          keys.map(async (key, index) => {
            const ttl = Number(ttls[index]);
            if (ttl === -2) return; // expired meanwhile
            if (ttl > 0) withExpiry += 1;
            if (!byType && dumps[index] !== null) {
              try {
                await cmd(destination, "RESTORE", key, ttl > 0 ? ttl : 0, dumps[index], "REPLACE");
                bytes += dumps[index].length;
                copiedKeys += 1;
                return;
              } catch (error) {
                if (!/payload version|checksum|Bad data format/i.test(String(error?.message))) throw error;
                byType = true;
              }
            }
            bytes += await copyByType(source, destination, key, ttl);
            rebuilt += 1;
            copiedKeys += 1;
          })
        );
        onBytes(bytes);
        onTable({ table: `keys ${copiedKeys.toLocaleString("en-US")} / ${total.toLocaleString("en-US")}`, index: Math.min(copiedKeys, total), total: Math.max(total, copiedKeys), estimated_rows: 0 });
      } while (cursor !== "0");
      if (rebuilt > 0) report(`Restore TO runs an older Redis: ${rebuilt.toLocaleString("en-US")} keys were rebuilt value by value`);
      report(`Copied ${copiedKeys.toLocaleString("en-US")} keys`);
    });

    const finalSize = await tracker.step("Checking the copy", () => dbSize(destination));
    const copied = { tables: 0, rows: copiedKeys, keys_with_expiry: withExpiry, rebuilt_keys: rebuilt };
    return buildResult({
      engine: "redis",
      body,
      startedAt,
      source: { database: from.DB_NAME, server_version: sourceServer.version },
      destination: { database: to.DB_NAME, server_version: destinationServer.version, was_empty: existing === 0, replaced_tables: existing },
      copied,
      items: [
        { label: "Keys", value: copiedKeys, primary: true },
        { label: "Keys with expiry", value: withExpiry },
        { label: "Keys in Restore TO", value: finalSize },
      ],
      tables: [{ table: "keys", rows: copiedKeys, skipped: false }],
      steps: tracker.steps,
      selection: null,
      notes: rebuilt > 0 ? ["Restore TO runs an older Redis version, so some keys were rebuilt value by value (stream consumer groups are not copied that way)."] : [],
    });
  } catch (rawError) {
    throw failureMessage(tracker.wrap(rawError), { secrets, engine: "redis", touched, signal });
  } finally {
    await close(source);
    await close(destination);
  }
};

module.exports = { STEPS, dataStep: DATA_STEP, listDatabases, listTables, run, test };
