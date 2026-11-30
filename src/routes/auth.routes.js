const router = require("express").Router();
const auth = require("../middlewares/auth.middleware");
const { rateLimit, requireTrustedOrigin } = require("../middlewares/security.middleware");
const { rotateSession, endSession, revokeAllForUser, clearRefreshCookie, issueSession } = require("../services/session.service");
const { verifyPinSignIn, identifierKey, PIN_MESSAGES } = require("../services/pin.service");
const { touch } = require("../services/activity.service");

// Refresh is called automatically (about every 15 minutes per tab), so allow a healthy rate.
const refreshLimiter = rateLimit({ windowMs: 60_000, max: 30, message: "Too many session refreshes. Please slow down." });

/**
 * POST /api/auth/refresh
 * Uses the HttpOnly refresh cookie; returns a new short-lived access token and rotates the cookie.
 */
router.post("/refresh", requireTrustedOrigin, refreshLimiter, async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  try {
    const s = await rotateSession(req, res);
    touch({ id: String(s.id), userType: s.userType }, req);
    return res.json({ success: true, token: s.accessToken, userType: s.userType, role: s.role, id: s.id });
  } catch (err) {
    if (err.status === 401) {
      clearRefreshCookie(res);
      return res.status(401).json({ success: false, message: "Your session has ended. Please sign in again." });
    }
    console.error("refresh failed:", err.message);
    return res.status(500).json({ success: false, message: "Could not refresh session" });
  }
});

/** POST /api/auth/logout: ends this device's session. Always succeeds (idempotent). */
router.post("/logout", requireTrustedOrigin, async (req, res) => {
  try {
    await endSession(req, res);
  } catch (err) {
    console.error("logout cleanup failed:", err.message);
    clearRefreshCookie(res);
  }
  res.json({ success: true });
});

/** POST /api/auth/logout-all: signs the current user out on every device. */
router.post("/logout-all", requireTrustedOrigin, auth, async (req, res) => {
  await revokeAllForUser(req.user.id, req.user.userType, "logout_all");
  clearRefreshCookie(res);
  res.json({ success: true });
});

// Quick PIN sign-in: per IP, and per identifier however it's typed. Both answer exactly like a
// locked account, so the limits can't be used to tell which accounts exist.
const pinPerIp = rateLimit({ windowMs: 15 * 60_000, max: 20, message: PIN_MESSAGES.LOCKED });
const pinPerIdentifier = rateLimit({
  windowMs: 15 * 60_000,
  max: 5,
  message: PIN_MESSAGES.LOCKED,
  key: (req) => `pin:${String((req.body && req.body.userType) || "").toLowerCase()}:${identifierKey(req.body && req.body.identifier)}`,
});

/**
 * POST /api/auth/pin-signin { userType, identifier, pin }
 * Any account type (student, parent, teacher, admin) that has turned Quick PIN on. Identifier is
 * the email, username or school/user ID. Only the chosen account type is searched. Same session
 * (15-minute access token + 1-year refresh cookie) as a password sign-in.
 */
router.post("/pin-signin", requireTrustedOrigin, pinPerIp, pinPerIdentifier, async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  try {
    const userType = typeof req.body?.userType === "string" ? req.body.userType.toLowerCase() : "student";
    const identifier = typeof req.body?.identifier === "string" ? req.body.identifier : "";
    const pin = typeof req.body?.pin === "string" ? req.body.pin.trim() : "";
    if (!["student", "parent", "teacher", "admin"].includes(userType)) {
      return res.status(400).json({ success: false, message: "Choose an account type" });
    }
    const account = await verifyPinSignIn({ userType, identifier, pin });
    const role = userType === "admin" ? account.role || "admin" : userType;
    const token = await issueSession(req, res, { id: account._id, userType, role, method: "pin" });
    touch({ id: String(account._id), userType }, req);
    // Same shape as the password sign-in: parents get their children for the post-sign-in routing.
    if (userType === "parent") {
      account.children = await require("../models/Student").find({ parentId: account._id }).select("-__v").lean();
    }
    return res.json({ success: true, message: "Login successful", data: account, token, userType, role, method: "pin" });
  } catch (e) {
    if (e.status && e.status < 500) return res.status(e.status).json({ success: false, message: e.message, code: e.code });
    console.error("pin sign-in failed:", e.message);
    return res.status(500).json({ success: false, message: "Sign-in failed. Please try again." });
  }
});

module.exports = router;
