"use strict";

const { ENGINE_SPECS } = require("../engines/specs");
const historyService = require("../services/history.service");
const { AppError } = require("../errors");
const { sendJson, wrap } = require("../http");
const { validateJobId } = require("../validation");

const STATUSES = new Set(["PENDING", "IN_PROGRESS", "COMPLETED", "FAILED"]);

/**
 * Who sees what:
 *  - regular users: ONLY their own runs. `scope` and `user_id` are ignored (older clients still send scope=all),
 *    the filter is always the signed-in user's id, enforced here on the server.
 *  - admins: everyone's runs (scope=all, default) or only their own (scope=mine), optionally one user (user_id=…).
 */
const readQuery = (query, user) => {
  const isAdmin = user.role === "admin";
  const requestedScope = query.get("scope") || (isAdmin ? "all" : "mine");
  if (requestedScope !== "all" && requestedScope !== "mine") throw new AppError('scope must be "all" or "mine"', 422);
  const status = (query.get("status") || "").toUpperCase();
  if (status && !STATUSES.has(status)) throw new AppError("status must be PENDING, IN_PROGRESS, COMPLETED or FAILED", 422);
  const engine = (query.get("engine") || "").trim().toLowerCase();
  if (engine && !ENGINE_SPECS[engine]) throw new AppError("engine is not a supported database type", 422);
  const search = (query.get("search") || "").trim();
  if (search.length > 100) throw new AppError("search is too long", 422);
  const limit = Math.min(100, Math.max(1, Number.parseInt(query.get("limit") || "20", 10) || 20));
  const offset = Math.max(0, Number.parseInt(query.get("offset") || "0", 10) || 0);

  let scope = isAdmin ? requestedScope : "mine";
  let filterUserId = scope === "mine" ? user.id : null;
  const requestedUser = (query.get("user_id") || "").trim();
  if (isAdmin && requestedUser && scope === "all") {
    try {
      filterUserId = validateJobId(requestedUser);
    } catch {
      throw new AppError("user_id is not valid", 422);
    }
    scope = "user";
  }
  return { isAdmin, scope, filterUserId, status: status || null, engine: engine || null, search: search || null, limit, offset };
};

const listHistory = async (req, res) => {
  const { isAdmin, ...filters } = readQuery(req.query, req.user);
  const data = await historyService.list({ ...filters, includeUserSearch: isAdmin });
  const users = isAdmin ? await historyService.listRunUsers() : undefined;
  sendJson(res, 200, {
    success: true,
    data: {
      ...data,
      // Tells the page what it is showing, so it never offers "Everyone" to a regular user.
      viewer: { is_admin: isAdmin, scope: filters.scope, user_id: filters.scope === "user" ? filters.filterUserId : null },
      ...(users ? { users } : {}),
    },
  });
};

module.exports = { listHistory: wrap(listHistory) };
