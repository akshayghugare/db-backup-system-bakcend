"use strict";

/**
 * Which device a request comes from. The desktop app's local agent adds X-Client-Platform: desktop and a stable,
 * hashed X-Device-Id (from the computer's machine id). Everything else is the website ("web").
 * Used for license activations and per-device free-run limits — never as a security boundary on its own.
 */
const DEVICE_ID_PATTERN = /^[a-f0-9]{32,64}$/;

const deviceFrom = (req) => {
  const platform = String(req.headers["x-client-platform"] || "").toLowerCase() === "desktop" ? "desktop" : "web";
  if (platform === "web") return { platform, id: "web", name: "Website" };
  const id = String(req.headers["x-device-id"] || "").trim().toLowerCase();
  const name = String(req.headers["x-device-name"] || "").replace(/[\u0000-\u001f]/g, "").trim().slice(0, 120) || "Desktop app";
  return { platform, id: DEVICE_ID_PATTERN.test(id) ? id : null, name };
};

module.exports = { deviceFrom };
