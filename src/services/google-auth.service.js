"use strict";

/**
 * Verifies Google ID tokens ("Sign in with Google" / Google Identity Services) on the server, without extra
 * dependencies: the token's RS256 signature is checked against Google's published keys (cached as Google allows),
 * plus issuer, audience (GOOGLE_CLIENT_ID), expiry and a verified email address.
 */

const crypto = require("node:crypto");
const jwt = require("jsonwebtoken");

const config = require("../config");
const { AppError } = require("../errors");

const CERTS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const ISSUERS = ["accounts.google.com", "https://accounts.google.com"];
const DEFAULT_CACHE_MS = 60 * 60_000;

let keyCache = { keys: new Map(), expires: 0 };
let inflight = null;

const isEnabled = () => config.google.clientIds.length > 0;

const notConfigured = () =>
  new AppError("Google sign-in is not set up on this server. Set GOOGLE_CLIENT_ID in the server environment.", 503, "GOOGLE_DISABLED");

const fetchKeys = async () => {
  let response;
  try {
    response = await fetch(CERTS_URL, { signal: AbortSignal.timeout(10_000) });
  } catch {
    throw new AppError("Could not reach Google to check the sign-in. Try again in a moment.", 503);
  }
  if (!response.ok) throw new AppError("Google's sign-in keys could not be loaded. Try again in a moment.", 503);
  const body = await response.json();
  const maxAge = /max-age=(\d+)/.exec(response.headers.get("cache-control") || "")?.[1];
  const keys = new Map();
  for (const jwk of body.keys || []) {
    if (jwk.kty === "RSA" && jwk.kid) keys.set(jwk.kid, crypto.createPublicKey({ key: jwk, format: "jwk" }));
  }
  keyCache = { keys, expires: Date.now() + (maxAge ? Number(maxAge) * 1000 : DEFAULT_CACHE_MS) };
  return keyCache;
};

const publicKey = async (kid) => {
  if (keyCache.expires > Date.now() && keyCache.keys.has(kid)) return keyCache.keys.get(kid);
  // Unknown key id or expired cache: reload once (Google rotates its keys).
  inflight ??= fetchKeys().finally(() => {
    inflight = null;
  });
  const cache = await inflight;
  const key = cache.keys.get(kid);
  if (!key) throw new AppError("The Google sign-in could not be verified. Try again.", 401);
  return key;
};

/** Returns { sub, email, name, picture } for a valid Google ID token, or throws a 401. */
const verifyIdToken = async (credential) => {
  if (!isEnabled()) throw notConfigured();
  if (typeof credential !== "string" || credential.length > 4096 || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(credential)) {
    throw new AppError("The Google sign-in response is not valid. Try again.", 401);
  }
  const decoded = jwt.decode(credential, { complete: true });
  if (!decoded || decoded.header.alg !== "RS256" || !decoded.header.kid) {
    throw new AppError("The Google sign-in response is not valid. Try again.", 401);
  }
  let payload;
  try {
    payload = jwt.verify(credential, await publicKey(decoded.header.kid), {
      algorithms: ["RS256"],
      issuer: ISSUERS,
      audience: config.google.clientIds,
      clockTolerance: 60,
    });
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(
      error.name === "TokenExpiredError" ? "The Google sign-in expired. Try again." : "The Google sign-in could not be verified. Try again.",
      401
    );
  }
  if (!payload.sub || !payload.email) throw new AppError("Google did not share your email address. Allow it and try again.", 401);
  if (payload.email_verified !== true && payload.email_verified !== "true") {
    throw new AppError("This Google account's email address is not verified.", 401);
  }
  return {
    sub: String(payload.sub),
    email: String(payload.email).trim().toLowerCase(),
    name: typeof payload.name === "string" ? payload.name : "",
  };
};

module.exports = { isEnabled, verifyIdToken };
