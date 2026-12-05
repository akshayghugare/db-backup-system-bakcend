"use strict";

/**
 * Operations run by the desktop app (website side).
 *
 * The desktop app copies databases on the user's own computer, but it never decides on its own whether a run is
 * allowed: before copying it asks this server, which checks the account (approved, not blocked), the plan,
 * the license activation of that computer and the free operations left — and records the run (counting a free
 * operation) in the same transaction. The app then sends progress heartbeats and the outcome. Database passwords
 * never leave the user's computer.
 *
 * Runs without a heartbeat for a few minutes are marked failed by the existing stale-job sweep.
 */

const crypto = require("node:crypto");

const { pool } = require("../db");
const { AppError } = require("../errors");
const entitlementService = require("./entitlement.service");
const historyService = require("./history.service");
const { emptyProgress, serialize } = require("./jobs.service");

const log = (text) => console.log(`[${new Date().toISOString()}] ${text}`);
const isPlainObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

const assertDesktop = (device) => {
  if (device?.platform !== "desktop" || !device.id) throw new AppError("Only the desktop app can report runs here. Update the desktop app.", 400);
};

/** Strips anything secret before it is stored (the app already removes passwords; this is a second guard). */
const withoutPasswords = (body) => ({
  ...body,
  from: { ...body.from, DB_PASSWORD: "" },
  to: { ...body.to, DB_PASSWORD: "" },
});

const createRun = async (user, rawBody, device) => {
  assertDesktop(device);
  const body = withoutPasswords(rawBody);
  await entitlementService.precheckRun(user, body, device);

  const job = {
    id: crypto.randomUUID(),
    engine: body.from.DB_ENGINE || "postgres",
    user_id: user.id,
    status: "PENDING",
    mode: body.mode,
    source_database: body.from.DB_NAME,
    destination_database: body.to.DB_NAME,
    overwrite: body.overwrite_destination,
    selected_tables: body.mode === "SELECTED" ? body.selected_tables.length : 0,
    progress: emptyProgress(body.from.DB_ENGINE),
    created_at: new Date().toISOString(),
  };
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    job.plan_tier = await entitlementService.reserveRun(client, user, body, device);
    await client.query(
      `INSERT INTO backup_jobs (id, user_id, status, mode, source_database, destination_database, overwrite, selected_tables, progress,
                                plan_tier, executor, device_id, engine)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'desktop', $11, $12)`,
      [job.id, user.id, job.status, job.mode, job.source_database, job.destination_database, job.overwrite, job.selected_tables,
        JSON.stringify(job.progress), job.plan_tier, device.id, job.engine]
    );
    await historyService.createEntry(client, { jobId: job.id, user, body });
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
  log(`Desktop run ${job.id} approved for ${user.email} on "${device.name}" (${job.plan_tier}): "${job.source_database}" → "${job.destination_database}"`);
  return serialize(job);
};

const loadOwnRun = async (user, id) => {
  const { rows } = await pool.query(`SELECT * FROM backup_jobs WHERE id = $1 AND user_id = $2 AND executor = 'desktop'`, [id, user.id]);
  if (!rows[0]) throw new AppError("Run not found", 404);
  if (!["PENDING", "IN_PROGRESS"].includes(rows[0].status)) throw new AppError("This run has already finished.", 409, "RUN_FINISHED");
  return rows[0];
};

const cleanProgress = (value, fallback) => {
  if (!isPlainObject(value)) return fallback;
  const text = JSON.stringify(value);
  return text.length > 20_000 ? fallback : value;
};

const validTime = (value) => (value && !Number.isNaN(Date.parse(value)) ? new Date(value).toISOString() : null);

/** Heartbeat + progress. The first one moves the run to "In Progress". */
const reportProgress = async (user, id, input) => {
  const row = await loadOwnRun(user, id);
  const startedAt = row.started_at ?? validTime(input?.started_at) ?? new Date().toISOString();
  await pool.query(
    `UPDATE backup_jobs SET status = 'IN_PROGRESS', progress = $2, started_at = $3, updated_at = now() WHERE id = $1`,
    [id, JSON.stringify(cleanProgress(input?.progress, row.progress)), startedAt]
  );
  if (row.status === "PENDING") await historyService.markStarted({ id, started_at: startedAt });
  return { ok: true };
};

/** Outcome of the run. COMPLETED keeps the free operation; FAILED gives it back. */
const finishRun = async (user, id, input) => {
  const row = await loadOwnRun(user, id);
  const status = input?.status;
  if (status !== "COMPLETED" && status !== "FAILED") throw new AppError('status must be "COMPLETED" or "FAILED"', 422);
  const progress = cleanProgress(input.progress, row.progress);
  const result = status === "COMPLETED" && isPlainObject(input.result) && JSON.stringify(input.result).length < 512_000 ? input.result : null;
  const errorMessage = status === "FAILED" ? String(input.error_message || "The backup & restore failed.").slice(0, 2000) : null;
  const errorStatus = status === "FAILED" ? Number(input.error_status) || 500 : null;
  const job = {
    id,
    status,
    progress,
    result,
    error_message: errorMessage,
    error_status: errorStatus,
    started_at: row.started_at ? new Date(row.started_at).toISOString() : validTime(input.started_at),
    finished_at: new Date().toISOString(),
  };
  await pool.query(
    `UPDATE backup_jobs SET status = $2, progress = $3, result = $4, error_message = $5, error_status = $6,
            started_at = coalesce(started_at, $7), finished_at = $8, updated_at = now() WHERE id = $1`,
    [id, status, JSON.stringify(progress), result ? JSON.stringify(result) : null, errorMessage, errorStatus, job.started_at, job.finished_at]
  );
  await historyService.markFinished(job);
  log(`Desktop run ${id} finished: ${status}`);
  return { ok: true };
};

module.exports = { createRun, finishRun, reportProgress };
