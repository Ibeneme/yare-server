const crypto = require("crypto");
const RefreshToken = require("../models/RefreshToken");
const {
  REFRESH_TOKEN_TTL_DAYS,
  REFRESH_REUSE_GRACE_MS,
  REFRESH_COOKIE_NAME,
  COOKIE_SAMESITE,
  COOKIE_SECURE,
  COOKIE_DOMAIN,
} = require("../config/env");
const { generateAccessToken } = require("./token.service");
const { recordLogin } = require("./analytics.service");

/**
 * Sessions = a short-lived access token (sent as a Bearer header) + a long-lived refresh token
 * (an opaque random value in an HttpOnly cookie, so page scripts can't read it).
 *
 * Refresh token rotation: each /api/auth/refresh revokes the presented token and issues a new one
 * in the same family. If a revoked token is presented again after a short grace period, someone
 * has a copy of it, so the whole family is revoked and the user must sign in again on that device.
 */

const DAY = 24 * 60 * 60 * 1000;
const COOKIE_PATH = "/api/auth"; // the cookie is only ever sent to the refresh/logout endpoints

const hash = (token) => crypto.createHash("sha256").update(token).digest("hex");
const newToken = () => crypto.randomBytes(32).toString("base64url");
const authError = (message, status = 401) => Object.assign(new Error(message), { status });

const MODELS = () => ({
  admin: require("../models/Admin"),
  teacher: require("../models/Teacher"),
  student: require("../models/Student"),
  parent: require("../models/Parent"),
});

/** The account behind a session, or null if it's gone, suspended or deleted. Role comes from the DB. */
const loadAccount = async (userType, userId) => {
  const Model = MODELS()[userType];
  if (!Model) return null;
  const acct = await Model.findById(userId).select("role isSuspended isDeleted email firstName lastName").lean();
  if (!acct || acct.isSuspended || acct.isDeleted) return null;
  return { id: String(acct._id), userType, role: userType === "admin" ? acct.role || "admin" : userType, acct };
};

// ── Cookie helpers (no cookie-parser dependency) ──

const cookieOptions = () => ({
  httpOnly: true,
  secure: COOKIE_SECURE || COOKIE_SAMESITE === "none", // browsers reject SameSite=None without Secure
  sameSite: COOKIE_SAMESITE,
  path: COOKIE_PATH,
  domain: COOKIE_DOMAIN,
  maxAge: REFRESH_TOKEN_TTL_DAYS * DAY,
});

const setRefreshCookie = (res, token) => res.cookie(REFRESH_COOKIE_NAME, token, cookieOptions());

const clearRefreshCookie = (res) => {
  const { maxAge, ...opts } = cookieOptions(); // eslint-disable-line no-unused-vars
  res.clearCookie(REFRESH_COOKIE_NAME, opts);
};

const readRefreshCookie = (req) => {
  const raw = req.headers.cookie;
  if (!raw) return null;
  for (const part of raw.split(";")) {
    const i = part.indexOf("=");
    if (i === -1) continue;
    if (part.slice(0, i).trim() === REFRESH_COOKIE_NAME) {
      const v = decodeURIComponent(part.slice(i + 1).trim());
      return v.length >= 32 && v.length <= 128 ? v : null;
    }
  }
  return null;
};

const clientInfo = (req) => ({
  userAgent: String(req.headers["user-agent"] || "").slice(0, 300),
  ip: String(req.ip || "").slice(0, 64),
});

// ── Lifecycle ──

/**
 * Starts a session after a successful sign-in: stores a new refresh token family, sets the
 * HttpOnly cookie and returns the access token for the response body.
 */
const issueSession = async (req, res, { id, userType, role, method = "password", countLogin = true }) => {
  const token = newToken();
  await RefreshToken.create({
    tokenHash: hash(token),
    familyId: crypto.randomUUID(),
    userId: id,
    userType,
    expiresAt: new Date(Date.now() + REFRESH_TOKEN_TTL_DAYS * DAY),
    ...clientInfo(req),
  });
  setRefreshCookie(res, token);
  if (countLogin) recordLogin(id, userType, method); // analytics: login leaderboard (non-blocking)
  return generateAccessToken({ id, userType, role });
};

/** Revokes every token in a family (one device's session). */
const revokeFamily = (familyId, reason) =>
  RefreshToken.updateMany({ familyId, revokedAt: null }, { revokedAt: new Date(), revokedReason: reason });

/** Signs a user out everywhere (password change/reset, suspension, "sign out of all devices"). */
const revokeAllForUser = (userId, userType, reason = "logout_all") =>
  RefreshToken.updateMany({ userId, userType, revokedAt: null }, { revokedAt: new Date(), revokedReason: reason });

/**
 * Exchanges the refresh cookie for a new access token and a new refresh token.
 * Returns { accessToken, userType, role, id }. Throws a 401 error when the session is over.
 */
const rotateSession = async (req, res) => {
  const presented = readRefreshCookie(req);
  if (!presented) throw authError("No session");

  const record = await RefreshToken.findOne({ tokenHash: hash(presented) });
  if (!record) throw authError("Session not found");

  const now = Date.now();
  if (record.revokedAt) {
    const benignRace =
      record.revokedReason === "rotated" && now - record.revokedAt.getTime() <= REFRESH_REUSE_GRACE_MS;
    if (!benignRace) {
      // A token that was already exchanged is being used again: assume it was stolen.
      if (record.revokedReason === "rotated") {
        await revokeFamily(record.familyId, "reuse_detected");
        console.warn(`[security] refresh token reuse detected; session family ${record.familyId} revoked`);
      }
      throw authError("Session expired");
    }
    // Two tabs refreshed at once: the other request already rotated this token and set the new
    // cookie in this browser. Give this request an access token without rotating again.
    const who = await loadAccount(record.userType, record.userId);
    if (!who) throw authError("Account unavailable");
    return { accessToken: generateAccessToken(who), ...who };
  }
  if (record.expiresAt.getTime() <= now) throw authError("Session expired");

  const who = await loadAccount(record.userType, record.userId);
  if (!who) {
    await revokeFamily(record.familyId, "account_disabled");
    throw authError("Account unavailable");
  }

  // Rotate: new token in the same family, old one revoked and linked to its replacement.
  const next = newToken();
  const nextHash = hash(next);
  const claimed = await RefreshToken.findOneAndUpdate(
    { _id: record._id, revokedAt: null }, // atomic: only one concurrent request can rotate
    { revokedAt: new Date(now), revokedReason: "rotated", replacedByHash: nextHash, lastUsedAt: new Date(now) },
  );
  if (!claimed) {
    // Lost the race to a parallel refresh: same as the grace case above.
    return { accessToken: generateAccessToken(who), ...who };
  }
  await RefreshToken.create({
    tokenHash: nextHash,
    familyId: record.familyId,
    userId: record.userId,
    userType: record.userType,
    expiresAt: new Date(now + REFRESH_TOKEN_TTL_DAYS * DAY), // sliding: active users stay signed in
    ...clientInfo(req),
  });
  setRefreshCookie(res, next);
  return { accessToken: generateAccessToken(who), ...who };
};

/** Ends this device's session (the family behind the cookie). */
const endSession = async (req, res) => {
  const presented = readRefreshCookie(req);
  if (presented) {
    const record = await RefreshToken.findOne({ tokenHash: hash(presented) }).select("familyId").lean();
    if (record) await revokeFamily(record.familyId, "logout");
  }
  clearRefreshCookie(res);
};

module.exports = {
  issueSession,
  rotateSession,
  endSession,
  revokeAllForUser,
  revokeFamily,
  clearRefreshCookie,
  readRefreshCookie,
  loadAccount,
};
