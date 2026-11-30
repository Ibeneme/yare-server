const jwt = require("jsonwebtoken");
const { ACCESS_TOKEN_TTL } = require("../config/env");

/**
 * Signed tokens. Every token is HS256-only with a fixed issuer, an audience per purpose and a
 * `typ` claim, so a password-reset token can never be used as an access token (or the reverse).
 * Long-lived sessions use opaque refresh tokens stored server-side (see session.service.js).
 */
const ALG = "HS256";
const ISSUER = "yare-api";
const AUD_ACCESS = "yare-web";
const AUD_RESET = "yare-password-reset";

const secret = () => {
  const s = process.env.JWT_SECRET;
  if (!s) throw new Error("Server configuration error: JWT_SECRET is missing.");
  return s;
};

/** Refuses to boot in production with a short or placeholder secret. */
const assertStrongSecret = (isProd) => {
  const s = process.env.JWT_SECRET || "";
  const weak = s.length < 32 || /^(secret|changeme|password|jwt|yare)/i.test(s);
  if (!weak) return;
  const msg = "JWT_SECRET must be at least 32 random characters (e.g. `openssl rand -base64 48`).";
  if (isProd) throw new Error(msg);
  console.warn(`[security] ${msg}`);
};

/**
 * Short-lived access token (default 15 minutes).
 * Claims: id, userType ("admin" | "teacher" | "student" | "parent"), role ("superadmin" for the
 * Super Admin, otherwise the userType).
 */
const generateAccessToken = ({ id, userType, role }) =>
  jwt.sign({ id: String(id), userType, role: role || userType, typ: "access" }, secret(), {
    algorithm: ALG,
    expiresIn: ACCESS_TOKEN_TTL,
    issuer: ISSUER,
    audience: AUD_ACCESS,
    subject: String(id),
  });

/** Verifies an access token: signature, algorithm, expiry, issuer, audience and type. Throws if invalid. */
const verifyAccessToken = (token) => {
  const d = jwt.verify(String(token || ""), secret(), { algorithms: [ALG], issuer: ISSUER, audience: AUD_ACCESS });
  if (d.typ !== "access" || !d.id || !d.userType) throw new jwt.JsonWebTokenError("wrong token type");
  return d;
};

/**
 * One-time password-reset token, issued only after the emailed code is verified.
 * `jti` is the code record's id: the reset endpoint deletes that record, so the token works once.
 */
const generateResetToken = ({ email, userType, otpId }) =>
  jwt.sign({ email, userType, typ: "pwreset" }, secret(), {
    algorithm: ALG,
    expiresIn: "15m",
    issuer: ISSUER,
    audience: AUD_RESET,
    jwtid: String(otpId),
  });

const verifyResetToken = (token) => {
  const d = jwt.verify(String(token || ""), secret(), { algorithms: [ALG], issuer: ISSUER, audience: AUD_RESET });
  if (d.typ !== "pwreset" || !d.email || !d.userType || !d.jti) throw new jwt.JsonWebTokenError("wrong token type");
  return d;
};

/** Reads "Authorization: Bearer <token>" (or null). */
const bearer = (req) => {
  const h = req.headers.authorization;
  return h && h.startsWith("Bearer ") ? h.slice(7).trim() : null;
};

/**
 * Kept for existing callers: routes that read the header themselves call verifyToken().
 * It now accepts access tokens only.
 */
const verifyToken = verifyAccessToken;

module.exports = {
  generateAccessToken,
  verifyAccessToken,
  verifyToken,
  generateResetToken,
  verifyResetToken,
  bearer,
  assertStrongSecret,
};
