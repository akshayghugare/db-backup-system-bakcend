"use strict";

/**
 * Helpers shared by every database engine adapter.
 */

const net = require("node:net");

const config = require("../config");
const { AppError } = require("../errors");
const { ENGINE_SPECS } = require("./specs");

const SIDE_LABEL = { from: "Backup FROM", to: "Restore TO" };
const CONNECTING_STEP = "Connecting and checking both databases";
const CLEARING_STEP = "Clearing the destination database";

const log = (message) => console.log(`[${new Date().toISOString()}] ${message}`);

/** Values that must never appear in a message, a log line or a stored error: passwords, user names, hosts, file paths. */
const secretsOf = (...credentials) =>
  credentials.flatMap((item) => {
    if (!item) return [];
    // An Oracle schema usually has the login's name: when the user name IS the database/schema name the user typed,
    // hiding it would turn every message into 'schema "***"'. Otherwise user names stay hidden.
    const userIsName = item.DB_USER && String(item.DB_USER).toUpperCase() === String(item.DB_NAME || "").toUpperCase();
    return [item.DB_PASSWORD, item.DB_PASSWORD ? encodeURIComponent(item.DB_PASSWORD) : null, userIsName ? null : item.DB_USER, item.DB_HOST, item.DB_FILE];
  });

const redact = (text, secrets) =>
  secrets
    .filter((secret) => typeof secret === "string" && secret.length >= 4 && secret !== "localhost")
    .sort((a, b) => b.length - a.length)
    .reduce((result, secret) => result.split(secret).join("***"), String(text));

/** A failure inside a named copy step (and the object being worked on), so the message can say where it failed. */
class StepError extends Error {
  constructor(step, object, cause) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.step = step;
    this.object = object;
    this.cause = cause;
  }
}

class CancelledError extends AppError {
  constructor() {
    super("Cancelled.", 409, "CANCELLED");
  }
}

const isCancelled = (error, signal) => error instanceof CancelledError || error?.cause instanceof CancelledError || Boolean(signal?.aborted);

/**
 * Runs the copy as named steps (shown as progress), times them and checks for cancellation between steps.
 *   const tracker = createTracker(ctx); await tracker.step("Creating tables", async () => { tracker.object = "users"; … });
 */
const createTracker = ({ onStep = () => {}, signal = null } = {}) => {
  const tracker = {
    steps: [],
    current: "starting",
    object: null,
    check() {
      if (signal?.aborted) throw new CancelledError();
    },
    async step(name, work) {
      tracker.check();
      tracker.current = name;
      tracker.object = null;
      onStep(name);
      const started = Date.now();
      const result = await work();
      tracker.steps.push({ step: name, duration_ms: Date.now() - started });
      return result;
    },
    wrap(error) {
      if (error instanceof StepError || error instanceof AppError) return error;
      return new StepError(tracker.current, tracker.object, error);
    },
  };
  return tracker;
};

const formatDuration = (ms) => {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
};

const tableKey = (schema, name) => JSON.stringify([schema, name]);

/**
 * "Only selected tables": the selected tables plus every table they reference (foreign keys), so relationships stay
 * valid. tables: [{ schema, name, references: [{ schema, name }] }].
 */
const resolveSelection = (tables, selected, noun = "tables") => {
  const available = new Set(tables.map((table) => tableKey(table.schema, table.name)));
  const wanted = selected.map((table) => tableKey(table.schema, table.name));
  const missing = selected.filter((_table, index) => !available.has(wanted[index]));
  if (missing.length > 0) {
    throw new AppError(
      `These selected ${noun} do not exist in Backup FROM: ${missing
        .slice(0, 10)
        .map((table) => `${table.schema}.${table.name}`)
        .join(", ")}. Reload the list and select again.`,
      422
    );
  }
  const parents = new Map(tables.map((table) => [tableKey(table.schema, table.name), (table.references || []).map((ref) => tableKey(ref.schema, ref.name))]));
  const result = new Set(wanted);
  const queue = [...wanted];
  while (queue.length > 0) {
    for (const parent of parents.get(queue.pop()) || []) {
      if (!result.has(parent) && available.has(parent)) {
        result.add(parent);
        queue.push(parent);
      }
    }
  }
  const wantedSet = new Set(wanted);
  const autoIncluded = [...result].filter((key) => !wantedSet.has(key)).map((key) => JSON.parse(key).join("."));
  return { keys: result, autoIncluded, total: available.size };
};

/** Rough size of a row of values in bytes (for the "bytes copied" counter of engines without a byte stream). */
const valueBytes = (value) => {
  if (value === null || value === undefined) return 1;
  if (typeof value === "string") return value.length;
  if (Buffer.isBuffer(value)) return value.length;
  if (typeof value === "number" || typeof value === "bigint") return 8;
  if (typeof value === "boolean") return 1;
  if (value instanceof Date) return 8;
  if (ArrayBuffer.isView(value)) return value.byteLength;
  try {
    return JSON.stringify(value)?.length ?? 8;
  } catch {
    return 8;
  }
};
const rowBytes = (row) => {
  let total = 0;
  for (const value of Array.isArray(row) ? row : Object.values(row)) total += valueBytes(value);
  return total;
};

const parseVersion = (text) => {
  const match = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(String(text || ""));
  return match ? [Number(match[1]), Number(match[2]), Number(match[3] || 0)] : null;
};
const compareVersions = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

/** Refuses a restore into an older server (major.minor) than the source: its structure may use features the target lacks. */
const assertTargetNotOlder = (engine, sourceVersion, targetVersion) => {
  const source = parseVersion(sourceVersion);
  const target = parseVersion(targetVersion);
  if (!source || !target) return;
  if (target[0] < source[0] || (target[0] === source[0] && target[1] < source[1])) {
    throw new AppError(
      `Restore TO runs ${ENGINE_SPECS[engine].label} ${targetVersion}, which is older than Backup FROM (${sourceVersion}). ` +
        `Use a destination server with the same or a newer version, so everything the source uses exists there.`,
      422
    );
  }
};

const LOCAL_NAMES = new Set(["localhost", "127.0.0.1", "::1"]);
const hostKey = (host) => {
  const lower = String(host || "").trim().toLowerCase();
  return LOCAL_NAMES.has(lower) ? "localhost" : lower;
};

const isLoopbackAddress = (address) => {
  const value = String(address || "").toLowerCase().replace(/^::ffff:/, "");
  if (net.isIPv4(value)) return value.startsWith("127.");
  return value === "::1";
};
const isPrivateAddress = (address) => {
  const value = String(address || "").toLowerCase().replace(/^::ffff:/, "");
  if (net.isIPv4(value)) {
    const [a, b] = value.split(".").map(Number);
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  return /^f[cd][0-9a-f]{2}:/.test(value);
};

/** For "Local database": the server must answer from this computer (not through a tunnel / port forward). */
const assertLocalAddress = (address) => {
  if (address === null || address === undefined || address === "" || isLoopbackAddress(address)) return;
  if (config.allowDockerLocalDb && isPrivateAddress(address)) return;
  throw new AppError(
    'Restore TO "Local database" must be a database on this computer, but the server answered from a non-local address (for example an SSH tunnel or port forward). ' +
      "If your local database runs in Docker on this computer, set ALLOW_DOCKER_LOCAL_DB=true.",
    403
  );
};

/** Turns common network errors of any driver into a clear sentence (or null). */
const describeNetworkError = (error, engine) => {
  const code = error?.code ?? error?.cause?.code ?? "";
  const raw = String(error?.message ?? error ?? "");
  const label = ENGINE_SPECS[engine]?.label ?? "the database";
  if (code === "ENOTFOUND" || code === "EAI_AGAIN" || /getaddrinfo|ENOTFOUND/i.test(raw)) return "the host name could not be found. Check DB_HOST.";
  if (code === "ECONNREFUSED" || /ECONNREFUSED/.test(raw)) {
    return `the connection was refused. Check DB_HOST and DB_PORT, and that ${label} is running and reachable.`;
  }
  if (code === "ETIMEDOUT" || code === "ETIMEOUT" || /timed? ?out|timeout/i.test(raw)) {
    return "the connection timed out. Check DB_HOST, DB_PORT and that your IP address is allowed by the database firewall.";
  }
  if (code === "ECONNRESET" || /ECONNRESET|socket hang up|Connection lost|closed the connection/i.test(raw)) {
    return "the server closed the connection. If the server requires SSL/TLS, turn on Use SSL.";
  }
  if (/self[- ]signed|certificate|SSL|TLS|handshake/i.test(raw)) return "the SSL/TLS connection failed. Check Use SSL.";
  return null;
};

/**
 * The message for a failed run. safety (specs.js) and touched (whether Restore TO was written to; "swap" for a staged
 * engine that failed while swapping the copy in) decide what we can promise about Restore TO.
 */
const failureMessage = (error, { secrets, engine, touched, signal, hint = "" }) => {
  const safety = ENGINE_SPECS[engine]?.safety ?? "transaction";
  let outcome;
  if (!touched) outcome = " Nothing was changed in the Restore TO database.";
  else if (safety === "transaction") outcome = " Every change was rolled back — the Restore TO database was left exactly as it was.";
  else if (safety === "staged") {
    outcome =
      touched === "swap"
        ? " It failed while swapping the new copy in, so Restore TO may be partly replaced — run it again (with Overwrite ticked) to finish."
        : " The temporary copy was removed — the Restore TO database was left exactly as it was.";
  } else {
    outcome = ` ${ENGINE_SPECS[engine].label} cannot undo these changes, so Restore TO may be partly restored — run it again (with Overwrite ticked) to finish the copy.`;
  }

  if (isCancelled(error, signal)) return new AppError(`Cancelled.${outcome}`, 409, "CANCELLED");
  if (error instanceof AppError) {
    error.message = redact(error.message, secrets);
    if (touched && !/Restore TO (database )?(was|may)/.test(error.message)) error.message += outcome;
    return error;
  }
  if (error instanceof StepError) {
    const where = error.object ? `${error.step} (${error.object})` : error.step;
    const network = /ECONNRESET|ETIMEDOUT|EPIPE|socket|Connection (lost|closed)|terminated/i.test(error.message)
      ? " The network connection to a database dropped — check your connection (and VPN) and run it again."
      : "";
    return new AppError(
      `Backup & restore failed while ${where.charAt(0).toLowerCase()}${where.slice(1)}: ${redact(error.message, secrets)}.${hint}${network}${outcome}`,
      500
    );
  }
  const raw = error instanceof Error ? error.message : String(error);
  return new AppError(`Backup & restore failed: ${redact(raw, secrets)}.${hint}${outcome}`, 500);
};

/** Error for a failed connection attempt of any engine. */
const connectionError = (error, { side, credentials, engine, secrets, describe = () => null }) => {
  const prefix = `Could not connect to the ${SIDE_LABEL[side]} ${ENGINE_SPECS[engine].label} database${credentials.DB_NAME ? ` "${credentials.DB_NAME}"` : ""}`;
  const reason = describe(error) ?? describeNetworkError(error, engine) ?? redact(error instanceof Error ? error.message : String(error), secrets);
  const failure = new AppError(`${prefix}: ${reason}`, 400);
  failure.cause = error;
  return failure;
};

/** Runs work(), and if it does not finish within ms rejects with message (the work itself is left to fail on its own). */
const withTimeout = (promise, ms, message) => {
  let timer;
  return Promise.race([
    promise,
    new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(new AppError(message, 504)), ms);
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
};

/** The result object every engine returns (the shape the website shows and stores in history). */
const buildResult = ({ engine, body, startedAt, source, destination, copied, items, tables, steps, selection, notes = [] }) => {
  const finishedAt = new Date();
  const durationMs = finishedAt.getTime() - startedAt.getTime();
  const spec = ENGINE_SPECS[engine];
  const dataTables = tables.filter((table) => !table.skipped).length;
  const rows = copied.rows ?? 0;
  const unit = engine === "mongodb" ? "documents" : engine === "redis" ? "keys" : "rows";
  const message =
    body.mode === "SELECTED"
      ? `Copied "${body.from.DB_NAME}" into "${body.to.DB_NAME}": full structure (${copied.tables} ${spec.objects}), data for ${dataTables} ${spec.objects}, ` +
        `${rows.toLocaleString("en-US")} ${unit} in ${formatDuration(durationMs)}.`
      : engine === "redis"
        ? `Copied Redis database ${body.from.DB_NAME} into database ${body.to.DB_NAME}: ${rows.toLocaleString("en-US")} keys in ${formatDuration(durationMs)}.`
        : `Copied "${body.from.DB_NAME}" into "${body.to.DB_NAME}": ${copied.tables} ${spec.objects}, ${rows.toLocaleString("en-US")} ${unit} in ${formatDuration(durationMs)}.`;
  return {
    status: "COMPLETED",
    engine,
    engine_label: spec.label,
    message,
    mode: body.mode,
    data_tables: dataTables,
    auto_included_tables: selection ? selection.autoIncluded : [],
    source,
    destination,
    copied,
    // What to show in the summary for this engine: [{ label, value, primary? }]
    summary_items: items,
    notes,
    tables,
    steps,
    started_at: startedAt.toISOString(),
    finished_at: finishedAt.toISOString(),
    duration_ms: durationMs,
  };
};

module.exports = {
  CLEARING_STEP,
  CONNECTING_STEP,
  CancelledError,
  SIDE_LABEL,
  StepError,
  assertLocalAddress,
  assertTargetNotOlder,
  buildResult,
  compareVersions,
  connectionError,
  createTracker,
  describeNetworkError,
  failureMessage,
  formatDuration,
  hostKey,
  isCancelled,
  log,
  parseVersion,
  redact,
  resolveSelection,
  rowBytes,
  secretsOf,
  tableKey,
  valueBytes,
  withTimeout,
};
