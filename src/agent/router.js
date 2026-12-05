"use strict";

/**
 * API router of the desktop agent (backend started with AGENT_REMOTE_URL).
 *
 *  Local (needs this computer): test connection, list tables, start/read an operation, health, config.
 *  Everything else (sign-in, registration, plans, licenses, billing, history, admin…) → the website API.
 *
 * Local endpoints still require a valid session: the token is checked with the website (cached briefly), so a
 * blocked or unapproved user is refused here too.
 */

const config = require("../config");
const backupController = require("../controllers/backup.controller");
const { AppError } = require("../errors");
const { readJsonBody, sendError, sendJson } = require("../http");
const { ALLOWED_RESTORE_HOSTS, RESTORE_TARGET_NOT_LOCAL_MESSAGE, localRestoreAvailable } = require("../local-guard");
const engines = require("../engines");
const authService = require("../services/auth.service");
const { STEPS } = require("../services/jobs.service");
const { validateBackupRestore, validateJobId } = require("../validation");
const agentJobs = require("./agent-jobs");
const { billingInfo, proxy } = require("./proxy");
const { remoteJson } = require("./remote");

const SESSION_CACHE_MS = 20_000;
const sessions = new Map();

/** Checks the session with the website (same checks as the website: signed in, not blocked). */
const authenticate = async (header) => {
  const token = String(header || "").trim();
  if (!/^Bearer\s+\S+$/.test(token)) throw new AppError("Sign in to continue.", 401);
  const cached = sessions.get(token);
  if (cached && cached.expires > Date.now()) return cached.user;
  const { data } = await remoteJson("GET", "/api/auth/me", { token });
  sessions.set(token, { user: data.user, expires: Date.now() + SESSION_CACHE_MS });
  if (sessions.size > 200) sessions.delete(sessions.keys().next().value);
  return data.user;
};

const approvedUser = async (req) => {
  const user = await authenticate(req.headers.authorization);
  authService.assertAccess(user, "approved");
  return user;
};

/** Can the website API be reached right now? */
const serverStatus = async () => {
  try {
    const response = await fetch(`${config.agent.remoteUrl}/api/health`, { signal: AbortSignal.timeout(8_000) });
    const body = await response.json().catch(() => null);
    if (response.ok && body?.status === "ok") return { reachable: true, message: null };
    return {
      reachable: false,
      message: body?.message
        ? `The server answered: ${body.message}`
        : `The server at ${config.agent.remoteUrl} answered HTTP ${response.status}. Check that this is your DB Backup & Restore server and that it is running.`,
    };
  } catch {
    return { reachable: false, message: `Cannot reach ${config.agent.remoteUrl}. Check your internet connection.` };
  }
};

/** The website's public config, with what this computer can do (restore into localhost) and payments → website. */
const localConfig = async (_req, res) => {
  const [remote, server] = await Promise.all([remoteJson("GET", "/api/config").catch(() => ({ data: {} })), serverStatus()]);
  sendJson(res, 200, {
    success: true,
    data: {
      ...remote.data,
      restore_allowed_hosts: [...ALLOWED_RESTORE_HOSTS],
      restore_not_local_message: RESTORE_TARGET_NOT_LOCAL_MESSAGE,
      restore_available: localRestoreAvailable(),
      restore_unavailable_message: null,
      restore_targets: { local: { available: localRestoreAvailable(), message: null }, remote: { available: true, message: null } },
      steps: STEPS,
      // What this computer can run (including SQLite files, which only the desktop app opens).
      engines: engines.catalog(),
      billing: billingInfo(remote.data?.billing),
      // Google does not allow its sign-in inside an app window: the app opens this website page in the browser instead.
      google: {
        ...(remote.data?.google || { enabled: false, client_id: null }),
        desktop_signin_url: config.billingUrl ? `${config.billingUrl}/auth/google/desktop` : null,
      },
      desktop_agent: true,
      server_url: config.agent.remoteUrl,
      server_reachable: server.reachable,
      server_message: server.message,
    },
  });
};

const withUser = (handler) => async (req, res) => {
  req.user = await approvedUser(req);
  await handler(req, res);
};

const LOCAL_ROUTES = {
  "GET /api/config": localConfig,
  "POST /api/test-connection": withUser(backupController.testConnection),
  "POST /api/tables": withUser(backupController.listTables),
  "POST /api/databases": withUser(backupController.listDatabases),
  "POST /api/jobs": withUser(async (req, res) => {
    const body = validateBackupRestore(await readJsonBody(req));
    const job = await agentJobs.createJob(req.user, body, req.headers.authorization);
    sendJson(res, 202, { success: true, message: "Backup & restore started", data: job });
  }),
  "GET /api/jobs/active": withUser(async (req, res) => sendJson(res, 200, { success: true, data: agentJobs.getActive(req.user) })),
};

const JOB_PATH = /^\/api\/jobs\/([^/]+)$/;
const CANCEL_PATH = /^\/api\/jobs\/([^/]+)\/cancel$/;

const handle = async (req, res, url) => {
  try {
    const local = LOCAL_ROUTES[`${req.method} ${url.pathname}`];
    if (local) {
      await local(req, res);
      return;
    }
    const cancelMatch = req.method === "POST" && CANCEL_PATH.exec(url.pathname);
    if (cancelMatch) {
      // Runs execute on this computer, so they are cancelled here (runs that were never local: the website answers).
      const user = await approvedUser(req);
      const job = agentJobs.cancelJob(user, validateJobId(cancelMatch[1]));
      if (job) {
        sendJson(res, 202, { success: true, message: "Cancelling", data: job });
        return;
      }
    }
    const jobMatch = req.method === "GET" && JOB_PATH.exec(url.pathname);
    if (jobMatch) {
      // A run on this computer is read from memory (live progress); older runs come from the website.
      const user = await approvedUser(req);
      const job = agentJobs.findJob(user, validateJobId(jobMatch[1]));
      if (job) {
        sendJson(res, 200, { success: true, data: job });
        return;
      }
    }
    await proxy(req, res, url);
  } catch (error) {
    if (!res.headersSent) sendError(res, error);
    else if (!res.writableEnded) res.end();
  }
};

/**
 * GET /api/health of the agent: healthy as soon as the agent runs, so the window always opens (on the login page).
 * Whether the website API can be reached is reported alongside and shown on the login page.
 */
const health = async () => {
  const server = await serverStatus();
  return { statusCode: 200, body: { success: true, status: "ok", message: "Desktop agent is running", server } };
};

module.exports = { handle, health, stopActive: agentJobs.stopActive };
