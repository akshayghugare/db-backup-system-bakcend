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
const desktopController = require("./controllers/desktop.controller");
const subscriptionController = require("./controllers/subscription.controller");
const billingController = require("./controllers/billing.controller");
const licenseController = require("./controllers/license.controller");
const agentController = require("./controllers/agent.controller");
const connectionsController = require("./controllers/connections.controller");
const authService = require("./services/auth.service");
const healthService = require("./services/health.service");
const jobsService = require("./services/jobs.service");
const uptimeService = require("./services/uptime.service");
const { sendError, sendJson } = require("./http");

const HEALTH_PATHS = new Set(["/api/health", "/healthz"]);
const stamp = () => new Date().toISOString();

const FRONTEND_DIST = path.resolve(__dirname, "..", "..", "frontend", "dist");

// Desktop app: no app database here — copies run on this computer, everything else goes to the website API.
const agentMode = Boolean(config.agent.remoteUrl);
const agentRouter = agentMode ? require("./agent/router") : null;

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
  "GET /api/desktop/download": { handler: desktopController.download, auth: false },
  "HEAD /api/desktop/download": { handler: desktopController.download, auth: false },
  "POST /api/desktop/activate": { handler: subscriptionController.activate, auth: false },
  "POST /api/stripe/webhook": { handler: billingController.webhook, auth: false },
  "GET /api/billing/plans": { handler: billingController.publicPlans, auth: false },
  "GET /api/billing/me": { handler: billingController.me, auth: true, access: "approved" },
  "GET /api/billing/payments": { handler: billingController.payments, auth: true, access: "approved" },
  "POST /api/billing/checkout": { handler: billingController.checkout, auth: true, access: "approved" },
  "POST /api/billing/sync": { handler: billingController.sync, auth: true, access: "approved" },
  "POST /api/billing/portal": { handler: billingController.portal, auth: true, access: "approved" },
  "POST /api/billing/free-plan": { handler: billingController.freePlan, auth: true, access: "approved" },
  "POST /api/billing/change-plan": { handler: billingController.changePlan, auth: true, access: "approved" },
  "GET /api/license": { handler: licenseController.get, auth: true, access: "approved" },
  "POST /api/license/activate": { handler: licenseController.activate, auth: true, access: "approved" },
  "POST /api/license/regenerate": { handler: licenseController.regenerate, auth: true, access: "approved" },
  "POST /api/agent/runs": { handler: agentController.createRun, auth: true, access: "approved" },
  "GET /api/admin/licenses": { handler: adminController.listLicenses, auth: true, access: "admin" },
  "POST /api/auth/register": { handler: authController.register, auth: false },
  "POST /api/auth/login": { handler: authController.login, auth: false },
  "POST /api/auth/google": { handler: authController.google, auth: false },
  "POST /api/auth/google/desktop/complete": { handler: authController.googleDesktopComplete, auth: false },
  "POST /api/auth/google/desktop/poll": { handler: authController.googleDesktopPoll, auth: false },
  "GET /api/auth/me": { handler: authController.me, auth: true },
  "POST /api/test-connection": { handler: backupController.testConnection, auth: true, access: "approved" },
  "POST /api/tables": { handler: backupController.listTables, auth: true, access: "approved" },
  "POST /api/databases": { handler: backupController.listDatabases, auth: true, access: "approved" },
  "POST /api/jobs": { handler: backupController.createJob, auth: true, access: "approved" },
  "GET /api/jobs": { handler: backupController.listJobs, auth: true, access: "approved" },
  "GET /api/jobs/active": { handler: backupController.getActiveJob, auth: true, access: "approved" },
  "GET /api/history": { handler: historyController.listHistory, auth: true, access: "approved" },
  "GET /api/connections": { handler: connectionsController.list, auth: true, access: "approved" },
  "POST /api/connections": { handler: connectionsController.save, auth: true, access: "approved" },
  "GET /api/admin/users": { handler: adminController.listUsers, auth: true, access: "admin" },
  "GET /api/admin/billing/overview": { handler: adminController.overview, auth: true, access: "admin" },
  "GET /api/admin/settings": { handler: adminController.getSettings, auth: true, access: "admin" },
  "PUT /api/admin/settings": { handler: adminController.updateSettings, auth: true, access: "admin" },
  "GET /api/admin/plans": { handler: adminController.listPlans, auth: true, access: "admin" },
  "POST /api/admin/plans": { handler: adminController.createPlan, auth: true, access: "admin" },
  "GET /api/admin/subscriptions": { handler: adminController.listSubscriptions, auth: true, access: "admin" },
  "GET /api/admin/payments": { handler: adminController.listPayments, auth: true, access: "admin" },
  "GET /api/admin/promotions": { handler: adminController.listPromotions, auth: true, access: "admin" },
  "POST /api/admin/promotions": { handler: adminController.createPromotion, auth: true, access: "admin" },
};

const PARAM_ROUTES = [
  { method: "GET", pattern: /^\/api\/jobs\/([^/]+)$/, param: "id", handler: backupController.getJob, auth: true, access: "approved" },
  { method: "POST", pattern: /^\/api\/jobs\/([^/]+)\/cancel$/, param: "id", handler: backupController.cancelJob, auth: true, access: "approved" },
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
  ...[
    ["POST", /^\/api\/admin\/users\/([^/]+)\/block$/, adminController.blockUser],
    ["POST", /^\/api\/admin\/users\/([^/]+)\/unblock$/, adminController.unblockUser],
    ["POST", /^\/api\/admin\/users\/([^/]+)\/free-uses$/, adminController.freeUses],
    ["POST", /^\/api\/admin\/users\/([^/]+)\/premium$/, adminController.complimentary],
    ["PUT", /^\/api\/admin\/plans\/([^/]+)$/, adminController.updatePlan],
    ["PUT", /^\/api\/admin\/promotions\/([^/]+)$/, adminController.updatePromotion],
    ["POST", /^\/api\/admin\/subscriptions\/([^/]+)\/cancel$/, adminController.cancelSubscription],
    ["POST", /^\/api\/admin\/licenses\/([^/]+)\/revoke$/, adminController.revokeLicense],
    ["POST", /^\/api\/admin\/licenses\/([^/]+)\/reset-devices$/, adminController.resetLicenseDevices],
    ["POST", /^\/api\/admin\/users\/([^/]+)\/license$/, adminController.issueLicense],
  ].map(([method, pattern, handler]) => ({ method, pattern, param: "id", handler, auth: true, access: "admin" })),
  ...[
    ["POST", /^\/api\/license\/devices\/([^/]+)\/deactivate$/, licenseController.deactivateDevice],
    ["POST", /^\/api\/agent\/runs\/([^/]+)\/progress$/, agentController.progress],
    ["POST", /^\/api\/agent\/runs\/([^/]+)\/finish$/, agentController.finish],
    ["GET", /^\/api\/connections\/([^/]+)\/credentials$/, connectionsController.credentials],
    ["PUT", /^\/api\/connections\/([^/]+)$/, connectionsController.rename],
    ["DELETE", /^\/api\/connections\/([^/]+)$/, connectionsController.remove],
  ].map(([method, pattern, handler]) => ({ method, pattern, param: "id", handler, auth: true, access: "approved" })),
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
    // Google Identity Services ("Continue with Google") needs its script, button frame, styles and endpoints.
    `default-src 'self'; script-src 'self' https://accounts.google.com/gsi/client; style-src 'self' https://accounts.google.com/gsi/style; img-src 'self' data:; frame-src https://accounts.google.com/gsi/; connect-src 'self' https://accounts.google.com/gsi/ http://localhost:${config.port} http://127.0.0.1:${config.port}${config.publicHosts
      .map((name) => ` https://${name}`)
      .join("")}; ` +
    "frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  // Google sign-in needs the page origin (not the path) and its popup must be able to answer this page.
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Cross-Origin-Opener-Policy": "same-origin-allow-popups",
  "Cross-Origin-Resource-Policy": "same-origin",
};

const allowedHosts = new Set(
  ["localhost", "127.0.0.1", "[::1]", config.host.includes(":") ? `[${config.host}]` : config.host].map(
    (host) => `${host.toLowerCase()}:${config.port}`
  )
);
// Public names (e.g. my-api.onrender.com) arrive without a port behind the hosting provider's proxy.
const publicHosts = new Set(config.publicHosts);
const hostAllowed = (host) => allowedHosts.has(host) || publicHosts.has(host.replace(/:\d+$/, ""));

const allowedOrigins = new Set([
  ...[...allowedHosts].map((host) => `http://${host}`),
  ...config.publicHosts.map((name) => `https://${name}`),
  ...config.frontendOrigins,
]);

const originAllowed = (origin) => !origin || allowedOrigins.has(String(origin).replace(/\/$/, "").toLowerCase());

const CORS_PREFLIGHT_HEADERS = {
  "Access-Control-Allow-Methods": "GET, HEAD, POST, PUT, DELETE, OPTIONS",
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

  const method = req.method || "GET";
  const pathname = (req.url || "/").split("?")[0];

  // Health check: answered before the host check because the platform's health checker
  // may address the instance by an internal name. It exposes no user data.
  if (HEALTH_PATHS.has(pathname) && (method === "GET" || method === "HEAD")) {
    const { statusCode, body } = agentMode ? await agentRouter.health() : await healthService.report();
    if (method === "HEAD") {
      res.writeHead(statusCode, { "Cache-Control": "no-store" });
      res.end();
    } else {
      applyCors(req, res);
      sendJson(res, statusCode, body);
    }
    return;
  }

  const host = String(req.headers.host || "").toLowerCase();
  if (!hostAllowed(host)) {
    sendJson(res, 421, {
      success: false,
      message: "This server does not answer requests for this host name.",
    });
    return;
  }

  const url = new URL(req.url || "/", `http://${host}`);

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
    // Chrome's Private/Local Network Access: lets the deployed (https) frontend, which is listed in
    // FRONTEND_ORIGIN, call this backend when it runs on the developer's own computer (http://localhost).
    const privateNetwork = String(req.headers["access-control-request-private-network"] || "").toLowerCase() === "true";
    res.writeHead(204, privateNetwork ? { ...CORS_PREFLIGHT_HEADERS, "Access-Control-Allow-Private-Network": "true" } : CORS_PREFLIGHT_HEADERS);
    res.end();
    return;
  }

  if (agentMode) {
    if (!originAllowed(req.headers.origin)) {
      sendJson(res, 403, { success: false, message: "Requests from other websites are not allowed." });
      return;
    }
    await agentRouter.handle(req, res, url);
    return;
  }

  // These two do not need the app database, so they work while it is still connecting.
  if (!healthService.isReady() && url.pathname !== "/api/config" && url.pathname !== "/api/desktop/download") {
    res.setHeader("Retry-After", "10");
    sendJson(res, 503, {
      success: false,
      message: `The server is starting and the database is not ready yet (${healthService.state.message}). Try again in a few seconds.`,
    });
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
// Keep idle connections open longer than the hosting load balancer does, or it may reuse a closed socket (502s).
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;

const RETRY_DELAYS_MS = [2_000, 5_000, 10_000, 20_000, 30_000];
let shuttingDown = false;

/**
 * Checks that the app database is reachable and fully migrated. Migrations and seeds are NOT run here —
 * run `npm run migrate` / `npm run seed` yourself. Retries instead of exiting, so the server picks the
 * database up as soon as you have migrated it, without a redeploy.
 */
const prepareDatabase = async () => {
  const where = `"${config.database.database}" on ${config.database.host}:${config.database.port}`;
  for (let attempt = 1; !shuttingDown; attempt += 1) {
    healthService.state.attempts = attempt;
    try {
      healthService.markStarting("Checking the app database");
      await assertMigrated();
      await jobsService.recoverInterrupted().catch((error) => console.error(`Could not check for interrupted jobs: ${error.message}`));
      jobsService.startStaleSweep();
      healthService.markReady();
      // Stripe: report setting problems and use STRIPE_PRICE_ID for the main plan.
      const stripeCatalog = require("./services/stripe-catalog.service");
      for (const problem of stripeCatalog.configProblems()) console.warn(`[${stamp()}] Stripe: ${problem}`);
      stripeCatalog
        .syncConfiguredPrice()
        .catch((error) => console.error(`[${stamp()}] Stripe: could not use STRIPE_PRICE_ID: ${error.message}`))
        .then(() => stripeCatalog.syncCatalog())
        .catch((error) => console.error(`[${stamp()}] Stripe: could not check the product catalog: ${error.message}`));
      console.log(`[${stamp()}] App database ${where} is ready — accepting API requests.`);
      return;
    } catch (error) {
      const delay = RETRY_DELAYS_MS[Math.min(attempt - 1, RETRY_DELAYS_MS.length - 1)];
      healthService.markStarting(error.message);
      console.error(
        `[${stamp()}] The app database ${where} is not ready: ${error.message}\n` +
          "  Check DB_HOST, DB_PORT, DB_USER, DB_PASSWORD, DB_NAME and DB_SSL, and run: npm run migrate. " +
          `Retrying in ${delay / 1000}s…`
      );
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
};

const start = () => {
  if (config.hostOverridden) console.warn(`HOST=${process.env.HOST} cannot receive traffic on Render — listening on 0.0.0.0 instead.`);
  if (config.jwtSecretGenerated && !agentMode) {
    console.warn("JWT_SECRET is not set — using a random one. Everyone is signed out whenever the server restarts. Set JWT_SECRET in the environment.");
  }
  // Open the port first so the platform sees the service straight away; /api/health reports 503 until the database is ready.
  server.listen(config.port, config.host, () => {
    const shownHost = config.bindsToLoopback ? "localhost" : config.host;
    console.log(`Database Backup & Restore API is listening on http://${shownHost}:${config.port}`);
    if (config.publicHosts.length > 0) console.log(`Public host name(s): ${config.publicHosts.join(", ")}`);
    console.log(`User accounts are stored in "${config.database.database}". Restore TO is limited to localhost / 127.0.0.1.`);
    if (agentMode) {
      console.log(`Desktop agent mode: copies run on this computer; accounts, licenses and billing come from ${config.agent.remoteUrl}`);
      return;
    }
    void prepareDatabase().then(() => uptimeService.start());
  });
};

const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  uptimeService.stop();
  setTimeout(() => process.exit(0), 5000).unref();
  await (agentMode ? agentRouter.stopActive() : jobsService.stopActive()).catch(() => undefined);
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

server.on("error", (error) => {
  console.error(`[${stamp()}] Could not listen on ${config.host}:${config.port}: ${error.message}`);
  process.exit(1);
});

start();
