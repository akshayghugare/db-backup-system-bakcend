"use strict";

const { pool } = require("../db");

const startedAt = new Date();

/** Startup state: "starting" until the database is migrated and reachable, then "ready". */
const state = {
  status: "starting",
  message: "Connecting to the app database",
  attempts: 0,
  readyAt: null,
};

const markStarting = (message) => {
  state.status = "starting";
  state.message = message;
};

const markReady = () => {
  state.status = "ready";
  state.message = "OK";
  state.readyAt = new Date();
};

const isReady = () => state.status === "ready";

const withTimeout = (promise, ms) =>
  Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms).unref())]);

const pingDatabase = async () => {
  const begin = process.hrtime.bigint();
  try {
    await withTimeout(pool.query("SELECT 1"), 5000);
    return { ok: true, latency_ms: Number((process.hrtime.bigint() - begin) / 1_000_000n) };
  } catch (error) {
    return { ok: false, error: error.message };
  }
};

/** Body + status code for GET /api/health. 200 only when the server is ready and the database answers. */
const report = async () => {
  const database = isReady() ? await pingDatabase() : { ok: false, error: state.message };
  const healthy = isReady() && database.ok;
  return {
    statusCode: healthy ? 200 : 503,
    body: {
      success: healthy,
      status: healthy ? "ok" : state.status === "ready" ? "degraded" : "starting",
      message: healthy ? "Backend is running" : database.error || state.message,
      uptime_seconds: Math.round(process.uptime()),
      started_at: startedAt.toISOString(),
      ready_at: state.readyAt ? state.readyAt.toISOString() : null,
      startup_attempts: state.attempts,
      database,
      memory_mb: Math.round(process.memoryUsage().rss / 1024 / 1024),
      node: process.version,
      commit: process.env.RENDER_GIT_COMMIT ? process.env.RENDER_GIT_COMMIT.slice(0, 7) : null,
      timestamp: new Date().toISOString(),
    },
  };
};

module.exports = { isReady, markReady, markStarting, report, state };
