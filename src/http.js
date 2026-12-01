"use strict";

const { AppError } = require("./errors");

const MAX_BODY_BYTES = 64 * 1024;

const readJsonBody = (req, maxBytes = MAX_BODY_BYTES) =>
  new Promise((resolve, reject) => {
    const type = String(req.headers["content-type"] || "").toLowerCase();
    if (!type.startsWith("application/json")) {
      reject(new AppError("Content-Type must be application/json", 415));
      return;
    }
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new AppError("The request body is too large", 413));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "null"));
      } catch {
        reject(new AppError("The request body is not valid JSON", 400));
      }
    });
    req.on("error", () => reject(new AppError("The request could not be read", 400)));
  });

/** Reads the exact request bytes (Stripe webhooks are signed over the raw body). */
const readRawBody = (req, maxBytes = 1024 * 1024) =>
  new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new AppError("The request body is too large", 413));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", () => reject(new AppError("The request could not be read", 400)));
  });

const sendJson = (res, status, body) => {
  if (res.headersSent) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store",
  });
  res.end(payload);
};

const sendError = (res, error) => {
  const status = error instanceof AppError ? error.statusCode : 500;
  const message = error instanceof AppError ? error.message : "Something went wrong on the server";
  if (!(error instanceof AppError)) console.error(`[${new Date().toISOString()}] Unexpected error: ${error?.message}`);
  const code = error instanceof AppError && typeof error.code === "string" ? error.code : undefined;
  sendJson(res, status, { success: false, message, ...(code ? { code } : {}) });
};

const wrap = (handler) => async (req, res) => {
  try {
    await handler(req, res);
  } catch (error) {
    if (res.headersSent) {
      if (!res.writableEnded) res.end();
      return;
    }
    sendError(res, error);
  }
};

module.exports = { readJsonBody, readRawBody, sendError, sendJson, wrap };
