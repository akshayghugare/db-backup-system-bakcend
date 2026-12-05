"use strict";

const config = require("../config");
const engines = require("../engines");
const { ALLOWED_RESTORE_HOSTS, RESTORE_ON_CLOUD_MESSAGE, RESTORE_TARGET_NOT_LOCAL_MESSAGE, localRestoreAvailable } = require("../local-guard");
const backupService = require("../services/backup.service");
const jobsService = require("../services/jobs.service");
const { isConfigured: paymentsConfigured } = require("../services/stripe.client");
const { validateBackupRestore, validateDiscovery, validateJobId, validateListTables, validateTestConnection } = require("../validation");
const { readJsonBody, sendJson, wrap } = require("../http");

const getConfig = async (_req, res) => {
  sendJson(res, 200, {
    success: true,
    data: {
      registration_enabled: config.allowRegistration,
      restore_allowed_hosts: [...ALLOWED_RESTORE_HOSTS],
      restore_not_local_message: RESTORE_TARGET_NOT_LOCAL_MESSAGE,
      // Kept for older frontends: whether a LOCAL restore is possible from this server.
      restore_available: localRestoreAvailable(),
      restore_unavailable_message: localRestoreAvailable() ? null : RESTORE_ON_CLOUD_MESSAGE,
      restore_targets: {
        local: { available: localRestoreAvailable(), message: localRestoreAvailable() ? null : RESTORE_ON_CLOUD_MESSAGE },
        remote: { available: true, message: null },
      },
      steps: jobsService.STEPS,
      // Supported database types, what each needs, and whether it can run on this server (SQLite: desktop app only).
      engines: engines.catalog(),
      // Subscriptions: take payments here, or (desktop app) send people to the website to subscribe.
      billing: { payments_enabled: paymentsConfigured(), external_url: config.billingUrl || null },
      // "Continue with Google": the client ID is public (it is in every Google button); empty = Google sign-in off.
      google: { enabled: config.google.clientIds.length > 0, client_id: config.google.clientIds[0] || null },
    },
  });
};

const testConnection = async (req, res) => {
  const input = validateTestConnection(await readJsonBody(req));
  const data = await backupService.testConnection(input);
  sendJson(res, 200, { success: true, message: "Connected", data });
};

const listDatabases = async (req, res) => {
  const input = validateDiscovery(await readJsonBody(req));
  const data = await backupService.listDatabases(input);
  sendJson(res, 200, { success: true, data });
};

const cancelJob = async (req, res) => {
  const job = await jobsService.cancelJob(req.user, validateJobId(req.params.id));
  sendJson(res, 202, { success: true, message: "Cancelling", data: job });
};

const listTables = async (req, res) => {
  const { credentials } = validateListTables(await readJsonBody(req));
  const data = await backupService.listTables(credentials);
  sendJson(res, 200, { success: true, data });
};

const createJob = async (req, res) => {
  const body = validateBackupRestore(await readJsonBody(req));
  const job = await jobsService.createJob(req.user, body);
  sendJson(res, 202, { success: true, message: "Backup & restore started", data: job });
};

const getJob = async (req, res) => {
  const job = await jobsService.getJob(req.user, validateJobId(req.params.id));
  sendJson(res, 200, { success: true, data: job });
};

const listJobs = async (req, res) => {
  const jobs = await jobsService.listJobs(req.user);
  sendJson(res, 200, { success: true, data: jobs });
};

const getActiveJob = async (req, res) => {
  sendJson(res, 200, { success: true, data: jobsService.getActive(req.user) });
};

module.exports = {
  cancelJob: wrap(cancelJob),
  createJob: wrap(createJob),
  listDatabases: wrap(listDatabases),
  getActiveJob: wrap(getActiveJob),
  getConfig: wrap(getConfig),
  getJob: wrap(getJob),
  listJobs: wrap(listJobs),
  listTables: wrap(listTables),
  testConnection: wrap(testConnection),
};
