const dotenv = require("dotenv");
dotenv.config();

// Class times are calculated in server-local time, so pin it explicitly.
process.env.TZ = process.env.TZ || "Africa/Lagos";

const NODE_ENV = process.env.NODE_ENV || "development";
const isProd = NODE_ENV === "production";
const list = (v) => (v || "").split(",").map((s) => s.trim().replace(/\/+$/, "")).filter(Boolean);
const bool = (v, fallback) => (v === undefined || v === "" ? fallback : v === "true" || v === "1");

const FRONTEND_URL = (process.env.FRONTEND_URL || (isProd ? "https://www.yareheight.com" : "http://localhost:5173")).replace(/\/+$/, "");

/**
 * Browser origins allowed to call the API with credentials (cookies). Never "*":
 * reflecting any origin with credentials would let any website act as a signed-in user.
 */
const DEFAULT_ORIGINS = [
  FRONTEND_URL,
  "https://www.yareheight.com",
  "https://yareheight.com",
  ...(isProd ? [] : ["http://localhost:5173", "http://127.0.0.1:5173", "http://localhost:4173"]),
];
const configuredOrigins = list(process.env.CORS_ORIGINS).filter((o) => o !== "*");
if (list(process.env.CORS_ORIGINS).includes("*")) {
  console.warn('[security] CORS_ORIGINS="*" is ignored: credentialed requests need an explicit list of origins.');
}

module.exports = {
  NODE_ENV,
  isProd,
  PORT: Number(process.env.PORT) || 5001,
  DB_MODE: process.env.DB_MODE || "memory", // "memory" (default, no database) or "mongo"
  MONGO_URI: process.env.MONGO_URI,
  FRONTEND_URL,
  CORS_ORIGINS: [...new Set([...DEFAULT_ORIGINS, ...configuredOrigins])],
  PAYSTACK_SECRET_KEY: process.env.PAYSTACK_SECRET_KEY,

  // ── Auth ──
  /** HMAC key for access tokens. Must be long and random (32+ characters); checked at startup. */
  JWT_SECRET: process.env.JWT_SECRET,
  /** Short-lived access token; the refresh cookie renews it silently. */
  ACCESS_TOKEN_TTL: process.env.ACCESS_TOKEN_TTL || "15m",
  /** Refresh tokens slide: each use issues a new one valid this long, so active users stay signed in. */
  REFRESH_TOKEN_TTL_DAYS: Math.min(Number(process.env.REFRESH_TOKEN_TTL_DAYS) || 365, 365),
  /** A rotated refresh token can be replayed for this long (parallel tabs racing) before it counts as theft. */
  REFRESH_REUSE_GRACE_MS: Number(process.env.REFRESH_REUSE_GRACE_MS) || 15_000,
  REFRESH_COOKIE_NAME: process.env.REFRESH_COOKIE_NAME || "yare_rt",
  /**
   * "none" when the web app and API are on different sites (e.g. yareheight.com + onrender.com),
   * "lax" or "strict" when the API is on a subdomain such as api.yareheight.com (recommended).
   */
  COOKIE_SAMESITE: (process.env.COOKIE_SAMESITE || (isProd ? "none" : "lax")).toLowerCase(),
  COOKIE_SECURE: bool(process.env.COOKIE_SECURE, isProd),
  /** e.g. ".yareheight.com" when the API is served from api.yareheight.com. Leave unset otherwise. */
  COOKIE_DOMAIN: process.env.COOKIE_DOMAIN || undefined,
  /** Number of proxies in front of the app (Render/Heroku: 1), so req.ip is the real client for rate limits. */
  TRUST_PROXY: Number(process.env.TRUST_PROXY ?? (isProd ? 1 : 0)),

  // Seeded only when no Super Admin exists yet (fresh database). Never hard-code these.
  SUPER_ADMIN_EMAIL: (process.env.SUPER_ADMIN_EMAIL || "").toLowerCase().trim() || undefined,
  SUPER_ADMIN_PASSWORD: process.env.SUPER_ADMIN_PASSWORD || undefined,
  SOCKET_REQUIRE_AUTH: process.env.SOCKET_REQUIRE_AUTH !== "false",
};
