"use strict";

const { pool } = require("../db");
const { AppError } = require("../errors");

const COLUMNS = `u.id, u.name, u.email, u.role, u.approval_status, u.created_at, u.last_login_at, u.reviewed_at,
                 r.name AS reviewed_by_name, r.email AS reviewed_by_email`;

const toUser = (row) => ({
  id: row.id,
  name: row.name,
  email: row.email,
  role: row.role,
  approval_status: row.approval_status,
  created_at: row.created_at,
  last_login_at: row.last_login_at,
  reviewed_at: row.reviewed_at,
  reviewed_by: row.reviewed_by_email ? { name: row.reviewed_by_name, email: row.reviewed_by_email } : null,
});

const listUsers = async ({ status }) => {
  const values = [];
  let where = "";
  if (status) {
    values.push(status);
    where = `WHERE u.approval_status = $1`;
  }
  const { rows } = await pool.query(
    `SELECT ${COLUMNS}
       FROM users u LEFT JOIN users r ON r.id = u.reviewed_by
      ${where}
      ORDER BY CASE u.approval_status WHEN 'PENDING' THEN 0 WHEN 'REJECTED' THEN 1 ELSE 2 END, u.created_at DESC`,
    values
  );
  const counts = await pool.query(`SELECT approval_status, count(*)::int AS count FROM users GROUP BY approval_status`);
  return {
    users: rows.map(toUser),
    counts: Object.fromEntries(counts.rows.map((row) => [row.approval_status, row.count])),
  };
};

const setApproval = async (admin, userId, status) => {
  if (userId === admin.id) throw new AppError("You cannot change the approval of your own account.", 422);
  const target = await pool.query(`SELECT id, role FROM users WHERE id = $1`, [userId]);
  if (!target.rows[0]) throw new AppError("User not found", 404);
  if (target.rows[0].role === "admin") throw new AppError("Admin accounts cannot be approved or rejected.", 422);

  await pool.query(
    `UPDATE users SET approval_status = $2, reviewed_by = $3, reviewed_at = now() WHERE id = $1`,
    [userId, status, admin.id]
  );
  const { rows } = await pool.query(`SELECT ${COLUMNS} FROM users u LEFT JOIN users r ON r.id = u.reviewed_by WHERE u.id = $1`, [userId]);
  console.log(`[${new Date().toISOString()}] ${admin.email} set ${rows[0].email} to ${status}`);
  return toUser(rows[0]);
};

module.exports = { listUsers, setApproval };
