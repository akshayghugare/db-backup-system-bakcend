"use strict";

/**
 * Desktop agent: runs one backup & restore at a time ON THIS COMPUTER (so "Restore TO localhost" works), but only
 * after the website has approved and recorded it (plan, license, free operations — see agent-runs.service on the
 * website). Progress is kept in memory for the window and sent to the website as heartbeats; the outcome is
 * reported at the end. Database passwords are used only here and never sent anywhere.
 */

const engines = require("../engines");
const { AppError } = require("../errors");
const backupService = require("../services/backup.service");
const { emptyProgress, serialize } = require("../services/jobs.service");
const { remoteJson } = require("./remote");

const REPORT_INTERVAL_MS = 2_000;
const HEARTBEAT_MS = 30_000;
const KEEP_FINISHED_MS = 30 * 60_000;
const log = (text) => console.log(`[${new Date().toISOString()}] ${text}`);

let active = null;
const finished = new Map(); // id → job, so the window can still read a run that just ended

const withoutPasswords = (body) => ({ ...body, from: { ...body.from, DB_PASSWORD: "" }, to: { ...body.to, DB_PASSWORD: "" } });

const report = async (job) => {
  job.lastReport = Date.now();
  try {
    await remoteJson("POST", `/api/agent/runs/${job.id}/progress`, {
      token: job.token,
      body: { progress: job.progress, started_at: job.started_at },
      timeoutMs: 15_000,
    });
  } catch (error) {
    log(`Could not send progress of run ${job.id}: ${error.message}`);
  }
};

const reportSoon = (job) => {
  if (job.reportTimer) return;
  const wait = Math.max(0, REPORT_INTERVAL_MS - (Date.now() - (job.lastReport || 0)));
  job.reportTimer = setTimeout(() => {
    job.reportTimer = null;
    void report(job);
  }, wait);
  job.reportTimer.unref?.();
};

const reportFinish = async (job) => {
  const body = {
    status: job.status,
    progress: job.progress,
    started_at: job.started_at,
    ...(job.status === "COMPLETED" ? { result: job.result } : { error_message: job.error_message, error_status: job.error_status }),
  };
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    try {
      await remoteJson("POST", `/api/agent/runs/${job.id}/finish`, { token: job.token, body, timeoutMs: 30_000 });
      return;
    } catch (error) {
      if (error.statusCode && error.statusCode < 500 && error.statusCode !== 429) {
        log(`The server refused the outcome of run ${job.id}: ${error.message}`);
        return;
      }
      log(`Could not report the outcome of run ${job.id} (attempt ${attempt}): ${error.message}`);
      await new Promise((resolve) => setTimeout(resolve, attempt * 3_000));
    }
  }
};

const execute = async (job, body, user) => {
  const progress = job.progress;
  const steps = engines.stepsFor(job.engine);
  const heartbeat = setInterval(() => void report(job), HEARTBEAT_MS);
  heartbeat.unref?.();
  try {
    job.status = "IN_PROGRESS";
    job.started_at = new Date().toISOString();
    progress.message = "Starting";
    await report(job);

    const result = await backupService.backupAndRestore(body, {
      actor: user.email,
      signal: job.abort.signal,
      onStep: (step) => {
        progress.current_step = step;
        progress.step_index = steps.indexOf(step);
        progress.message = step;
        reportSoon(job);
      },
      onProgress: (message) => {
        progress.message = message;
        reportSoon(job);
      },
      onTable: ({ table, index, total, estimated_rows }) => {
        progress.current_table = table;
        progress.current_table_estimated_rows = estimated_rows;
        progress.tables_done = index;
        progress.tables_total = total;
        reportSoon(job);
      },
      onBytes: (bytes) => {
        progress.bytes_copied += bytes;
        reportSoon(job);
      },
      onSelection: ({ data_tables, auto_included }) => {
        progress.data_tables = data_tables;
        progress.auto_included = auto_included;
        reportSoon(job);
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
    if (!(error instanceof AppError)) log(`Run ${job.id} crashed: ${error?.stack || error}`);
  } finally {
    clearInterval(heartbeat);
    if (job.reportTimer) clearTimeout(job.reportTimer);
    job.finished_at = new Date().toISOString();
    job.updated_at = job.finished_at;
    await reportFinish(job);
    if (active === job) active = null;
    finished.set(job.id, job);
    setTimeout(() => finished.delete(job.id), KEEP_FINISHED_MS).unref?.();
    log(`Run ${job.id} finished: ${job.status}`);
  }
};

/** Start an operation: local checks, then the website's approval, then the copy on this computer. */
const createJob = async (user, body, token) => {
  if (active) throw new AppError("A backup & restore is already running in this app. Wait for it to finish.", 409);
  await backupService.assertRunnable(body);
  if (active || backupService.isRunning()) throw new AppError("A backup & restore is already running. Wait for it to finish.", 409);

  // The website decides: account, plan, license on this computer, free operations left. It records the run.
  const { data: approved } = await remoteJson("POST", "/api/agent/runs", { token, body: withoutPasswords(body) });

  const job = {
    id: approved.id,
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
    token,
  };
  active = job;
  log(`Run ${job.id} approved by the server for ${user.email}: "${job.source_database}" → "${job.destination_database}"`);
  setImmediate(() => {
    execute(job, body, user).catch((error) => log(`Run ${job.id} runner error: ${error?.stack || error}`));
  });
  return serialize(job);
};

/** A run of this user known to this app (running or just finished), or null. */
const findJob = (user, id) => {
  const job = active?.id === id ? active : finished.get(id);
  return job && job.user_id === user.id ? serialize(job) : null;
};

/** Cancels the user's run on this computer (see jobs.service cancelJob). */
const cancelJob = (user, id) => {
  const job = active?.id === id ? active : finished.get(id);
  if (!job || job.user_id !== user.id) return null;
  if (job !== active) throw new AppError("This run has already finished.", 409);
  if (!job.abort.signal.aborted) {
    log(`Run ${id} cancelled by ${user.email}`);
    job.abort.abort();
    job.progress.message = "Cancelling — stopping safely…";
    reportSoon(job);
  }
  return serialize(job);
};

const getActive = (user) => {
  if (!active) return { job: null, busy: false };
  if (active.user_id === user.id) return { job: serialize(active), busy: true };
  return { job: null, busy: true, busy_by: active.user_email };
};

/** App closing while a run is going: tell the server it failed (PostgreSQL rolls the copy back). */
const stopActive = async () => {
  if (!active) return;
  const job = active;
  job.abort.abort();
  job.status = "FAILED";
  job.error_message = "The desktop app was closed while this run was going, so it was stopped.";
  job.error_status = 500;
  await reportFinish(job);
};

module.exports = { cancelJob, createJob, findJob, getActive, stopActive };
