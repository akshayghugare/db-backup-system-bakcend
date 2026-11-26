"use strict";

const { Client } = require("pg");

const { AppError } = require("../errors");

const CONNECT_TIMEOUT_MS = 30_000;
const KEEP_ALIVE_INITIAL_DELAY_MS = 10_000;
const MIN_SERVER_VERSION = 120000;
const SIDE_LABEL = { from: "Backup FROM", to: "Restore TO" };

const secretsOf = (...credentials) =>
  credentials.flatMap((item) => (item ? [item.DB_PASSWORD, item.DB_USER, item.DB_HOST] : []));

const redact = (text, secrets) =>
  secrets
    .filter((secret) => typeof secret === "string" && secret.length >= 4)
    .sort((a, b) => b.length - a.length)
    .reduce((result, secret) => result.split(secret).join("***"), String(text));

const describeConnectionError = (error, side, credentials, secrets) => {
  const code = error?.code ?? "";
  const raw = error instanceof Error ? error.message : String(error);
  const prefix = `Could not connect to the ${SIDE_LABEL[side]} database "${credentials.DB_NAME}"`;

  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return `${prefix}: the host name could not be found. Check DB_HOST.`;
  if (code === "ECONNREFUSED") {
    return `${prefix}: the connection was refused. Check DB_HOST and DB_PORT, and that PostgreSQL is running and reachable.`;
  }
  if (code === "ETIMEDOUT" || /timeout/i.test(raw)) {
    return `${prefix}: the connection timed out. Check DB_HOST, DB_PORT and that your IP address is allowed by the database firewall.`;
  }
  if (code === "ECONNRESET") return `${prefix}: the server closed the connection. If the server requires SSL, turn on Use SSL.`;
  if (code === "28P01") return `${prefix}: the user name or password is wrong. Check DB_USER and DB_PASSWORD.`;
  if (code === "3D000") {
    return `${prefix}: that database does not exist on the server. Check DB_NAME${side === "to" ? " — create the empty database first" : ""}.`;
  }
  if (code === "28000") {
    return /no encryption/i.test(raw)
      ? `${prefix}: the server requires SSL. Turn on Use SSL.`
      : `${prefix}: the server does not allow this user, database or IP address. Check DB_USER, DB_NAME, Use SSL and the server's allowed IPs.`;
  }
  if (code === "53300") return `${prefix}: the server has too many connections open. Try again shortly.`;
  if (/does not support SSL/i.test(raw)) return `${prefix}: the server does not support SSL. Turn off Use SSL.`;
  if (/certificate|SSL|TLS/i.test(raw)) return `${prefix}: the SSL connection failed. Check Use SSL.`;
  return `${prefix}: ${redact(raw, secrets)}`;
};

const TRANSIENT_CODES = new Set(["ETIMEDOUT", "ECONNRESET", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "EPIPE", "57P03", "53300"]);
const RETRY_DELAYS_MS = [1_000, 3_000];

const isTransient = (error) => TRANSIENT_CODES.has(error?.code) || /timeout|terminated unexpectedly/i.test(error?.message ?? "");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const connect = async (credentials, side, secrets, log, onRetry = () => {}) => {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await connectOnce(credentials, side, secrets, log);
    } catch (error) {
      const delay = RETRY_DELAYS_MS[attempt];
      if (delay === undefined || !isTransient(error.cause)) throw error;
      const message = `${SIDE_LABEL[side]}: connection attempt ${attempt + 1} failed (${error.cause?.code || "timeout"}), retrying in ${delay / 1000}s`;
      log(message);
      onRetry(message);
      await sleep(delay);
    }
  }
};

const connectOnce = async (credentials, side, secrets, log) => {
  const client = new Client({
    host: credentials.DB_HOST,
    port: credentials.DB_PORT,
    user: credentials.DB_USER,
    password: credentials.DB_PASSWORD,
    database: credentials.DB_NAME,
    ssl: credentials.DB_SSL ? { rejectUnauthorized: false } : false,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    keepAlive: true,
    keepAliveInitialDelayMillis: KEEP_ALIVE_INITIAL_DELAY_MS,
    application_name: "db-backup-local",
  });
  client.on("error", (error) => log(`${SIDE_LABEL[side]} connection error: ${redact(error.message, secrets)}`));
  try {
    await client.connect();
    return client;
  } catch (error) {
    await client.end().catch(() => undefined);
    const failure = new AppError(describeConnectionError(error, side, credentials, secrets), 400);
    failure.cause = error;
    throw failure;
  }
};

const close = async (client) => {
  if (!client) return;
  await client.end().catch(() => undefined);
};

const fingerprint = async (client) => {
  const { rows } = await client.query(`
    SELECT current_database() AS database,
           (SELECT oid::text FROM pg_database WHERE datname = current_database()) AS database_oid,
           extract(epoch FROM pg_postmaster_start_time())::text AS started_at,
           current_setting('server_version') AS version,
           current_setting('server_version_num')::int AS version_num
  `);
  return rows[0];
};

const assertSupportedVersion = (info, side) => {
  if (info.version_num < MIN_SERVER_VERSION) {
    throw new AppError(`${SIDE_LABEL[side]}: PostgreSQL ${info.version} is not supported. Version 12 or newer is required.`, 422);
  }
};

const prepareSession = async (client) => {
  await client.query(`SELECT pg_catalog.set_config('search_path', '', false)`);
  await client.query(`SET DateStyle = ISO`);
  await client.query(`SET IntervalStyle = postgres`);
  await client.query(`SET TimeZone = 'UTC'`);
  await client.query(`SET extra_float_digits = 3`);
  await client.query(`SET bytea_output = hex`);
  await client.query(`SET statement_timeout = 0`);
  await client.query(`SET idle_in_transaction_session_timeout = 0`);
};

module.exports = {
  SIDE_LABEL,
  assertSupportedVersion,
  close,
  connect,
  fingerprint,
  prepareSession,
  redact,
  secretsOf,
};
