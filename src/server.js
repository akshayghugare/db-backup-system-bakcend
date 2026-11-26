"use strict";

const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const config = require("./config");
const { assertMigrated, pool } = require("./db");
const authController = require("./controllers/auth.controller");
const backupController = require("./controllers/backup.controller");
const historyController = require("./controllers/history.controller");
const adminController = require("./controllers/admin.controller");
const authService = require("./services/auth.service");
const jobsService = require("./services/jobs.service");
const { sendError, sendJson } = require("./http");

const FRONTEND_DIST = path.resolve(__dirname, "..", "..", "frontend", "dist");

const CONTENT_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".json": "application/json; charset=utf-8",
};

const ROUTES = {
  "GET /api/config": { handler: backupController.getConfig, auth: false },
  "POST /api/auth/register": { handler: authController.register, auth: false },
  "POST /api/auth/login": { handler: authController.login, auth: false },
  "GET /api/auth/me": { handler: authController.me, auth: true },
  "POST /api/test-connection": { handler: backupController.testConnection, auth: true, access: "approved" },
  "POST /api/tables": { handler: backupController.listTables, auth: true, access: "approved" },
  "POST /api/jobs": { handler: backupController.createJob, auth: true, access: "approved" },
  "GET /api/jobs": { handler: backupController.listJobs, auth: true, access: "approved" },
  "GET /api/jobs/active": { handler: backupController.getActiveJob, auth: true, access: "approved" },
  "GET /api/history": { handler: historyController.listHistory, auth: true, access: "approved" },
  "GET /api/admin/users": { handler: adminController.listUsers, auth: true, access: "admin" },
};

const PARAM_ROUTES = [
  { method: "GET", pattern: /^\/api\/jobs\/([^/]+)$/, param: "id", handler: backupController.getJob, auth: true, access: "approved" },
  {
    method: "POST",
    pattern: /^\/api\/admin\/users\/([^/]+)\/approve$/,
    param: "id",
    handler: adminController.approveUser,
    auth: true,
    access: "admin",
  },
  {
    method: "POST",
    pattern: /^\/api\/admin\/users\/([^/]+)\/reject$/,
    param: "id",
    handler: adminController.rejectUser,
    auth: true,
    access: "admin",
  },
];

const findRoute = (method, pathname) => {
  const exact = ROUTES[`${method} ${pathname}`];
  if (exact) return { route: exact, params: {} };
  for (const route of PARAM_ROUTES) {
    const match = route.method === method && route.pattern.exec(pathname);
    if (match) return { route, params: { [route.param]: match[1] } };
  }
  return null;
};

const SECURITY_HEADERS = {
  "Content-Security-Policy":
    `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' http://localhost:${config.port} http://127.0.0.1:${config.port}; ` +
    "frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
};

const allowedHosts = new Set(
  ["localhost", "127.0.0.1", "[::1]", config.host.includes(":") ? `[${config.host}]` : config.host].map(
    (host) => `${host.toLowerCase()}:${config.port}`
  )
);
const allowedOrigins = new Set([...[...allowedHosts].map((host) => `http://${host}`), ...config.frontendOrigins]);

const originAllowed = (origin) => !origin || allowedOrigins.has(String(origin).replace(/\/$/, "").toLowerCase());

const CORS_PREFLIGHT_HEADERS = {
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept",
  "Access-Control-Max-Age": "600",
};

const applyCors = (req, res) => {
  const origin = req.headers.origin;
  if (origin && originAllowed(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }
};

const serveFrontend = (res, pathname) => {
  if (!fs.existsSync(path.join(FRONTEND_DIST, "index.html"))) {
    res.writeHead(503, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("The frontend is not built yet. Run `npm run build` in db-backup-local/frontend, or use `npm run dev` there.");
    return;
  }
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    sendJson(res, 400, { success: false, message: "Bad path" });
    return;
  }
  const requested = path.resolve(FRONTEND_DIST, `.${decoded}`);
  const insideDist = requested === FRONTEND_DIST || requested.startsWith(`${FRONTEND_DIST}${path.sep}`);
  const isFile = insideDist && fs.existsSync(requested) && fs.statSync(requested).isFile();
  if (!isFile && path.extname(decoded)) {
    sendJson(res, 404, { success: false, message: "Not found" });
    return;
  }
  const file = isFile ? requested : path.join(FRONTEND_DIST, "index.html");
  const isAsset = isFile && decoded.startsWith("/assets/");
  res.writeHead(200, {
    "Content-Type": CONTENT_TYPES[path.extname(file)] || "application/octet-stream",
    "Cache-Control": isAsset ? "public, max-age=31536000, immutable" : "no-cache",
  });
  fs.createReadStream(file).pipe(res);
};

const server = http.createServer(async (req, res) => {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);

  const host = String(req.headers.host || "").toLowerCase();
  if (!allowedHosts.has(host)) {
    sendJson(res, 421, { success: false, message: "This server only answers requests addressed to localhost." });
    return;
  }

  const url = new URL(req.url || "/", `http://${host}`);
  const method = req.method || "GET";

  if (!url.pathname.startsWith("/api/")) {
    if (method !== "GET" && method !== "HEAD") {
      sendJson(res, 405, { success: false, message: "Method not allowed" });
      return;
    }
    serveFrontend(res, url.pathname);
    return;
  }

  applyCors(req, res);
  if (method === "OPTIONS") {
    if (!req.headers.origin || !originAllowed(req.headers.origin)) {
      sendJson(res, 403, { success: false, message: "Requests from other websites are not allowed." });
      return;
    }
    res.writeHead(204, CORS_PREFLIGHT_HEADERS);
    res.end();
    return;
  }

  const found = findRoute(method, url.pathname);
  if (!found) {
    sendJson(res, 404, { success: false, message: "Not found" });
    return;
  }
  const { route, params } = found;
  req.params = params;
  req.query = url.searchParams;
  if (!originAllowed(req.headers.origin)) {
    sendJson(res, 403, { success: false, message: "Requests from other websites are not allowed." });
    return;
  }
  if (route.auth) {
    try {
      req.user = await authService.authenticate(req.headers.authorization);
      if (route.access) authService.assertAccess(req.user, route.access);
    } catch (error) {
      sendError(res, error);
      return;
    }
  }
  route.handler(req, res);
});

server.requestTimeout = 0;
server.headersTimeout = 60_000;

const start = async () => {
  try {
    await assertMigrated();
  } catch (error) {
    console.error(
      `The app database "${config.database.database}" on ${config.database.host}:${config.database.port} is not ready: ${error.message}\n` +
        "Check DB_HOST, DB_PORT, DB_USER, DB_PASSWORD and DB_NAME in backend/.env, then run: npm run migrate"
    );
    process.exit(1);
  }
  await jobsService.recoverInterrupted().catch((error) => console.error(`Could not check for interrupted jobs: ${error.message}`));
  if (config.jwtSecretGenerated) {
    console.warn("JWT_SECRET is not set in .env — using a random one. Everyone is signed out whenever the server restarts.");
  }
  server.listen(config.port, config.host, () => {
    const shownHost = config.bindsToLoopback ? "localhost" : config.host;
    console.log(`Database Backup & Restore API is running at http://${shownHost}:${config.port}`);
    console.log(`User accounts are stored in "${config.database.database}". Restore TO is limited to localhost / 127.0.0.1.`);
  });
};

let shuttingDown = false;
const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  setTimeout(() => process.exit(0), 5000).unref();
  await jobsService.stopActive().catch(() => undefined);
  server.close(() => pool.end().finally(() => process.exit(0)));
};
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
process.on("unhandledRejection", (reason) => {
  console.error(`[${new Date().toISOString()}] Unhandled promise rejection: ${reason?.stack || reason}`);
});
process.on("uncaughtException", (error) => {
  console.error(`[${new Date().toISOString()}] Uncaught exception: ${error?.stack || error}`);
});

void start();
