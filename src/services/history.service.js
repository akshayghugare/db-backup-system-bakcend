"use strict";

const crypto = require("node:crypto");

const { pool } = require("../db");

const STATUS_LABELS = {
  PENDING: "Processing",
  IN_PROGRESS: "In Progress",
  COMPLETED: "Completed",
  FAILED: "Failed",
};

const log = (message) => console.log(`[${new Date().toISOString()}] ${message}`);

const safely = async (label, work) => {
  try {
    await work();
  } catch (error) {
    log(`Could not ${label} in backup_restore_history: ${error.message}`);
  }
};

const createEntry = async (client, { jobId, user, body }) => {
  await client.query(
    `INSERT INTO backup_restore_history (
       id, job_id, user_id, user_name, user_email, status, mode, overwrite,
       source_host, source_port, source_database, source_ssl,
       destination_host, destination_port, destination_database, selected_tables
     ) VALUES ($1, $2, $3, $4, $5, 'PENDING', $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
    [
      crypto.randomUUID(),
      jobId,
      user.id,
      user.name,
      user.email,
      body.mode,
      body.overwrite_destination,
      body.from.DB_HOST,
      body.from.DB_PORT,
      body.from.DB_NAME,
      body.from.DB_SSL,
      body.to.DB_HOST,
      body.to.DB_PORT,
      body.to.DB_NAME,
      JSON.stringify(body.mode === "SELECTED" ? body.selected_tables.map((table) => `${table.schema}.${table.name}`) : []),
    ]
  );
};

const markStarted = (job) =>
  safely("mark a run as started", () =>
    pool.query(
      `UPDATE backup_restore_history SET status = 'IN_PROGRESS', started_at = $2, updated_at = now() WHERE job_id = $1`,
      [job.id, job.started_at]
    )
  );

const markFinished = (job) =>
  safely("record the outcome of a run", () => {
    const result = job.result;
    const started = job.started_at ? Date.parse(job.started_at) : null;
    const finished = job.finished_at ? Date.parse(job.finished_at) : Date.now();
    return pool.query(
      `UPDATE backup_restore_history
          SET status = $2,
              source_server_version = COALESCE($3, source_server_version),
              destination_server_version = COALESCE($4, destination_server_version),
              destination_was_empty = $5,
              destination_replaced_tables = $6,
              auto_included_tables = $7,
              tables_total = $8,
              tables_with_data = $9,
              rows_copied = $10,
              bytes_copied = $11,
              summary = $12,
              error_message = $13,
              finished_at = $14,
              duration_ms = $15,
              updated_at = now()
        WHERE job_id = $1`,
      [
        job.id,
        job.status,
        result?.source?.server_version ?? null,
        result?.destination?.server_version ?? null,
        result?.destination?.was_empty ?? null,
        result?.destination?.replaced_tables ?? null,
        JSON.stringify(result?.auto_included_tables ?? job.progress.auto_included ?? []),
        result?.copied?.tables ?? null,
        result?.data_tables ?? null,
        result?.copied?.rows ?? null,
        job.progress.bytes_copied ?? null,
        result?.copied ? JSON.stringify(result.copied) : null,
        job.error_message ?? null,
        job.finished_at ?? new Date(finished).toISOString(),
        started ? finished - started : null,
      ]
    );
  });

/** Marks the history entries of the given (dead) jobs as Failed. */
const markInterrupted = (message, jobIds) =>
  pool.query(
    `UPDATE backup_restore_history
        SET status = 'FAILED', error_message = $1, finished_at = now(),
            duration_ms = CASE WHEN started_at IS NULL THEN NULL ELSE (extract(epoch FROM now() - started_at) * 1000)::bigint END,
            updated_at = now()
      WHERE status IN ('PENDING', 'IN_PROGRESS') AND job_id = ANY($2::uuid[])`,
    [message, jobIds]
  );

const toEntry = (row) => ({
  id: row.id,
  job_id: row.job_id,
  status: row.status,
  status_label: STATUS_LABELS[row.status] ?? row.status,
  mode: row.mode,
  overwrite: row.overwrite,
  run_by: { id: row.user_id, name: row.user_name, email: row.user_email },
  backup_from: {
    host: row.source_host,
    port: row.source_port,
    database: row.source_database,
    ssl: row.source_ssl,
    server_version: row.source_server_version,
  },
  restore_to: {
    host: row.destination_host,
    port: row.destination_port,
    database: row.destination_database,
    server_version: row.destination_server_version,
    was_empty: row.destination_was_empty,
    replaced_tables: row.destination_replaced_tables,
  },
  selected_tables: row.selected_tables,
  auto_included_tables: row.auto_included_tables,
  tables_total: row.tables_total,
  tables_with_data: row.tables_with_data,
  rows_copied: row.rows_copied === null ? null : Number(row.rows_copied),
  bytes_copied: row.bytes_copied === null ? null : Number(row.bytes_copied),
  summary: row.summary,
  error_message: row.error_message,
  created_at: row.created_at,
  started_at: row.started_at,
  finished_at: row.finished_at,
  duration_ms: row.duration_ms === null ? null : Number(row.duration_ms),
});

const list = async ({ userId, scope, status, search, limit, offset }) => {
  const conditions = [];
  const values = [];
  if (scope === "mine") {
    values.push(userId);
    conditions.push(`user_id = $${values.length}`);
  }
  if (status) {
    values.push(status);
    conditions.push(`status = $${values.length}`);
  }
  if (search) {
    values.push(`%${search.replace(/[\\%_]/g, (char) => `\\${char}`)}%`);
    conditions.push(
      `(source_database ILIKE $${values.length} OR destination_database ILIKE $${values.length} OR source_host ILIKE $${values.length} OR user_email ILIKE $${values.length})`
    );
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const total = await pool.query(`SELECT count(*)::int AS count FROM backup_restore_history ${where}`, values);
  values.push(limit, offset);
  const { rows } = await pool.query(
    `SELECT * FROM backup_restore_history ${where} ORDER BY created_at DESC LIMIT $${values.length - 1} OFFSET $${values.length}`,
    values
  );
  return { total: total.rows[0].count, limit, offset, items: rows.map(toEntry) };
};

module.exports = { createEntry, list, markFinished, markInterrupted, markStarted };
