"use strict";

const dns = require("node:dns/promises");
const net = require("node:net");

const config = require("./config");
const { AppError } = require("./errors");

const RESTORE_TARGET_NOT_LOCAL_MESSAGE =
  "Restore to staging or remote databases is not allowed. You can only restore backups to the local development database (localhost).";

// On a cloud host, "localhost" is the cloud server itself — it can never reach the PostgreSQL on a developer's computer.
const RESTORE_ON_CLOUD_MESSAGE =
  'This server runs in the cloud (Render), so "localhost" means the Render server, not your computer, and there is no database there. ' +
  'To restore into your local database, use the desktop app. To restore into a deployed database (staging, production…), choose "Deployed database".';

const REMOTE_TARGET_IS_LOCAL_MESSAGE =
  'This host points to this computer. For a database on this computer choose "Local database"; "Deployed database" is for staging, production and other servers.';

/** Local restores need the backend to run on the same computer as the database (desktop app / npm start), not on Render. */
const localRestoreAvailable = () => !config.onRender;
const restoreAvailable = localRestoreAvailable;

const ALLOWED_RESTORE_HOSTS = new Set(["localhost", "127.0.0.1"]);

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

const isAllowedRestoreHost = (host) => ALLOWED_RESTORE_HOSTS.has(String(host || "").trim().toLowerCase());

const assertRestoreHostAllowed = async (host) => {
  if (!isAllowedRestoreHost(host)) throw new AppError(RESTORE_TARGET_NOT_LOCAL_MESSAGE, 403);
  if (!restoreAvailable()) {
    const error = new AppError(RESTORE_ON_CLOUD_MESSAGE, 409);
    error.code = "RESTORE_NEEDS_LOCAL_BACKEND";
    throw error;
  }
  const addresses = await dns.lookup(host.trim().toLowerCase(), { all: true }).catch(() => []);
  if (addresses.length === 0 || !addresses.every((entry) => isLoopbackAddress(entry.address))) {
    throw new AppError(RESTORE_TARGET_NOT_LOCAL_MESSAGE, 403);
  }
};

/** "Deployed database" target: any server except this computer. */
const assertRemoteHostAllowed = async (host) => {
  const name = String(host || "").trim().toLowerCase();
  if (isAllowedRestoreHost(name) || name === "::1" || name === "[::1]") throw new AppError(REMOTE_TARGET_IS_LOCAL_MESSAGE, 422);
  const addresses = await dns.lookup(name, { all: true }).catch(() => []);
  if (addresses.length > 0 && addresses.every((entry) => isLoopbackAddress(entry.address))) {
    throw new AppError(REMOTE_TARGET_IS_LOCAL_MESSAGE, 422);
  }
};

/** Checks the Restore TO host for the chosen target before connecting. */
const assertRestoreTargetAllowed = (host, target) => (target === "remote" ? assertRemoteHostAllowed(host) : assertRestoreHostAllowed(host));

const assertConnectedToLocalServer = async (client, { allowDockerLocalDb }) => {
  const { rows } = await client.query(`SELECT host(inet_server_addr()) AS address`);
  const address = rows[0]?.address ?? null;
  if (address === null || isLoopbackAddress(address)) return;
  if (allowDockerLocalDb && isPrivateAddress(address)) return;
  throw new AppError(
    `${RESTORE_TARGET_NOT_LOCAL_MESSAGE} The Restore TO server answered from a non-local address, so "localhost" is being forwarded somewhere else (for example an SSH tunnel or port forward). ` +
      "If your local PostgreSQL runs in Docker on this computer, set ALLOW_DOCKER_LOCAL_DB=true in .env.",
    403
  );
};

module.exports = {
  ALLOWED_RESTORE_HOSTS,
  RESTORE_ON_CLOUD_MESSAGE,
  RESTORE_TARGET_NOT_LOCAL_MESSAGE,
  assertConnectedToLocalServer,
  assertRemoteHostAllowed,
  assertRestoreHostAllowed,
  assertRestoreTargetAllowed,
  isAllowedRestoreHost,
  isLoopbackAddress,
  localRestoreAvailable,
  restoreAvailable,
};
