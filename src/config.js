"use strict";

const crypto = require("node:crypto");

const LOOPBACK_BIND_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
const NAME_PATTERN = /^[A-Za-z0-9_$-]+$/;

const readPort = (name, value, fallback) => {
  const port = Number(value ?? fallback);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${name} must be a number from 1 to 65535 (got "${value}")`);
  }
  return port;
};

const readDatabase = () => {
  if (!process.env.DB_HOST && process.env.DATABASE_URL) {
    const url = new URL(process.env.DATABASE_URL);
    const sslMode = (url.searchParams.get("sslmode") || "").toLowerCase();
    return {
      host: url.hostname.replace(/^\[|\]$/g, ""),
      port: readPort("DATABASE_URL port", url.port || 5432),
      user: decodeURIComponent(url.username),
      password: decodeURIComponent(url.password),
      database: decodeURIComponent(url.pathname.replace(/^\//, "")),
      ssl: sslMode !== "" && sslMode !== "disable",
    };
  }
  return {
    host: (process.env.DB_HOST || "localhost").trim(),
    port: readPort("DB_PORT", process.env.DB_PORT, 5432),
    user: (process.env.DB_USER || "postgres").trim(),
    password: process.env.DB_PASSWORD || "",
    database: (process.env.DB_NAME || "db-backup-local").trim(),
    ssl: (process.env.DB_SSL || "").trim().toLowerCase() === "true",
  };
};

const database = readDatabase();
if (!NAME_PATTERN.test(database.database)) {
  throw new Error("DB_NAME can only contain letters, digits, _, $ and -");
}

const jwtSecretFromEnv = (process.env.JWT_SECRET || "").trim();
if (jwtSecretFromEnv && jwtSecretFromEnv.length < 32) {
  throw new Error("JWT_SECRET must be at least 32 characters long.");
}

// Set automatically by Render on every service — you never add these yourself.
const onRender = (process.env.RENDER || "").trim().toLowerCase() === "true";
const renderHostname = (process.env.RENDER_EXTERNAL_HOSTNAME || "").trim().toLowerCase();
const renderUrl = (process.env.RENDER_EXTERNAL_URL || "").trim().replace(/\/+$/, "");

let host = (process.env.HOST || "127.0.0.1").trim();
let hostOverridden = false;
if (onRender && LOOPBACK_BIND_HOSTS.has(host.toLowerCase())) {
  // Render cannot route traffic to a loopback-only server, so HOST=127.0.0.1 would make the deploy hang.
  host = "0.0.0.0";
  hostOverridden = true;
}

const config = {
  host,
  hostOverridden,
  port: readPort("PORT", process.env.PORT, 4800),
  onRender,
  // Public host name (no port) the server answers on besides localhost, e.g. my-api.onrender.com.
  publicHosts: renderHostname ? [renderHostname] : [],
  // Every minute the server calls its own public health URL and logs UP / DOWN (only on Render).
  uptimeCheck: {
    enabled: Boolean(renderUrl),
    url: renderUrl ? `${renderUrl}/api/health` : "",
    intervalMs: 60_000,
  },
  frontendOrigins: (process.env.FRONTEND_ORIGIN || "http://localhost:5175")
    .split(",")
    .map((value) => value.trim().replace(/\/$/, "").toLowerCase())
    .filter(Boolean),
  allowDockerLocalDb: (process.env.ALLOW_DOCKER_LOCAL_DB || "").trim().toLowerCase() === "true",
  // SQLite databases are files: only the desktop app (agent mode) opens them. A self-hosted server can allow it with
  // ALLOW_SQLITE_FILES=true — then every approved user can read/write SQLite files the server process can access.
  allowSqliteFiles: (process.env.ALLOW_SQLITE_FILES || "").trim().toLowerCase() === "true",
  allowRegistration: (process.env.ALLOW_REGISTRATION || "true").trim().toLowerCase() !== "false",
  jwtSecret: jwtSecretFromEnv || crypto.randomBytes(48).toString("base64url"),
  jwtSecretGenerated: !jwtSecretFromEnv,
  jwtExpiresIn: (process.env.JWT_EXPIRES_IN || "8h").trim(),
  database,
  // Subscriptions (Stripe). Without STRIPE_SECRET_KEY the upgrade buttons report "payments not set up".
  stripe: {
    secretKey: (process.env.STRIPE_SECRET_KEY || "").trim(),
    webhookSecret: (process.env.STRIPE_WEBHOOK_SECRET || "").trim(),
    // Public key (pk_test_… / pk_live_…). Safe to show in the browser; hosted Checkout does not need it, but it is
    // exposed to the frontend for future Stripe.js use and checked against the secret key's mode.
    publishableKey: (process.env.STRIPE_PUBLISHABLE_KEY || "").trim(),
    // Optional: the Stripe price (price_…) of the main plan. Its amount, currency and interval are read from Stripe.
    priceId: (process.env.STRIPE_PRICE_ID || "").trim(),
  },
  // Where people subscribe when this server cannot take payments itself (the desktop app's local backend):
  // the website's address, opened in the browser. Set by the desktop app; empty on the website.
  billingUrl: (process.env.BILLING_URL || "").trim().replace(/\/+$/, ""),
  // Encrypts stored license keys so their owner can view them again. Falls back to JWT_SECRET.
  licenseSecret: (process.env.LICENSE_SECRET || process.env.JWT_SECRET || "").trim() || null,
  // Encrypts the passwords of saved database connections. Falls back to LICENSE_SECRET, then JWT_SECRET.
  // Changing it makes existing saved passwords unreadable (the connections stay; the password must be typed again).
  credentialsSecret: (process.env.CREDENTIALS_SECRET || process.env.LICENSE_SECRET || process.env.JWT_SECRET || "").trim() || null,
  // "Continue with Google": the OAuth 2.0 Web client ID from Google Cloud Console (…apps.googleusercontent.com).
  // Public value — the page reads it from /api/config, so the frontend needs no setting of its own. Several IDs may be
  // given, comma-separated (all are accepted as the token audience; the first is used for the button).
  google: {
    clientIds: (process.env.GOOGLE_CLIENT_ID || "")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean),
  },
  // Desktop app only: the local agent runs copies on this computer and sends everything else to the website API.
  agent: {
    remoteUrl: (process.env.AGENT_REMOTE_URL || "").trim().replace(/\/+$/, ""),
    deviceId: (process.env.DEVICE_ID || "").trim().toLowerCase(),
    deviceName: (process.env.DEVICE_NAME || "").trim().slice(0, 120),
  },
};

config.bindsToLoopback = LOOPBACK_BIND_HOSTS.has(config.host.toLowerCase());

module.exports = config;
