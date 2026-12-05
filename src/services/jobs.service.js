"use strict";

const crypto = require("node:crypto");

const { pool } = require("../db");
const engines = require("../engines");
const { ENGINE_SPECS } = require("../engines/specs");
const { AppError } = require("../errors");
const backupService = require("./backup.service");
const entitlementService = require("./entitlement.service");
const historyService = require("./history.service");

// PostgreSQL's steps (GET /api/config "steps", for older frontends). A job's own steps depend on its engine.
const STEPS = engines.stepsFor("postgres");
const CLEARING_STEP = "Clearing the destination database";
const STATUS_LABELS = {
  PENDING: "Processing",
  IN_PROGRESS: "In Progress",
  COMPLETED: "Completed",
  FAILED: "Failed",
};
const PERSIST_INTERVAL_MS = 2_000;
// Several backends (Render + every desktop app) can share one app database. A running job refreshes its
// updated_at every HEARTBEAT_MS; a job silent for longer than STALE_AFTER_MS belongs to a backend that died.
const HEARTBEAT_MS = 30_000;
const STALE_AFTER_MS = 3 * 60_000;
const SWEEP_INTERVAL_MS = 60_000;
const INTERRUPTED_MESSAGE =
  "The server stopped while this job was running. PostgreSQL rolled the Restore TO database back, so it was left exactly as it was. Run it again.";

const log = (message) => console.log(`[${new Date().toISOString()}] ${message}`);

let active = null;

const emptyProgress = (engine = "postgres") => ({
  current_step: null,
  step_index: -1,
  steps_total: engines.stepsFor(engine).length,
  message: "Waiting to start",
  current_table: null,
  current_table_estimated_rows: 0,
  tables_done: 0,
  tables_total: 0,
  bytes_copied: 0,
  rows_copied: 0,
  data_tables: null,
  auto_included: [],
});

const serialize = (job) => {
  const finished = job.finished_at ? new Date(job.finished_at).getTime() : null;
  const started = job.started_at ? new Date(job.started_at).getTime() : null;
  const engine = job.engine || "postgres";
  const active = job.status === "PENDING" || job.status === "IN_PROGRESS";
  return {
    id: job.id,
    engine,
    engine_label: ENGINE_SPECS[engine]?.label ?? engine,
    data_step: engines.dataStepFor(engine),
    // What a failed or cancelled run leaves in Restore TO: "transaction" | "staged" | "none" (see engines/specs.js).
    safety: ENGINE_SPECS[engine]?.safety ?? "transaction",
    // Running on this backend (so it can be cancelled here) and not already being cancelled.
    cancellable: active && Boolean(job.abort) && !job.abort.signal.aborted,
    cancel_requested: Boolean(job.abort?.signal.aborted),
    status: job.status,
    status_label: STATUS_LABELS[job.status] ?? job.status,
    mode: job.mode,
    source_database: job.source_database,
    destination_database: job.destination_database,
    overwrite: job.overwrite,
    selected_tables: job.selected_tables,
    progress: job.progress,
    result: job.result ?? null,
    error_message: job.error_message ?? null,
    error_status: job.error_status ?? null,
    created_at: job.created_at,
    started_at: job.started_at ?? null,
    finished_at: job.finished_at ?? null,
    updated_at: job.updated_at ?? null,
    duration_ms: started ? (finished ?? Date.now()) - started : 0,
    steps: engines.stepsFor(engine).filter((step) => job.overwrite || step !== CLEARING_STEP),
  };
};

/**
 * Saves the job's CURRENT state. Writes for one job are queued one after another: progress saves are
 * fire-and-forget, and two UPDATEs running at once on different pool connections could otherwise land
 * out of order — an older "IN_PROGRESS" write overwriting the final "COMPLETED", leaving the run stuck.
 * Each write reads the job when it actually runs, so the last write always holds the newest state.
 */
const persist = (job) => {
  job.persistChain = (job.persistChain ?? Promise.resolve()).then(() => writeJob(job));
  return job.persistChain;
};

const writeJob = async (job) => {
  job.updated_at = new Date().toISOString();
  job.lastPersist = Date.now();
  try {
    await pool.query(
      `UPDATE backup_jobs
          SET status = $2, progress = $3, result = $4, error_message = $5, error_status = $6,
              started_at = $7, finished_at = $8, updated_at = now()
        WHERE id = $1`,
      [
        job.id,
        job.status,
        JSON.stringify(job.progress),
        job.result ? JSON.stringify(job.result) : null,
        job.error_message ?? null,
        job.error_status ?? null,
        job.started_at ?? null,
        job.finished_at ?? null,
      ]
    );
  } catch (error) {
    log(`Could not save the status of job ${job.id}: ${error.message}`);
  }
};

const persistSoon = (job) => {
  if (job.persistTimer) return;
  const wait = Math.max(0, PERSIST_INTERVAL_MS - (Date.now() - (job.lastPersist || 0)));
  job.persistTimer = setTimeout(() => {
    job.persistTimer = null;
    void persist(job);
  }, wait);
  job.persistTimer.unref?.();
};

const persistNow = async (job) => {
  if (job.persistTimer) {
    clearTimeout(job.persistTimer);
    job.persistTimer = null;
  }
  await persist(job);
};

const execute = async (job, body, user) => {
  const progress = job.progress;
  const steps = engines.stepsFor(job.engine);
  const heartbeat = setInterval(() => void persist(job), HEARTBEAT_MS);
  heartbeat.unref?.();
  try {
    job.status = "IN_PROGRESS";
    job.started_at = new Date().toISOString();
    progress.message = "Starting";
    await persistNow(job);
    await historyService.markStarted(job);

    const result = await backupService.backupAndRestore(body, {
      actor: user.email,
      signal: job.abort.signal,
      onStep: (step) => {
        progress.current_step = step;
        progress.step_index = steps.indexOf(step);
        progress.message = step;
        void persistNow(job);
      },
      onProgress: (message) => {
        progress.message = message;
        persistSoon(job);
      },
      onTable: ({ table, index, total, estimated_rows }) => {
        progress.current_table = table;
        progress.current_table_estimated_rows = estimated_rows;
        progress.tables_done = index;
        progress.tables_total = total;
        persistSoon(job);
      },
      onBytes: (bytes) => {
        progress.bytes_copied += bytes;
        persistSoon(job);
      },
      onSelection: ({ data_tables, auto_included }) => {
        progress.data_tables = data_tables;
        progress.auto_included = auto_included;
        persistSoon(job);
      },
    });

    job.status = "COMPLETED";
    job.result = result;
    progress.rows_copied = result.copied.rows ?? 0;
    progress.current_table = null;
    progress.message = result.message;
  } catch (error) {
    job.status = "FAILED";
    job.error_message = error instanceof AppError ? error.message : "Backup & restore failed unexpectedly. Nothing was changed in the Restore TO database.";
    job.error_status = error instanceof AppError ? error.statusCode : 500;
    progress.message = "Failed";
    if (!(error instanceof AppError)) log(`Job ${job.id} crashed: ${error?.stack || error}`);
  } finally {
    clearInterval(heartbeat);
    job.finished_at = new Date().toISOString();
    await persistNow(job);
    await historyService.markFinished(job);
    if (active === job) active = null;
    log(`Job ${job.id} finished: ${job.status}`);
  }
};

const createJob = async (user, body) => {
  if (active) {
    throw new AppError(
      active.user_id === user.id
        ? "You already have a backup & restore running. Wait for it to finish."
        : `Another backup & restore (started by ${active.user_email}) is running. Wait for it to finish.`,
      409
    );
  }
  // Free-plan limits and Premium-only features (fails fast, before connecting to both databases).
  await entitlementService.precheckRun(user, body);
  await backupService.assertRunnable(body);
  if (active || backupService.isRunning()) {
    throw new AppError("A backup & restore is already running. Wait for it to finish.", 409);
  }

  const job = {
    id: crypto.randomUUID(),
    engine: body.from.DB_ENGINE || "postgres",
    abort: new AbortController(),
    user_id: user.id,
    user_email: user.email,
    status: "PENDING",
    mode: body.mode,
    source_database: body.from.DB_NAME,
    destination_database: body.to.DB_NAME,
    overwrite: body.overwrite_destination,
    selected_tables: body.mode === "SELECTED" ? body.selected_tables.length : 0,
    progress: emptyProgress(body.from.DB_ENGINE),
    created_at: new Date().toISOString(),
  };
  active = job;
  const client = await pool.connect().catch((error) => {
    active = null;
    throw error;
  });
  try {
    await client.query("BEGIN");
    // Authoritative check under a per-user lock, in the same transaction that records the run.
    const planTier = await entitlementService.reserveRun(client, user, body);
    await client.query(
      `INSERT INTO backup_jobs (id, user_id, status, mode, source_database, destination_database, overwrite, selected_tables, progress, plan_tier, engine)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [job.id, job.user_id, job.status, job.mode, job.source_database, job.destination_database, job.overwrite, job.selected_tables, JSON.stringify(job.progress), planTier, job.engine]
    );
    await historyService.createEntry(client, { jobId: job.id, user, body });
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    active = null;
    throw error;
  } finally {
    client.release();
  }

  log(`Job ${job.id} queued by ${user.email}: "${job.source_database}" → "${job.destination_database}"`);
  setImmediate(() => {
    execute(job, body, user).catch((error) => log(`Job ${job.id} runner error: ${error?.stack || error}`));
  });
  return serialize(job);
};

const fromRow = (row) => ({ ...row, progress: row.progress ?? emptyProgress(row.engine) });

const getJob = async (user, id) => {
  if (active && active.id === id && active.user_id === user.id) return serialize(active);
  const { rows } = await pool.query(`SELECT * FROM backup_jobs WHERE id = $1 AND user_id = $2`, [id, user.id]);
  if (!rows[0]) throw new AppError("Job not found", 404);
  return serialize(fromRow(rows[0]));
};

const listJobs = async (user, limit = 20) => {
  const { rows } = await pool.query(
    `SELECT id, user_id, engine, status, mode, source_database, destination_database, overwrite, selected_tables,
            progress, error_message, error_status, created_at, started_at, finished_at, updated_at,
            CASE WHEN result IS NULL THEN NULL
                 ELSE jsonb_build_object('message', result->'message', 'copied', result->'copied', 'duration_ms', result->'duration_ms') END AS result
       FROM backup_jobs WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2`,
    [user.id, limit]
  );
  return rows.map((row) => (active && active.id === row.id ? serialize(active) : serialize(fromRow(row))));
};

/**
 * Cancels the user's running job: the engine stops at the next safe point and rolls back / removes its temporary copy
 * (what that means for Restore TO depends on the engine — the final message says it). The job ends as Failed ("Cancelled").
 */
const cancelJob = async (user, id) => {
  if (!active || active.id !== id || active.user_id !== user.id) {
    const { rows } = await pool.query(`SELECT status FROM backup_jobs WHERE id = $1 AND user_id = $2`, [id, user.id]);
    if (!rows[0]) throw new AppError("Job not found", 404);
    throw new AppError(
      rows[0].status === "PENDING" || rows[0].status === "IN_PROGRESS"
        ? "This run is not running on this server, so it cannot be cancelled here."
        : "This run has already finished.",
      409
    );
  }
  if (!active.abort.signal.aborted) {
    log(`Job ${id} cancelled by ${user.email}`);
    active.abort.abort();
    active.progress.message = "Cancelling — stopping safely…";
    persistSoon(active);
  }
  return serialize(active);
};

const getActive = (user) => {
  if (!active) return { job: null, busy: false };
  if (active.user_id === user.id) return { job: serialize(active), busy: true };
  return { job: null, busy: true, busy_by: active.user_email };
};

/**
 * Marks jobs whose backend died as Failed. Only jobs with no heartbeat for STALE_AFTER_MS are touched,
 * so a job still running on another computer (desktop app) or on Render is never interrupted.
 */
const recoverInterrupted = async () => {
  const { rows } = await pool.query(
    `UPDATE backup_jobs
        SET status = 'FAILED', error_message = $1, error_status = 500, finished_at = now(), updated_at = now()
      WHERE status IN ('PENDING', 'IN_PROGRESS')
        AND updated_at < now() - make_interval(secs => $2)
        AND ($3::uuid IS NULL OR id <> $3::uuid)
      RETURNING id`,
    [INTERRUPTED_MESSAGE, STALE_AFTER_MS / 1000, active?.id ?? null]
  );
  if (rows.length > 0) {
    log(`Marked ${rows.length} interrupted job(s) as Failed.`);
    await historyService.markInterrupted(INTERRUPTED_MESSAGE, rows.map((row) => row.id));
  }
};

let sweepTimer = null;
/** Re-checks for dead jobs every minute, so one left behind by a crashed backend does not stay "running" forever. */
const startStaleSweep = () => {
  if (sweepTimer) return;
  sweepTimer = setInterval(() => {
    recoverInterrupted().catch((error) => log(`Could not check for interrupted jobs: ${error.message}`));
  }, SWEEP_INTERVAL_MS);
  sweepTimer.unref?.();
};

const stopActive = async () => {
  if (!active) return;
  const job = active;
  job.status = "FAILED";
  job.error_message = INTERRUPTED_MESSAGE;
  job.error_status = 500;
  job.finished_at = new Date().toISOString();
  await persistNow(job);
  await historyService.markFinished(job);
};

module.exports = { STEPS, cancelJob, createJob, emptyProgress, getActive, getJob, listJobs, recoverInterrupted, serialize, startStaleSweep, stopActive };
