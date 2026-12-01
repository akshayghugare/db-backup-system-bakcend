"use strict";

const { sendJson, wrap } = require("../http");

/**
 * POST /api/desktop/activate — used by older desktop app versions to receive the app-database password.
 * Retired: the desktop app no longer connects to the database at all (it uses the website API and license keys),
 * so no client is ever handed database credentials.
 */
const activate = async (_req, res) => {
  sendJson(res, 410, {
    success: false,
    code: "DESKTOP_APP_OUTDATED",
    message: "This version of the desktop app is outdated. Download the latest version from the website, then sign in and enter your license key.",
  });
};

module.exports = { activate: wrap(activate) };
