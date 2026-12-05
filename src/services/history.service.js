"use strict";

const crypto = require("node:crypto");

const { pool } = require("../db");
const { ENGINE_SPECS } = require("../engines/specs");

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
       destination_host, destination_port, destination_database, selected_tables, engine
     ) VALUES ($1, $2, $3, $4, $5, 'PENDING', $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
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
      body.from.DB_ENGINE || "postgres",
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
  engine: row.engine || "postgres",
  engine_label: ENGINE_SPECS[row.engine || "postgres"]?.label ?? row.engine,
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

/**
 * filterUserId: only this user's runs (always set for regular users — see history.controller.js); null = everyone (admins).
 * includeUserSearch: the search also matches who ran it (admins only; a user only sees their own runs anyway).
 */
const list = async ({ filterUserId, status, engine, search, limit, offset, includeUserSearch = false }) => {
  const conditions = [];
  const values = [];
  if (engine) {
    values.push(engine);
    conditions.push(`engine = $${values.length}`);
  }
  if (filterUserId) {
    values.push(filterUserId);
    conditions.push(`user_id = $${values.length}`);
  }
  if (status) {
    values.push(status);
    conditions.push(`status = $${values.length}`);
  }
  if (search) {
    values.push(`%${search.replace(/[\\%_]/g, (char) => `\\${char}`)}%`);
    const n = values.length;
    const columns = ["source_database", "destination_database", "source_host", "destination_host"];
    if (includeUserSearch) columns.push("user_email", "user_name");
    conditions.push(`(${columns.map((column) => `${column} ILIKE $${n}`).join(" OR ")})`);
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

/** Admins only: everyone who has run an operation, with their run count (for the "Run by" filter). */
const listRunUsers = async () => {
  const { rows } = await pool.query(
    `SELECT h.user_id AS id,
            COALESCE(u.name, max(h.user_name)) AS name,
            COALESCE(u.email, max(h.user_email)) AS email,
            count(*)::int AS runs,
            max(h.created_at) AS last_run_at
       FROM backup_restore_history h
       LEFT JOIN users u ON u.id = h.user_id
      WHERE h.user_id IS NOT NULL
      GROUP BY h.user_id, u.name, u.email
      ORDER BY max(h.created_at) DESC
      LIMIT 500`
  );
  return rows;
};

module.exports = { createEntry, list, listRunUsers, markFinished, markInterrupted, markStarted };
