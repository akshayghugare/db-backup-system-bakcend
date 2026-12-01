"use strict";

const adminService = require("../services/admin.service");
const adminBillingService = require("../services/admin-billing.service");
const billingService = require("../services/billing.service");
const licenseService = require("../services/license.service");
const settingsService = require("../services/settings.service");
const { AppError } = require("../errors");
const { readJsonBody, sendJson, wrap } = require("../http");
const { validateJobId } = require("../validation");

const STATUSES = new Set(["PENDING", "APPROVED", "REJECTED"]);
const SEGMENTS = new Set(["blocked", "premium", "free", "expired"]);

const listUsers = async (req, res) => {
  const status = (req.query.get("status") || "").toUpperCase();
  if (status && !STATUSES.has(status)) throw new AppError("status must be PENDING, APPROVED or REJECTED", 422);
  const segment = (req.query.get("segment") || "").toLowerCase();
  if (segment && !SEGMENTS.has(segment)) throw new AppError("segment must be blocked, premium, free or expired", 422);
  const search = (req.query.get("q") || "").trim().slice(0, 100);
  const data = await adminService.listUsers({ status: status || null, segment: segment || null, search });
  sendJson(res, 200, { success: true, data });
};

const idFrom = (req, what = "User") => {
  try {
    return validateJobId(req.params.id);
  } catch {
    throw new AppError(`${what} not found`, 404);
  }
};
const userIdFrom = (req) => idFrom(req, "User");

const approveUser = async (req, res) => {
  const user = await adminService.setApproval(req.user, userIdFrom(req), "APPROVED");
  sendJson(res, 200, { success: true, message: `${user.email} approved`, data: user });
};

const rejectUser = async (req, res) => {
  const user = await adminService.setApproval(req.user, userIdFrom(req), "REJECTED");
  sendJson(res, 200, { success: true, message: `${user.email} rejected`, data: user });
};

const blockUser = async (req, res) => {
  const body = await readJsonBody(req).catch(() => ({}));
  const user = await adminService.setBlocked(req.user, userIdFrom(req), true, body?.reason);
  sendJson(res, 200, { success: true, message: `${user.email} blocked`, data: user });
};

const unblockUser = async (req, res) => {
  const user = await adminService.setBlocked(req.user, userIdFrom(req), false);
  sendJson(res, 200, { success: true, message: `${user.email} unblocked`, data: user });
};

const freeUses = async (req, res) => {
  const body = await readJsonBody(req);
  const user = await adminService.changeFreeUses(req.user, userIdFrom(req), { action: body?.action, amount: body?.amount });
  sendJson(res, 200, { success: true, message: `Free runs updated for ${user.email}`, data: user });
};

const complimentary = async (req, res) => {
  const body = await readJsonBody(req);
  const user = await adminService.setComplimentary(req.user, userIdFrom(req), body?.days);
  sendJson(res, 200, { success: true, message: `Premium updated for ${user.email}`, data: user });
};

const overview = async (_req, res) => sendJson(res, 200, { success: true, data: await adminBillingService.overview() });

const getSettings = async (_req, res) =>
  sendJson(res, 200, { success: true, data: { settings: await settingsService.getSettings(), features: settingsService.FEATURES } });

const updateSettings = async (req, res) => {
  const settings = await settingsService.updateSettings(req.user, await readJsonBody(req));
  sendJson(res, 200, { success: true, message: "Settings saved", data: { settings, features: settingsService.FEATURES } });
};

const listPlans = async (_req, res) => sendJson(res, 200, { success: true, data: await billingService.listPlans({ activeOnly: false }) });

const createPlan = async (req, res) => {
  const plan = await adminBillingService.createPlan(req.user, await readJsonBody(req));
  sendJson(res, 201, { success: true, message: "Plan created", data: plan });
};

const updatePlan = async (req, res) => {
  const plan = await adminBillingService.updatePlan(req.user, idFrom(req, "Plan"), await readJsonBody(req));
  sendJson(res, 200, { success: true, message: "Plan saved", data: plan });
};

const listSubscriptions = async (req, res) =>
  sendJson(res, 200, { success: true, data: await adminBillingService.listSubscriptions({ filter: req.query.get("filter") || "" }) });

const cancelSubscription = async (req, res) => {
  const body = await readJsonBody(req).catch(() => ({}));
  const subscription = await adminBillingService.cancelSubscription(req.user, idFrom(req, "Subscription"), { atPeriodEnd: body?.at_period_end !== false });
  sendJson(res, 200, { success: true, message: "Subscription cancelled", data: subscription });
};

const listPayments = async (req, res) =>
  sendJson(res, 200, { success: true, data: await adminBillingService.listAllPayments({ status: req.query.get("status") || "" }) });

const listPromotions = async (_req, res) => sendJson(res, 200, { success: true, data: await adminBillingService.listPromotions() });

const createPromotion = async (req, res) => {
  const promotion = await adminBillingService.createPromotion(req.user, await readJsonBody(req));
  sendJson(res, 201, { success: true, message: "Promotion created", data: promotion });
};

const updatePromotion = async (req, res) => {
  const promotion = await adminBillingService.updatePromotion(req.user, idFrom(req, "Promotion"), await readJsonBody(req));
  sendJson(res, 200, { success: true, message: "Promotion saved", data: promotion });
};

const listLicenses = async (req, res) =>
  sendJson(res, 200, { success: true, data: await licenseService.listLicenses({ search: (req.query.get("q") || "").trim().slice(0, 100) }) });

const revokeLicense = async (req, res) => {
  const body = await readJsonBody(req).catch(() => ({}));
  await licenseService.adminRevoke(req.user, idFrom(req, "License"), body?.reason);
  sendJson(res, 200, { success: true, message: "License revoked" });
};

const resetLicenseDevices = async (req, res) => {
  const data = await licenseService.adminResetDevices(req.user, idFrom(req, "License"));
  sendJson(res, 200, { success: true, message: "Computers signed out of this license", data });
};

const issueLicense = async (req, res) => {
  const data = await licenseService.adminIssue(req.user, userIdFrom(req));
  sendJson(res, 200, { success: true, message: "License key issued", data: { ...data, user: await adminService.getUser(userIdFrom(req)) } });
};

module.exports = {
  approveUser: wrap(approveUser),
  issueLicense: wrap(issueLicense),
  listLicenses: wrap(listLicenses),
  resetLicenseDevices: wrap(resetLicenseDevices),
  revokeLicense: wrap(revokeLicense),
  blockUser: wrap(blockUser),
  cancelSubscription: wrap(cancelSubscription),
  complimentary: wrap(complimentary),
  createPlan: wrap(createPlan),
  createPromotion: wrap(createPromotion),
  freeUses: wrap(freeUses),
  getSettings: wrap(getSettings),
  listPayments: wrap(listPayments),
  listPlans: wrap(listPlans),
  listPromotions: wrap(listPromotions),
  listSubscriptions: wrap(listSubscriptions),
  listUsers: wrap(listUsers),
  overview: wrap(overview),
  rejectUser: wrap(rejectUser),
  unblockUser: wrap(unblockUser),
  updatePlan: wrap(updatePlan),
  updatePromotion: wrap(updatePromotion),
  updateSettings: wrap(updateSettings),
};
