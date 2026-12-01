"use strict";

const { pool } = require("../db");
const { AppError } = require("../errors");
const { getSettings } = require("./settings.service");

// Free runs used since the user's free-use counter started (see entitlement.service).
const FREE_USED_SQL = `(SELECT count(*)::int FROM backup_jobs j
                         WHERE j.user_id = u.id AND j.plan_tier = 'free' AND j.status IN ('PENDING', 'IN_PROGRESS', 'COMPLETED')
                           AND j.created_at >= coalesce(u.free_uses_reset_at, u.created_at))`;
const PREMIUM_SUB_SQL = `s.status IN ('active', 'trialing', 'past_due') AND (s.current_period_end IS NULL OR s.current_period_end > now() - interval '3 days')`;

const COLUMNS = `u.id, u.name, u.email, u.role, u.approval_status, u.created_at, u.last_login_at, u.reviewed_at,
                 r.name AS reviewed_by_name, r.email AS reviewed_by_email,
                 u.blocked_at, u.blocked_reason, u.bonus_free_uses, u.comp_premium_until, u.free_limit_reached_at,
                 ${FREE_USED_SQL} AS free_used,
                 (SELECT count(*)::int FROM backup_jobs j WHERE j.user_id = u.id AND j.status = 'COMPLETED') AS runs_total,
                 (SELECT coalesce(sum(p.amount_minor), 0)::int FROM payments p WHERE p.user_id = u.id AND p.status = 'paid') AS paid_minor,
                 sub.id AS sub_id, sub.status AS sub_status, sub.plan_name AS sub_plan_name, sub.current_period_end AS sub_period_end,
                 sub.cancel_at_period_end AS sub_cancel_at_period_end, sub.stripe_subscription_id AS sub_stripe_id,
                 lic.id AS lic_id, lic.key_last4 AS lic_last4, lic.status AS lic_status, lic.revoked_reason AS lic_revoked_reason,
                 (SELECT count(*)::int FROM license_activations a WHERE a.license_id = lic.id AND a.deactivated_at IS NULL AND a.platform = 'desktop') AS lic_desktops,
                 u.free_plan_activated_at,
                 (SELECT m.is_active FROM master_access_keys m WHERE m.id = u.master_key_id) AS master_active`;
const FROM = `FROM users u
              LEFT JOIN users r ON r.id = u.reviewed_by
              LEFT JOIN LATERAL (
                SELECT s.* FROM subscriptions s WHERE s.user_id = u.id
                 ORDER BY (s.status IN ('active', 'trialing', 'past_due')) DESC, s.created_at DESC LIMIT 1
              ) sub ON true
              LEFT JOIN LATERAL (
                SELECT l.* FROM licenses l WHERE l.user_id = u.id ORDER BY (l.status = 'active') DESC, l.created_at DESC LIMIT 1
              ) lic ON true`;

const toUser = (row, settings) => {
  const now = Date.now();
  const compActive = row.comp_premium_until && new Date(row.comp_premium_until).getTime() > now;
  const subPremium =
    row.sub_status &&
    ["active", "trialing", "past_due"].includes(row.sub_status) &&
    (!row.sub_period_end || new Date(row.sub_period_end).getTime() + 3 * 86_400_000 > now);
  const master = Boolean(row.master_active);
  const tier = row.role === "admin" ? "admin" : master || subPremium || compActive ? "premium" : "free";
  const total = settings.free_uses_limit + (row.bonus_free_uses ?? 0);
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    role: row.role,
    approval_status: row.approval_status,
    created_at: row.created_at,
    last_login_at: row.last_login_at,
    reviewed_at: row.reviewed_at,
    reviewed_by: row.reviewed_by_email ? { name: row.reviewed_by_name, email: row.reviewed_by_email } : null,
    blocked: Boolean(row.blocked_at),
    blocked_at: row.blocked_at,
    blocked_reason: row.blocked_reason,
    plan: {
      tier,
      source: tier === "admin" ? "admin" : master ? "master" : subPremium ? "subscription" : compActive ? "complimentary" : null,
      comp_premium_until: compActive ? row.comp_premium_until : null,
      subscription: row.sub_id
        ? {
            id: row.sub_id,
            status: row.sub_status,
            plan_name: row.sub_plan_name,
            current_period_end: row.sub_period_end,
            cancel_at_period_end: row.sub_cancel_at_period_end,
          }
        : null,
    },
    free_uses: { used: row.free_used, bonus: row.bonus_free_uses ?? 0, total, left: Math.max(0, total - row.free_used) },
    free_limit_reached_at: row.free_limit_reached_at,
    free_plan_active: Boolean(row.free_plan_activated_at),
    license: row.lic_id
      ? {
          id: row.lic_id,
          last4: row.lic_last4,
          state: row.lic_status === "revoked" ? "revoked" : subPremium ? "active" : "expired",
          revoked_reason: row.lic_revoked_reason,
          desktops: row.lic_desktops,
        }
      : null,
    runs_total: row.runs_total,
    total_paid: row.paid_minor / 100,
  };
};

const SEGMENTS = {
  blocked: "u.blocked_at IS NOT NULL",
  premium: `(u.comp_premium_until > now() OR EXISTS (SELECT 1 FROM subscriptions s WHERE s.user_id = u.id AND ${PREMIUM_SUB_SQL}))`,
  free: `u.role <> 'admin' AND NOT (coalesce(u.comp_premium_until > now(), false) OR EXISTS (SELECT 1 FROM subscriptions s WHERE s.user_id = u.id AND ${PREMIUM_SUB_SQL}))`,
  expired: `EXISTS (SELECT 1 FROM subscriptions s WHERE s.user_id = u.id) AND NOT EXISTS (SELECT 1 FROM subscriptions s WHERE s.user_id = u.id AND ${PREMIUM_SUB_SQL})`,
};

const listUsers = async ({ status, segment = null, search = "" }) => {
  const settings = await getSettings();
  const values = [];
  const where = [];
  if (status) {
    values.push(status);
    where.push(`u.approval_status = $${values.length}`);
  }
  if (segment && SEGMENTS[segment]) where.push(SEGMENTS[segment]);
  if (search) {
    values.push(`%${search.replace(/[%_\\]/g, "\\$&")}%`);
    where.push(`(u.name ILIKE $${values.length} OR u.email ILIKE $${values.length})`);
  }
  const { rows } = await pool.query(
    `SELECT ${COLUMNS} ${FROM}
      ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY CASE u.approval_status WHEN 'PENDING' THEN 0 WHEN 'REJECTED' THEN 1 ELSE 2 END, u.created_at DESC`,
    values
  );
  const counts = await pool.query(`SELECT approval_status, count(*)::int AS count FROM users GROUP BY approval_status`);
  const blocked = await pool.query(`SELECT count(*)::int AS count FROM users WHERE blocked_at IS NOT NULL`);
  return {
    users: rows.map((row) => toUser(row, settings)),
    counts: { ...Object.fromEntries(counts.rows.map((row) => [row.approval_status, row.count])), BLOCKED: blocked.rows[0].count },
  };
};

const getUser = async (userId) => {
  const settings = await getSettings();
  const { rows } = await pool.query(`SELECT ${COLUMNS} ${FROM} WHERE u.id = $1`, [userId]);
  if (!rows[0]) throw new AppError("User not found", 404);
  return toUser(rows[0], settings);
};

/** Loads the target of an admin action; admins (including yourself) cannot be changed this way. */
const targetUser = async (admin, userId, what) => {
  if (userId === admin.id) throw new AppError(`You cannot ${what} your own account.`, 422);
  const { rows } = await pool.query(`SELECT id, role, email FROM users WHERE id = $1`, [userId]);
  if (!rows[0]) throw new AppError("User not found", 404);
  if (rows[0].role === "admin") throw new AppError(`Admin accounts cannot be ${what === "block" ? "blocked" : "changed this way"}.`, 422);
  return rows[0];
};

const logAction = (admin, text) => console.log(`[${new Date().toISOString()}] ${admin.email} ${text}`);

const setApproval = async (admin, userId, status) => {
  if (userId === admin.id) throw new AppError("You cannot change the approval of your own account.", 422);
  const target = await pool.query(`SELECT id, role FROM users WHERE id = $1`, [userId]);
  if (!target.rows[0]) throw new AppError("User not found", 404);
  if (target.rows[0].role === "admin") throw new AppError("Admin accounts cannot be approved or rejected.", 422);

  await pool.query(
    `UPDATE users SET approval_status = $2, reviewed_by = $3, reviewed_at = now() WHERE id = $1`,
    [userId, status, admin.id]
  );
  const user = await getUser(userId);
  logAction(admin, `set ${user.email} to ${status}`);
  return user;
};

/** Blocked users cannot sign in or use the website, the desktop app or the API (checked on every request). */
const setBlocked = async (admin, userId, blocked, reason) => {
  const target = await targetUser(admin, userId, "block");
  const text = typeof reason === "string" ? reason.trim().slice(0, 500) : "";
  await pool.query(
    blocked
      ? `UPDATE users SET blocked_at = now(), blocked_reason = $2, blocked_by = $3 WHERE id = $1`
      : `UPDATE users SET blocked_at = NULL, blocked_reason = NULL, blocked_by = NULL WHERE id = $1`,
    blocked ? [userId, text || null, admin.id] : [userId]
  );
  logAction(admin, `${blocked ? "blocked" : "unblocked"} ${target.email}${text ? ` (${text})` : ""}`);
  return getUser(userId);
};

/** reset: start the free-use counter again from now. bonus: add (or remove, if negative) extra free runs. */
const changeFreeUses = async (admin, userId, { action, amount }) => {
  const target = await targetUser(admin, userId, "change");
  if (action === "reset") {
    // free_limit_reached_at is kept: it records that the user once hit the limit (conversion analytics).
    await pool.query(`UPDATE users SET free_uses_reset_at = now() WHERE id = $1`, [userId]);
    logAction(admin, `reset the free runs of ${target.email}`);
  } else if (action === "bonus") {
    const count = Number(amount);
    if (!Number.isInteger(count) || count < -100 || count > 100 || count === 0) throw new AppError("Bonus runs must be a whole number from -100 to 100.", 422);
    await pool.query(`UPDATE users SET bonus_free_uses = GREATEST(0, bonus_free_uses + $2) WHERE id = $1`, [userId, count]);
    logAction(admin, `gave ${target.email} ${count} bonus free run(s)`);
  } else {
    throw new AppError('action must be "reset" or "bonus".', 422);
  }
  return getUser(userId);
};

/** Complimentary premium (no payment) for a number of days; 0 removes it. */
const setComplimentary = async (admin, userId, days) => {
  const target = await targetUser(admin, userId, "change");
  const count = Number(days);
  if (!Number.isInteger(count) || count < 0 || count > 3650) throw new AppError("Days must be a whole number from 0 to 3650.", 422);
  await pool.query(`UPDATE users SET comp_premium_until = CASE WHEN $2 = 0 THEN NULL ELSE now() + make_interval(days => $2) END WHERE id = $1`, [
    userId,
    count,
  ]);
  logAction(admin, count ? `gave ${target.email} ${count} day(s) of complimentary premium` : `removed complimentary premium from ${target.email}`);
  return getUser(userId);
};

module.exports = { changeFreeUses, getUser, listUsers, setApproval, setBlocked, setComplimentary };
