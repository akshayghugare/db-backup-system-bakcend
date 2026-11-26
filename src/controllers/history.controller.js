"use strict";

const historyService = require("../services/history.service");
const { AppError } = require("../errors");
const { sendJson, wrap } = require("../http");

const STATUSES = new Set(["PENDING", "IN_PROGRESS", "COMPLETED", "FAILED"]);

const readQuery = (query) => {
  const scope = query.get("scope") || "all";
  if (scope !== "all" && scope !== "mine") throw new AppError('scope must be "all" or "mine"', 422);
  const status = (query.get("status") || "").toUpperCase();
  if (status && !STATUSES.has(status)) throw new AppError("status must be PENDING, IN_PROGRESS, COMPLETED or FAILED", 422);
  const search = (query.get("search") || "").trim();
  if (search.length > 100) throw new AppError("search is too long", 422);
  const limit = Math.min(100, Math.max(1, Number.parseInt(query.get("limit") || "20", 10) || 20));
  const offset = Math.max(0, Number.parseInt(query.get("offset") || "0", 10) || 0);
  return { scope, status: status || null, search: search || null, limit, offset };
};

const listHistory = async (req, res) => {
  const filters = readQuery(req.query);
  const data = await historyService.list({ userId: req.user.id, ...filters });
  sendJson(res, 200, { success: true, data });
};

module.exports = { listHistory: wrap(listHistory) };
