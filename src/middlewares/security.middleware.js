const { CORS_ORIGINS, isProd } = require("../config/env");

/**
 * Baseline security headers for a JSON API (a dependency-free subset of helmet).
 */
const securityHeaders = (_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cross-Origin-Resource-Policy", "same-site");
  res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  if (isProd) res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  res.removeHeader("X-Powered-By");
  next();
};

/**
 * Blocks MongoDB operator injection: removes keys starting with "$" or containing "." anywhere in
 * the JSON body, so `{ "email": { "$ne": "" } }` can't turn a lookup into "match anything".
 * (Query strings use Express 5's simple parser, which never builds nested objects.)
 */
const stripOperators = (value, depth = 0) => {
  if (depth > 20 || value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    value.forEach((v) => stripOperators(v, depth + 1));
    return;
  }
  for (const key of Object.keys(value)) {
    if (key.startsWith("$") || key.includes(".") || key === "__proto__" || key === "constructor" || key === "prototype") {
      delete value[key];
    } else {
      stripOperators(value[key], depth + 1);
    }
  }
};

const sanitizeBody = (req, _res, next) => {
  if (req.body && typeof req.body === "object") stripOperators(req.body);
  next();
};

/**
 * Fixed-window rate limiter kept in memory. Fine for a single server instance; with several
 * instances, swap the Map for Redis (same interface).
 * `key` builds the bucket id (default: client IP).
 */
const rateLimit = ({ windowMs, max, message = "Too many attempts. Please wait a few minutes and try again.", key = (req) => req.ip }) => {
  const hits = new Map();
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
  }, Math.min(windowMs, 60_000));
  sweep.unref?.();

  return (req, res, next) => {
    const now = Date.now();
    const k = `${key(req)}`;
    let entry = hits.get(k);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      hits.set(k, entry);
    }
    entry.count += 1;
    res.setHeader("RateLimit-Limit", String(max));
    res.setHeader("RateLimit-Remaining", String(Math.max(0, max - entry.count)));
    if (entry.count > max) {
      res.setHeader("Retry-After", String(Math.ceil((entry.resetAt - now) / 1000)));
      return res.status(429).json({ success: false, message });
    }
    next();
  };
};

/** Normalises an email from the body for per-account limits (never trust its type). */
const bodyEmail = (req) => String((req.body && req.body.email) || "").toLowerCase().trim().slice(0, 200);

/**
 * Cookie-authenticated endpoints (refresh, logout) must come from our own web app. Browsers always
 * send Origin on cross-site POSTs, so this stops other websites from driving them (CSRF).
 */
const requireTrustedOrigin = (req, res, next) => {
  const origin = req.headers.origin;
  if (origin && !CORS_ORIGINS.includes(origin.replace(/\/+$/, ""))) {
    return res.status(403).json({ success: false, message: "Origin not allowed" });
  }
  if (!origin && req.headers["sec-fetch-site"] === "cross-site") {
    return res.status(403).json({ success: false, message: "Origin not allowed" });
  }
  next();
};

module.exports = { securityHeaders, sanitizeBody, rateLimit, bodyEmail, requireTrustedOrigin, stripOperators };
