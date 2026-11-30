const express = require("express");
const Admin = require("../models/Admin");
const sendEmail = require("../services/mail.service");
const {
  protect,
  authorizeRoles,
} = require("../middlewares/adminAuth.middleware");
const Department = require("../models/Department");
const Course = require("../models/Course");
const Teacher = require("../models/Teacher");
const Student = require("../models/Student");
const Parent = require("../models/Parent");
const router = express.Router();
const { generateResetToken, verifyResetToken, bearer } = require("../services/token.service");
const { issueSession, revokeAllForUser } = require("../services/session.service");
const { createWithUsername, releaseUsernames, normalizeUsername, usernameProblem } = require("../services/username.service");
const { createOtp, verifyOtp, consumeOtp } = require("../services/otp.service");

const str = (v) => (typeof v === "string" ? v : "");
const normEmail = (v) => str(v).toLowerCase().trim();
const GENERIC_CODE_SENT = "If an admin account exists for that email, we've sent a 6-digit code.";
const MODELS = { admin: Admin, teacher: Teacher, student: Student, parent: Parent };
const authMiddleware = require("../middlewares/auth.middleware");
const { requireRoles } = authMiddleware;


// === VERIFY TOKEN ROUTE ===
router.get("/verify-token", protect, async (req, res) => {
  try {
    // req.user is populated by the protect middleware
    const admin = await Admin.findOne({ _id: req.user.id, isDeleted: false }).select("-password");

    if (!admin) {
      return res.status(404).json({ success: false, message: "Admin not found or deleted" });
    }

    return res.status(200).json({
      success: true,
      message: "Token is valid",
      data: {
        user: {
          _id: admin._id,
          email: admin.email,
          role: admin.role,
          firstName: admin.firstName,
          lastName: admin.lastName,
          userType: "admin", // Explicit type mapping for frontend comparison
        },
        userType: "admin",
      },
    });
  } catch (err) {
    console.error("Verify token error:", err.message);
    return res.status(500).json({ success: false, message: "Server error during token verification" });
  }
});

router.post("/login", async (req, res) => {
  const email = normEmail(req.body.email);
  const password = str(req.body.password);
  if (!email || !password) return res.status(400).json({ success: false, message: "Email and password are required" });
  try {
    const admin = await Admin.findOne({ email }).select("+password");
    const ok = admin && !admin.isDeleted && !admin.isSuspended && (await admin.matchPassword(password));
    if (!ok) return res.status(401).json({ success: false, message: "Invalid email or password" });
    return res.json({
      success: true,
      _id: admin._id,
      email: admin.email,
      role: admin.role,
      firstName: admin.firstName,
      lastName: admin.lastName,
      // userType stays "admin" for Super Admins so existing admin checks pass; `role` carries "superadmin".
      token: await issueSession(req, res, { id: admin._id, userType: "admin", role: admin.role }),
    });
  } catch (err) {
    console.error("Login error:", err.message);
    res.status(500).json({ success: false, message: "Login failed" });
  }
});

router.post("/forgot-password", async (req, res) => {
  const email = normEmail(req.body.email);
  if (!email) return res.status(400).json({ success: false, message: "Email is required" });
  try {
    const admin = await Admin.findOne({ email }).select("isDeleted isSuspended").lean();
    if (admin && !admin.isDeleted && !admin.isSuspended) {
      const otpCode = await createOtp({ email, purpose: "reset", userType: "admin" });
      await sendEmail(email, "Your code to reset your Yare password", `Your code is: ${otpCode}. It expires in 30 minutes. If you didn't ask for this, ignore this email.`);
    }
    res.status(200).json({ success: true, message: GENERIC_CODE_SENT });
  } catch (err) {
    console.error("Admin reset code error:", err.message);
    res.status(500).json({ success: false, message: "Could not send code" });
  }
});

router.post("/resend-otp", async (req, res) => {
  const email = normEmail(req.body.email);
  if (!email) return res.status(400).json({ success: false, message: "Email is required" });
  try {
    const admin = await Admin.findOne({ email }).select("isDeleted isSuspended").lean();
    if (admin && !admin.isDeleted && !admin.isSuspended) {
      const otpCode = await createOtp({ email, purpose: "reset", userType: "admin" });
      await sendEmail(email, "Your new code to reset your Yare password", `Your code is: ${otpCode}. It expires in 30 minutes. If you didn't ask for this, ignore this email.`);
    }
    res.status(200).json({ success: true, message: GENERIC_CODE_SENT });
  } catch (err) {
    console.error("Admin reset code error:", err.message);
    res.status(500).json({ success: false, message: "Could not send code" });
  }
});


router.post("/verify-forgot-password", async (req, res) => {
  const email = normEmail(req.body.email);
  try {
    const record = await verifyOtp({ email, purpose: "reset", userType: "admin", code: req.body.otp });
    res.status(200).json({ success: true, resetToken: generateResetToken({ email, userType: "admin", otpId: record._id }) });
  } catch (err) {
    if (err.status === 400) return res.status(400).json({ success: false, message: err.message });
    console.error("OTP verification error:", err.message);
    res.status(500).json({ success: false, message: "Verification failed" });
  }
});

router.post("/reset-password", async (req, res) => {
  const password = str(req.body.password);
  if (password.length < 8) return res.status(400).json({ success: false, message: "Password must be at least 8 characters" });
  let claims;
  try {
    claims = verifyResetToken(bearer(req));
  } catch {
    return res.status(401).json({ success: false, message: "Token expired or invalid." });
  }
  if (claims.userType !== "admin" || (req.body.email && normEmail(req.body.email) !== claims.email)) {
    return res.status(401).json({ success: false, message: "Token expired or invalid." });
  }
  try {
    if (!(await consumeOtp(claims.jti))) return res.status(401).json({ success: false, message: "Reset link already used." });
    const admin = await Admin.findOne({ email: claims.email });
    if (!admin) return res.status(401).json({ success: false, message: "Token expired or invalid." });
    admin.password = password;
    await admin.save();
    await revokeAllForUser(admin._id, "admin", "password_changed");
    res.status(200).json({ success: true, message: "Password reset successful." });
  } catch (err) {
    console.error("Reset password error:", err.message);
    res.status(500).json({ success: false, message: "Reset failed" });
  }
});

router.get("/", protect, async (req, res) => {
  try {
    const admins = await Admin.find({ isDeleted: false });
    //console.log("Fetched admins:", admins);

    res.status(200).json({ success: true, data: admins });
  } catch (err) {
    console.error("Get all admins error:", err?.message || err);
    res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  }
});

router.get("/:userType/:id", authMiddleware, async (req, res) => {
  const { id } = req.params;
  let { userType } = req.params;


  if (!userType || typeof userType !== "string") {
    return res
      .status(400)
      .json({ success: false, message: "Missing or invalid userType" });
  }

  // Normalize userType
  userType = userType.toLowerCase();

  if (userType === "superadmin") {
    userType = "admin";
  }

  // Who may read this profile: admins, the person themself, a parent for their own child,
  // and teachers for students and parents.
  const caller = req.user;
  const isSelf = String(caller.id) === String(id) && caller.userType === userType;
  if (caller.userType !== "admin" && !isSelf) {
    let allowed = caller.userType === "teacher" && ["student", "parent"].includes(userType);
    if (!allowed && caller.userType === "parent" && userType === "student") {
      const ward = await Student.findById(id).select("parentId").lean();
      allowed = Boolean(ward && String(ward.parentId) === String(caller.id));
    }
    if (!allowed) return res.status(403).json({ success: false, message: "Not allowed" });
  }

  try {
    let user = null;
    let notFoundMessage = "";

    switch (userType) {
      case "admin":
        user = await Admin.findOne({ _id: id, isDeleted: false }).select("-password");
        notFoundMessage = "Admin not found";
        break;

      case "student":
        user = await Student.findById(id).select("-password");
        notFoundMessage = "Student not found";
        break;

      case "teacher":
        user = await Teacher.findById(id).select("-password");
        notFoundMessage = "Teacher not found";
        break;

      case "parent":
        user = await Parent.findById(id).select("-password");
        notFoundMessage = "Parent not found";
        break;

      default:
        return res.status(400).json({
          success: false,
          message: `Unsupported userType: ${userType}`,
        });
    }

    if (!user) {
      return res.status(404).json({ success: false, message: notFoundMessage });
    }

    return res.status(200).json({ success: true, data: user });

  } catch (err) {
    console.error(`❗️Error fetching ${userType} by ID:`, err.message);
    return res.status(500).json({ success: false, message: "Could not load profile" });
  }
});

/**
 * Rules for suspending/deleting an account: nobody acts on themselves, the Super Admin can't be
 * suspended or deleted (transfer the role first), and only the Super Admin manages other admins.
 * Returns an error message, or null when allowed.
 */
const guardTarget = async (req, type, id) => {
  if (String(req.user.id) === String(id) && type === req.user.userType) return "You can't do this to your own account";
  if (type !== "admin") return null;
  const target = await Admin.findById(id).select("role").lean();
  if (target?.role === "superadmin") return "The Super Admin can't be suspended or deleted. Transfer the role first.";
  if (req.user.role !== "superadmin") return "Only the Super Admin can suspend or delete admins";
  return null;
};

router.put("/suspend/:id", authMiddleware, requireRoles("admin"), async (req, res) => {
  const userType = str(req.body.userType).toLowerCase();

  if (!userType) {
    return res.status(400).json({
      success: false,
      message: "User type is required (e.g. admin, teacher, student, parent)",
    });
  }

  try {
    const denied = await guardTarget(req, userType, req.params.id);
    if (denied) return res.status(403).json({ success: false, message: denied });
    let entity;
    let modelName;

    switch (userType.toLowerCase()) {
      case "admin":
        entity = await Admin.findById(req.params.id);
        modelName = "Admin";
        break;
      case "department":
        entity = await Department.findById(req.params.id);
        modelName = "Department";
        break;
      case "course":
        entity = await Course.findById(req.params.id);
        modelName = "Course";
        break;
      case "teacher":
        entity = await Teacher.findById(req.params.id);
        modelName = "Teacher";
        break;
      case "student":
        entity = await Student.findById(req.params.id);
        modelName = "Student";
        break;
      case "parent":
        entity = await Parent.findById(req.params.id);
        modelName = "Parent";
        break;
      default:
        return res.status(400).json({
          success: false,
          message: "Invalid user type",
        });
    }

    if (!entity) {
      return res.status(404).json({
        success: false,
        message: `${modelName} not found`,
      });
    }

    entity.isSuspended = !entity.isSuspended;
    await entity.save();
    if (entity.isSuspended && MODELS[userType]) await revokeAllForUser(entity._id, userType, "account_disabled");

    return res.status(200).json({
      success: true,
      message: `${modelName} has been ${
        entity.isSuspended ? "suspended" : "unsuspended"
      }.`,
      data: { _id: entity._id, isSuspended: entity.isSuspended },
    });
  } catch (err) {
    console.error("Error toggling suspension:", err.message);
    return res.status(500).json({
      success: false,
      message: "Server error",
    });
  }
});

router.delete("/delete/:id", authMiddleware, requireRoles("admin"), async (req, res) => {
  const userType = str(req.body.userType).toLowerCase();

  if (!userType) {
    return res.status(400).json({
      success: false,
      message: "User type is required (e.g. admin, teacher, student, parent)",
    });
  }

  try {
    const denied = await guardTarget(req, userType, req.params.id);
    if (denied) return res.status(403).json({ success: false, message: denied });
    let deletedEntity;
    let modelName;

    switch (userType.toLowerCase()) {
      case "admin":
        deletedEntity = await Admin.findByIdAndDelete(req.params.id);
        modelName = "Admin";
        break;
      case "department":
        deletedEntity = await Department.findByIdAndDelete(req.params.id);
        modelName = "Department";
        break;
      case "course":
        deletedEntity = await Course.findByIdAndDelete(req.params.id);
        modelName = "Course";
        break;
      case "teacher":
        deletedEntity = await Teacher.findByIdAndDelete(req.params.id);
        modelName = "Teacher";
        break;
      case "student":
        deletedEntity = await Student.findByIdAndDelete(req.params.id);
        modelName = "Student";
        break;
      case "parent":
        deletedEntity = await Parent.findByIdAndDelete(req.params.id);
        modelName = "Parent";
        break;
      default:
        return res.status(400).json({
          success: false,
          message:
            "Invalid user type. Must be 'admin', 'teacher', 'student', 'parent', 'department', or 'course'",
        });
    }

    if (!deletedEntity) {
      return res.status(404).json({
        success: false,
        message: `${modelName} not found with the provided ID`,
      });
    }

    if (MODELS[userType]) {
      await revokeAllForUser(deletedEntity._id, userType, "account_disabled");
      await releaseUsernames(deletedEntity._id);
    }
    return res.status(200).json({
      success: true,
      message: `${modelName} deleted successfully.`,
    });
  } catch (err) {
    console.error("Delete error:", err.message);
    return res.status(500).json({
      success: false,
      message: "Server error",
    });
  }
});


router.put("/self-update/:id", protect, async (req, res) => {
  if (String(req.user.id) !== String(req.params.id)) {
    return res.status(403).json({ success: false, message: "Forbidden: ID mismatch" });
  }
  const email = normEmail(req.body.email);
  const password = str(req.body.password);
  const currentPassword = str(req.body.currentPassword);
  // `role` is ignored on purpose: an admin can never change their own role (the Super Admin manages roles).
  try {
    const admin = await Admin.findById(req.params.id).select("+password");
    if (!admin) return res.status(404).json({ success: false, message: "Admin not found" });
    if (email || password) {
      if (!(await admin.matchPassword(currentPassword))) {
        return res.status(400).json({ success: false, message: "Enter your current password to change your email or password" });
      }
    }
    if (password && password.length < 8) return res.status(400).json({ success: false, message: "Password must be at least 8 characters" });
    if (email && email !== admin.email) {
      if (await Admin.exists({ email, _id: { $ne: admin._id } })) return res.status(400).json({ success: false, message: "That email is already in use" });
      admin.email = email;
    }
    if (password) admin.password = password;
    await admin.save();
    let token;
    if (password) {
      // Sign out every other device, then keep this one signed in with a fresh session.
      await revokeAllForUser(admin._id, "admin", "password_changed");
      token = await issueSession(req, res, { id: admin._id, userType: "admin", role: admin.role });
    }
    res.status(200).json({
      success: true,
      message: "Admin profile updated successfully",
      data: { _id: admin._id, email: admin.email, role: admin.role },
      ...(token ? { token } : {}),
    });
  } catch (err) {
    console.error("Self-update error:", err.message);
    res.status(500).json({ success: false, message: "Update failed" });
  }
});

// Super Admin only: provision an Admin (or another Super Admin).
router.post("/add-admin", protect, authorizeRoles("superadmin"), async (req, res) => {
  const { email, password, role = "admin", firstName, lastName } = req.body;
  try {
    if (!email || !password || !firstName || !lastName) {
      return res.status(400).json({
        success: false,
        message: "email, password, firstName and lastName are required.",
      });
    }
    if (role !== "admin") {
      return res.status(400).json({
        success: false,
        message: "Only the admin role can be created here. Super Admin is handed over via /api/super-admin/transfer.",
      });
    }
    const normalized = String(email).toLowerCase().trim();
    if (await Admin.findOne({ email: normalized })) {
      return res
        .status(400)
        .json({ success: false, message: "Admin already exists" });
    }
    if (normalizeUsername(req.body.username) && usernameProblem(req.body.username)) {
      return res.status(400).json({ success: false, message: usernameProblem(req.body.username), field: "username" });
    }
    let newAdmin;
    try {
      newAdmin = await createWithUsername(req.body.username, "admin", (_id, username) =>
        Admin.create({ _id, ...(username && { username }), email: normalized, password, role, userType: "admin", superadmin: role === "superadmin", firstName, lastName }),
      );
    } catch (e) {
      if (e.status === 409) return res.status(409).json({ success: false, message: e.message, field: "username" });
      throw e;
    }
    // Never email the plaintext password in clear; tell them to use "forgot password".
    await sendEmail(
      normalized,
      "Your Yare admin account",
      `<p>Hello ${firstName},</p><p>An ${role} account has been created for you on Yare. Your temporary password was shared with you by the Super Admin; please change it after your first sign-in.</p>`
    );
    res.status(201).json({
      success: true,
      message: "Admin added successfully",
      data: {
        _id: newAdmin._id,
        email: newAdmin.email,
        role: newAdmin.role,
        firstName: newAdmin.firstName,
        lastName: newAdmin.lastName,
      },
    });
  } catch (err) {
    console.error("Add admin error:", err.message);
    res.status(500).json({ success: false, message: "Server error" });
  }
});

module.exports = router;
