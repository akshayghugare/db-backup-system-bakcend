"use strict";

const { AppError } = require("../errors");
const { readJsonBody, sendJson, wrap } = require("../http");
const { createRateLimiter } = require("../rate-limit");
const savedConnections = require("../services/saved-connections.service");
const { validateCredentials, validateJobId, validateSaveConnection } = require("../validation");

// Reading a saved password is a deliberate action (picking a connection); cap it so a stolen session cannot dump them fast.
const revealLimiter = createRateLimiter({ limit: 60, windowMs: 10 * 60_000, message: "Too many saved connections opened." });
const writeLimiter = createRateLimiter({ limit: 120, windowMs: 10 * 60_000, message: "Too many changes to saved connections." });

const connectionId = (req) => {
  try {
    return validateJobId(req.params.id);
  } catch {
    throw new AppError("Saved connection not found", 404);
  }
};

const list = async (req, res) => {
  sendJson(res, 200, { success: true, data: await savedConnections.list(req.user.id) });
};

const save = async (req, res) => {
  writeLimiter(req.user.id);
  const input = validateSaveConnection(await readJsonBody(req));
  const { entry, created } = await savedConnections.save(req.user.id, input);
  sendJson(res, created ? 201 : 200, { success: true, message: created ? "Connection saved" : "Saved connection updated", data: entry });
};

const credentials = async (req, res) => {
  revealLimiter(req.user.id);
  sendJson(res, 200, { success: true, data: await savedConnections.reveal(req.user.id, connectionId(req)) });
};

const rename = async (req, res) => {
  writeLimiter(req.user.id);
  const body = await readJsonBody(req);
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new AppError("The request body must be a JSON object", 422);
  // { label } renames; { credentials, label?, keep_password? } edits the connection itself.
  if (body.credentials !== undefined) {
    if (body.keep_password !== undefined && typeof body.keep_password !== "boolean") throw new AppError("keep_password must be true or false", 422);
    const data = await savedConnections.update(req.user.id, connectionId(req), {
      credentials: validateCredentials(body.credentials, "from"),
      label: body.label,
      keepPassword: body.keep_password !== false,
    });
    sendJson(res, 200, { success: true, message: "Saved connection updated", data });
    return;
  }
  sendJson(res, 200, { success: true, data: await savedConnections.rename(req.user.id, connectionId(req), body.label) });
};

const remove = async (req, res) => {
  writeLimiter(req.user.id);
  await savedConnections.remove(req.user.id, connectionId(req));
  sendJson(res, 200, { success: true, message: "Saved connection deleted" });
};

module.exports = {
  credentials: wrap(credentials),
  list: wrap(list),
  remove: wrap(remove),
  rename: wrap(rename),
  save: wrap(save),
};
