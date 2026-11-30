const { verifyAccessToken, bearer } = require("../services/token.service");
const { touch } = require("../services/activity.service");

/**
 * Verifies the Bearer access token and sets req.user = { id, userType, role }.
 * Super Admins carry userType "admin" (so every admin-only check passes) plus role "superadmin".
 * An expired token returns 401 with code "token_expired": the web app then refreshes silently.
 */
const authMiddleware = (req, res, next) => {
  const token = bearer(req);
  if (!token) return res.status(401).json({ error: "Authorization token missing or malformed", code: "no_token" });
  try {
    const d = verifyAccessToken(token);
    req.user = { id: d.id, userType: d.userType, role: d.role || d.userType };
    touch(req.user, req); // Ranks & Badges: active days and parent check-ins (best effort)
    return next();
  } catch (err) {
    const expired = err && err.name === "TokenExpiredError";
    return res.status(401).json({ error: expired ? "Token expired" : "Invalid token", code: expired ? "token_expired" : "invalid_token" });
  }
};

/** Sets req.user when a valid token is present, but never blocks (for public routes that adapt to admins). */
authMiddleware.optional = (req, _res, next) => {
  const token = bearer(req);
  if (token) {
    try {
      const d = verifyAccessToken(token);
      req.user = { id: d.id, userType: d.userType, role: d.role || d.userType };
    } catch {
      /* public route: ignore bad tokens */
    }
  }
  next();
};

/** Use after authMiddleware. Allowed: "superadmin" | "admin" | "teacher" | "student" | "parent". */
authMiddleware.requireRoles =
  (...allowed) =>
  (req, res, next) => {
    const role = req.user?.role;
    const ok = allowed.includes(role) || (role === "superadmin" && allowed.includes("admin"));
    if (!ok) return res.status(403).json({ error: "You do not have permission to do this" });
    next();
  };

/** Shorthands for route files. */
authMiddleware.adminOnly = [authMiddleware, authMiddleware.requireRoles("admin")];
authMiddleware.staffOnly = [authMiddleware, authMiddleware.requireRoles("admin", "teacher")];

module.exports = authMiddleware;
