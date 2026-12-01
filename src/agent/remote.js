"use strict";

/**
 * Desktop agent → website API. Every call carries the user's own session token (so the website applies the same
 * checks as for the website itself) and the device headers used for license activations and per-device limits.
 */

const config = require("../config");
const { AppError } = require("../errors");

const deviceHeaders = () => ({
  "X-Client-Platform": "desktop",
  ...(config.agent.deviceId ? { "X-Device-Id": config.agent.deviceId } : {}),
  "X-Device-Name": config.agent.deviceName || "Desktop app",
});

const unreachable = () =>
  new AppError("Could not reach the DB Backup & Restore server. Check your internet connection and try again.", 503, "SERVER_UNREACHABLE");

const remoteJson = async (method, path, { token, body, timeoutMs = 20_000 } = {}) => {
  let response;
  try {
    response = await fetch(`${config.agent.remoteUrl}${path}`, {
      method,
      headers: {
        Accept: "application/json",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(token ? { Authorization: token } : {}),
        ...deviceHeaders(),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw unreachable();
  }
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new AppError(data?.message || `The server answered ${response.status}.`, response.status, data?.code);
  return data;
};

module.exports = { deviceHeaders, remoteJson, unreachable };
