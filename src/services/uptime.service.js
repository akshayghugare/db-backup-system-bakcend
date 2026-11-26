"use strict";

/**
 * Uptime cron: every minute, call the backend's own PUBLIC health URL and log whether it is up.
 *
 * Runs only on Render (it uses RENDER_EXTERNAL_URL, which Render sets automatically). Going through the
 * public URL checks the whole path — Render's router, the app and the database — and the incoming
 * request also stops a free Render instance from spinning down when idle.
 */

const config = require("../config");

const stamp = () => new Date().toISOString();
let timer = null;
let consecutiveFailures = 0;
let checks = 0;

const checkOnce = async () => {
  const { url } = config.uptimeCheck;
  const begin = Date.now();
  checks += 1;
  let up = false;
  let detail;
  try {
    const response = await fetch(url, {
      headers: { Accept: "application/json", "User-Agent": "db-backup-uptime-cron/1.0" },
      signal: AbortSignal.timeout(20_000),
    });
    const body = await response.json().catch(() => null);
    up = response.ok && body?.status === "ok";
    detail = `HTTP ${response.status} · ${Date.now() - begin} ms · db ${body?.database?.ok ? `ok ${body.database.latency_ms} ms` : `DOWN (${body?.message || "no details"})`}`;
  } catch (error) {
    detail = `no response after ${Date.now() - begin} ms (${error.name === "TimeoutError" ? "timed out" : error.message})`;
  }

  if (up) {
    console.log(`[${stamp()}] [uptime] ✓ UP   check #${checks} · ${detail}`);
    if (consecutiveFailures > 0) console.log(`[${stamp()}] [uptime] Backend recovered after ${consecutiveFailures} failed check(s).`);
    consecutiveFailures = 0;
  } else {
    consecutiveFailures += 1;
    console.warn(`[${stamp()}] [uptime] ✗ DOWN check #${checks} · ${detail} · ${consecutiveFailures} failure(s) in a row`);
  }
};

/** Runs at the start of every minute (aligned to the clock, so checks land at :00). */
const scheduleNext = () => {
  const interval = config.uptimeCheck.intervalMs;
  const wait = interval - (Date.now() % interval);
  timer = setTimeout(async () => {
    await checkOnce().catch((error) => console.error(`[${stamp()}] [uptime] check crashed: ${error.message}`));
    scheduleNext();
  }, wait);
  timer.unref();
};

const start = () => {
  if (!config.uptimeCheck.enabled || timer) return;
  console.log(`[${stamp()}] [uptime] Cron started — checking ${config.uptimeCheck.url} every ${config.uptimeCheck.intervalMs / 1000}s`);
  scheduleNext();
};

const stop = () => {
  if (timer) clearTimeout(timer);
  timer = null;
};

module.exports = { checkOnce, start, stop };
