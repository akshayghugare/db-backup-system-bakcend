"use strict";

const dns = require("node:dns/promises");
const net = require("node:net");

const config = require("./config");
const { AppError } = require("./errors");

const RESTORE_TARGET_NOT_LOCAL_MESSAGE =
  "Restore to staging or remote databases is not allowed. You can only restore backups to the local development database (localhost).";

// On a cloud host, "localhost" is the cloud server itself — it can never reach the PostgreSQL on a developer's computer.
const RESTORE_ON_CLOUD_MESSAGE =
  'This backend is running on Render, so "localhost" means the Render server, not your computer, and there is no database there. ' +
  "Restoring into your local database only works when the backend runs on your own computer: run `npm start` in the backend folder " +
  "and use the app with the backend at http://localhost:4800.";

const restoreAvailable = () => !config.onRender;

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
  assertRestoreHostAllowed,
  isAllowedRestoreHost,
  isLoopbackAddress,
  restoreAvailable,
};
