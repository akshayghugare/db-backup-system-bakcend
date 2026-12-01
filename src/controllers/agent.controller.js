"use strict";

/** Endpoints the desktop app's local agent calls on behalf of the signed-in user (see agent-runs.service). */

const { deviceFrom } = require("../device");
const { readJsonBody, sendJson, wrap } = require("../http");
const agentRuns = require("../services/agent-runs.service");
const { validateBackupRestore, validateJobId } = require("../validation");

const createRun = async (req, res) => {
  const body = validateBackupRestore(await readJsonBody(req));
  const job = await agentRuns.createRun(req.user, body, deviceFrom(req));
  sendJson(res, 201, { success: true, data: job });
};

const progress = async (req, res) => {
  sendJson(res, 200, { success: true, data: await agentRuns.reportProgress(req.user, validateJobId(req.params.id), await readJsonBody(req, 256 * 1024)) });
};

const finish = async (req, res) => {
  sendJson(res, 200, { success: true, data: await agentRuns.finishRun(req.user, validateJobId(req.params.id), await readJsonBody(req, 1024 * 1024)) });
};

module.exports = { createRun: wrap(createRun), finish: wrap(finish), progress: wrap(progress) };
