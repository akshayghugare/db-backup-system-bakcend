"use strict";

const { AppError } = require("./errors");

const createRateLimiter = ({ limit, windowMs, message }) => {
  const hits = new Map();

  setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of hits) if (entry.resetAt <= now) hits.delete(key);
  }, windowMs).unref();

  return (key) => {
    const now = Date.now();
    const entry = hits.get(key);
    if (!entry || entry.resetAt <= now) {
      hits.set(key, { count: 1, resetAt: now + windowMs });
      return;
    }
    entry.count += 1;
    if (entry.count > limit) {
      const minutes = Math.ceil((entry.resetAt - now) / 60_000);
      throw new AppError(`${message} Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`, 429);
    }
  };
};

module.exports = { createRateLimiter };
