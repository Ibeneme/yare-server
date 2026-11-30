const Admin = require("../models/Admin");
const { verifyAccessToken, bearer } = require("../services/token.service");

/** Loads the Admin document into req.admin (checks the account is still active on every call). */
const protect = async (req, res, next) => {
  const token = bearer(req);
  if (!token) return res.status(401).json({ success: false, message: "No token", code: "no_token" });
  try {
    const decoded = verifyAccessToken(token);
    if (decoded.userType !== "admin") return res.status(403).json({ success: false, message: "Admins only" });
    const admin = await Admin.findById(decoded.id);
    if (!admin || admin.isSuspended || admin.isDeleted) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }
    req.admin = admin;
    req.user = { id: String(admin._id), userType: "admin", role: admin.role };
    next();
  } catch (err) {
    const expired = err && err.name === "TokenExpiredError";
    return res.status(401).json({ success: false, message: "Unauthorized", code: expired ? "token_expired" : "invalid_token" });
  }
};

const authorizeRoles = (...roles) => (req, res, next) => {
  if (!roles.includes(req.admin?.role)) {
    return res.status(403).json({ success: false, message: "Access denied: insufficient role" });
  }
  next();
};

const superAdminOnly = authorizeRoles("superadmin");
const adminOrSuperAdmin = authorizeRoles("admin", "superadmin");

module.exports = { protect, authorizeRoles, superAdminOnly, adminOrSuperAdmin };
