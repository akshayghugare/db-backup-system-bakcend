"use strict";

/**
 * External uptime monitor — checks the backend from OUTSIDE, so it notices when the server is completely down
 * (the in-process cron cannot report its own crash). Run it on any other machine:
 *
 *   npm run monitor -- https://your-api.onrender.com            # check every 60 s, forever
 *   npm run monitor -- https://your-api.onrender.com --once     # one check; exit code 1 if down
 */

const args = process.argv.slice(2);
const once = args.includes("--once");
const target = (args.find((arg) => !arg.startsWith("--")) || "").trim();
const INTERVAL_MS = 60_000;

if (!target) {
  console.error("Usage: npm run monitor -- <backend URL> [--once]");
  process.exit(2);
}

const url = /\/(api\/health|healthz)\/?$/.test(target) ? target : `${target.replace(/\/+$/, "")}/api/health`;
const stamp = () => new Date().toISOString();
let failures = 0;

const check = async () => {
  const begin = Date.now();
  try {
    // A sleeping free Render instance can take ~50 s to wake up, so allow a long timeout.
    const response = await fetch(url, { headers: { Accept: "application/json", "User-Agent": "db-backup-monitor/1.0" }, signal: AbortSignal.timeout(90_000) });
    const body = await response.json().catch(() => null);
    const up = response.ok && body?.status === "ok";
    const detail = `HTTP ${response.status} · ${Date.now() - begin} ms · status ${body?.status ?? "?"} · db ${body?.database?.ok ? "ok" : "down"}${
      body?.uptime_seconds !== undefined ? ` · server uptime ${body.uptime_seconds}s` : ""
    }${up ? "" : ` · ${body?.message ?? "no details"}`}`;
    return { up, detail };
  } catch (error) {
    return { up: false, detail: `no response after ${Date.now() - begin} ms (${error.name === "TimeoutError" ? "timed out" : error.message})` };
  }
};

const run = async () => {
  const { up, detail } = await check();
  if (up) {
    console.log(`[${stamp()}] ✓ UP   ${url} · ${detail}`);
    if (failures > 0) console.log(`[${stamp()}] Backend recovered after ${failures} failed check(s).`);
    failures = 0;
  } else {
    failures += 1;
    console.error(`[${stamp()}] ✗ DOWN ${url} · ${detail} · ${failures} failure(s) in a row`);
  }
  return up;
};

if (once) {
  run().then((up) => process.exit(up ? 0 : 1));
} else {
  console.log(`[${stamp()}] Monitoring ${url} every ${INTERVAL_MS / 1000}s — press Ctrl+C to stop.`);
  const loop = async () => {
    await run();
    setTimeout(loop, INTERVAL_MS - (Date.now() % INTERVAL_MS));
  };
  void loop();
}
