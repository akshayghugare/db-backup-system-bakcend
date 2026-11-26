"use strict";

const adminService = require("../services/admin.service");
const { AppError } = require("../errors");
const { sendJson, wrap } = require("../http");
const { validateJobId } = require("../validation");

const STATUSES = new Set(["PENDING", "APPROVED", "REJECTED"]);

const listUsers = async (req, res) => {
  const status = (req.query.get("status") || "").toUpperCase();
  if (status && !STATUSES.has(status)) throw new AppError("status must be PENDING, APPROVED or REJECTED", 422);
  const data = await adminService.listUsers({ status: status || null });
  sendJson(res, 200, { success: true, data });
};

const userIdFrom = (req) => {
  try {
    return validateJobId(req.params.id);
  } catch {
    throw new AppError("User not found", 404);
  }
};

const approveUser = async (req, res) => {
  const user = await adminService.setApproval(req.user, userIdFrom(req), "APPROVED");
  sendJson(res, 200, { success: true, message: `${user.email} approved`, data: user });
};

const rejectUser = async (req, res) => {
  const user = await adminService.setApproval(req.user, userIdFrom(req), "REJECTED");
  sendJson(res, 200, { success: true, message: `${user.email} rejected`, data: user });
};

module.exports = {
  approveUser: wrap(approveUser),
  listUsers: wrap(listUsers),
  rejectUser: wrap(rejectUser),
};
