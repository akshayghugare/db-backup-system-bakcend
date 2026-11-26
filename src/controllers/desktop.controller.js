"use strict";

/**
 * GET/HEAD /api/desktop/download — direct download of the desktop app installer from this website.
 *
 * The installer (~120 MB) is stored as a GitHub Release asset (too big for git and for Render's disk) and
 * streamed through this endpoint, so visitors download it straight from this site and never visit GitHub.
 * "releases/latest/download/<file>" always resolves to the newest release, so nothing changes per version.
 *
 * Publish a new installer from db-backup-system-desktop with `npm run release`.
 */

const { Readable } = require("node:stream");

const { sendJson } = require("../http");

// Must match the GitHub repository the desktop app is released to (build.publish in db-backup-system-desktop/package.json).
const INSTALLER_SOURCE_URL = "https://github.com/akshayghugare/db-backup-system-desktop/releases/latest/download/DB-Backup-Restore-Setup.exe";
const FILE_NAME = "DB-Backup-Restore-Setup.exe";
const CONNECT_TIMEOUT_MS = 20_000;

const notAvailable = (req, res, status, reason) => {
  console.warn(`[${new Date().toISOString()}] Desktop download unavailable (${status}): ${reason}`);
  if (req.method === "HEAD") {
    res.writeHead(404, { "Cache-Control": "no-store" });
    res.end();
    return;
  }
  // Opened directly in the browser, so answer with a readable page rather than JSON.
  const accept = String(req.headers.accept || "");
  if (!accept.includes("text/html")) {
    sendJson(res, 404, { success: false, message: "The desktop app is not available for download yet." });
    return;
  }
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Desktop app — not available yet</title></head>
<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0b0814;color:#f3effe;font-family:'Segoe UI',system-ui,sans-serif">
<div style="max-width:440px;padding:32px;border:1px solid #272042;border-radius:20px;background:#141024;text-align:center">
<h1 style="margin:0 0 8px;font-size:20px">The desktop app is not available yet</h1>
<p style="margin:0;color:#b4abcf;font-size:14px;line-height:1.6">No installer has been published yet. Please ask your admin, then try again.</p>
</div></body></html>`;
  res.writeHead(404, { "Content-Type": "text/html; charset=utf-8", "Content-Length": Buffer.byteLength(html), "Cache-Control": "no-store" });
  res.end(html);
};

const download = async (req, res) => {
  const head = req.method === "HEAD";
  const controller = new AbortController();
  const connectTimer = setTimeout(() => controller.abort(new Error("timed out connecting to the file host")), CONNECT_TIMEOUT_MS);
  // Stop fetching from GitHub as soon as the visitor cancels the download.
  res.on("close", () => {
    if (!res.writableFinished) controller.abort(new Error("download cancelled by the client"));
  });

  let upstream;
  try {
    upstream = await fetch(INSTALLER_SOURCE_URL, {
      method: head ? "HEAD" : "GET",
      redirect: "follow",
      signal: controller.signal,
      headers: { "User-Agent": "db-backup-desktop-download" },
    });
  } catch (error) {
    clearTimeout(connectTimer);
    if (!res.headersSent && !res.destroyed) notAvailable(req, res, 502, error.message);
    return;
  } finally {
    clearTimeout(connectTimer);
  }

  if (!upstream.ok) {
    await upstream.body?.cancel().catch(() => undefined);
    notAvailable(req, res, upstream.status, `file host answered HTTP ${upstream.status}`);
    return;
  }

  const headers = {
    "Content-Type": "application/vnd.microsoft.portable-executable",
    "Content-Disposition": `attachment; filename="${FILE_NAME}"`,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  };
  const length = upstream.headers.get("content-length");
  if (length) headers["Content-Length"] = length;
  const modified = upstream.headers.get("last-modified");
  if (modified) headers["Last-Modified"] = modified;

  res.writeHead(200, headers);
  if (head || !upstream.body) {
    res.end();
    return;
  }

  console.log(`[${new Date().toISOString()}] Desktop app download started (${length ? `${(Number(length) / 1048576).toFixed(1)} MB` : "unknown size"})`);
  const body = Readable.fromWeb(upstream.body);
  body.on("error", () => res.destroy());
  body.pipe(res);
};

module.exports = { download };
