const express = require("express");
const router = express.Router();
const Student = require("../models/Student");
const Parent = require("../models/Parent");
const Teacher = require("../models/Teacher");
const Admin = require("../models/Admin");
const { verifyToken } = require("../services/token.service");
const auth = require("../middlewares/auth.middleware");
const { revokeAllForUser, issueSession } = require("../services/session.service");
const { setUsername } = require("../services/username.service");
const { setPin, disablePin } = require("../services/pin.service");
const { generateUniqueSchoolId } = require("../services/schoolId.service");
const { normalizeAvatar, normalizeTeenAvatar } = require("../services/avatar.service");

/** The only fields a user may change about themselves here (everything else is managed elsewhere). */
const SELF_EDITABLE = ["firstName", "lastName", "phoneNumber", "avatar", "bio"];
const pickEditable = (body) =>
  Object.fromEntries(SELF_EDITABLE.filter((k) => typeof body?.[k] === "string").map((k) => [k, body[k].trim().slice(0, 300)]));

const MODELS = { student: Student, parent: Parent, teacher: Teacher, admin: Admin };

/** POST /api/accounts/change-password { currentPassword, newPassword } for any signed-in role. */
router.post("/change-password", auth, async (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  if (!currentPassword || !newPassword) return res.status(400).json({ success: false, message: "Current and new password are required" });
  if (String(newPassword).length < 8) return res.status(400).json({ success: false, message: "New password must be at least 8 characters" });
  if (newPassword === currentPassword) return res.status(400).json({ success: false, message: "Choose a password you have not used just now" });
  const Model = MODELS[req.user.userType];
  const user = Model && (await Model.findById(req.user.id).select("+password"));
  if (!user) return res.status(404).json({ success: false, message: "Account not found" });
  if (!(await user.matchPassword(currentPassword))) return res.status(400).json({ success: false, message: "Your current password is not correct" });
  user.password = newPassword; // hashed by the model's pre-save hook
  await user.save();
  // Sign out every device, then start a fresh session for this one.
  await revokeAllForUser(user._id, req.user.userType, "password_changed");
  const token = await issueSession(req, res, { id: user._id, userType: req.user.userType, role: req.user.role, countLogin: false });
  res.json({ success: true, message: "Password changed. Other devices have been signed out.", token });
});

router.get("/me", async (req, res) => {
  try {
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return res.status(401).json({
        success: false,
        message: "No token provided or malformed authorization header",
      });
    }

    const token = authHeader.split(" ")[1];
    const decoded = verifyToken(token);

    if (!decoded || !decoded.id || !decoded.userType) {
      return res.status(401).json({ success: false, message: "Invalid token" });
    }

    const { id: userId, userType } = decoded;
    let students = [];

    // ========== IF USER IS A STUDENT ==========
    if (userType === "student") {
      const student = await Student.findById(userId)
        .select("-password")
        .populate("subjects") // <-- populate subjects here
        .lean();

      if (!student) {
        return res
          .status(404)
          .json({ success: false, message: "Student not found" });
      }

      students = [student];
    }

    // ========== IF USER IS A PARENT ==========
    else if (userType === "parent") {
      const parent = await Parent.findById(userId).lean();

      if (!parent) {
        return res
          .status(404)
          .json({ success: false, message: "Parent not found" });
      }

      students = await Student.find({ _id: { $in: parent.children } })
        .select("-password")
        .populate("subjects") // <-- populate subjects here
        .lean();
    }

    // ========== INVALID USER TYPE ==========
    else {
      return res
        .status(400)
        .json({ success: false, message: "Invalid user type" });
    }

    return res.status(200).json({
      success: true,
      userType,
      data: students,
    });
  } catch (error) {
    console.error("❌ Error in /accounts/me:", error);
    return res
      .status(500)
      .json({ success: false, message: "Internal server error" });
  }
});
// -------------------- UPDATE USER DETAILS --------------------
router.put("/update", async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return res.status(401).json({
        success: false,
        message: "No token provided or malformed authorization header",
      });
    }

    const token = authHeader.split(" ")[1];
    const decoded = verifyToken(token);
    if (!decoded || !decoded.id || !decoded.userType) {
      return res.status(401).json({ success: false, message: "Invalid token" });
    }

    const { id: userId, userType } = decoded;
    // Allowlist: a user can't set isPaid, trial dates, parentId, password, etc. on themselves.
    const updateData = pickEditable(req.body);
    // Anyone can switch Teen Mode here too (boolean only).
    if (typeof req.body?.isTeen === "boolean") updateData.isTeen = req.body.isTeen;
    if (!Object.keys(updateData).length) {
      return res.status(400).json({ success: false, message: "Nothing to update" });
    }

    let updatedUser;
    if (userType === "student") {
      updatedUser = await Student.findByIdAndUpdate(userId, { $set: updateData }, {
        new: true,
        runValidators: true,
      }).lean();
      if (!updatedUser)
        return res
          .status(404)
          .json({ success: false, message: "Student not found" });
    } else if (userType === "parent") {
      updatedUser = await Parent.findByIdAndUpdate(userId, { $set: updateData }, {
        new: true,
        runValidators: true,
      }).lean();
      if (!updatedUser)
        return res
          .status(404)
          .json({ success: false, message: "Parent not found" });
    } else {
      return res
        .status(400)
        .json({ success: false, message: "Invalid user type" });
    }

    return res.status(200).json({ success: true, userType, data: updatedUser });
  } catch (error) {
    console.error("❌ Error in /accounts/update:", error);
    return res
      .status(500)
      .json({ success: false, message: "Internal server error" });
  }
});

// ───────────── Identity: username, school ID, Quick PIN ─────────────

const sendError = (res, e, fallback) => {
  if (e && e.status && e.status < 500) return res.status(e.status).json({ success: false, message: e.message });
  console.error(fallback, e && e.message);
  return res.status(500).json({ success: false, message: fallback });
};

/** GET /api/accounts/identity: username, school/user ID and Quick PIN status for the signed-in user. */
router.get("/identity", auth, async (req, res) => {
  try {
    const Model = MODELS[req.user.userType];
    const fields = "username schoolId quickPinEnabled pinSetAt email avatarConfig isTeen teenAvatar";
    let doc = Model && (await Model.findById(req.user.id).select(fields).lean());
    if (!doc) return res.status(404).json({ success: false, message: "Account not found" });
    // Older accounts get their school/user ID the first time they look.
    if (!doc.schoolId) {
      const schoolId = await generateUniqueSchoolId();
      await Model.updateOne({ _id: req.user.id, $or: [{ schoolId: null }, { schoolId: { $exists: false } }] }, { $set: { schoolId } });
      doc = await Model.findById(req.user.id).select(fields).lean();
    }
    res.json({
      success: true,
      data: {
        userType: req.user.userType,
        username: doc.username || null,
        email: doc.email,
        schoolId: doc.schoolId || null,
        quickPinEnabled: Boolean(doc.quickPinEnabled),
        pinSetAt: doc.pinSetAt || null,
        avatarConfig: doc.avatarConfig || null,
        // Teen Mode (UI theme): on by default for students, off for everyone else until switched on.
        isTeen: req.user.userType === "student" ? doc.isTeen !== false : doc.isTeen === true,
        teenAvatar: doc.teenAvatar || null,
      },
    });
  } catch (e) {
    sendError(res, e, "Could not load your account details");
  }
});

/** PUT /api/accounts/avatar { avatar }: save your illustrated avatar (or null to reset). */
router.put("/avatar", auth, async (req, res) => {
  try {
    const Model = MODELS[req.user.userType];
    if (!Model) return res.status(400).json({ success: false, message: "Invalid account" });
    const avatarConfig = normalizeAvatar(req.body ? req.body.avatar : undefined, req.user.userType);
    const doc = await Model.findByIdAndUpdate(req.user.id, { $set: { avatarConfig } }, { new: true }).select("avatarConfig").lean();
    if (!doc) return res.status(404).json({ success: false, message: "Account not found" });
    res.json({ success: true, message: avatarConfig ? "Avatar saved" : "Avatar reset", data: { avatarConfig: doc.avatarConfig || null } });
  } catch (e) {
    sendError(res, e, "Could not save your avatar");
  }
});

// ───────────── Teen Mode (every role) ─────────────
// Teen Mode is a UI theme for the dashboard and pages; the cartoon avatar is an optional extra.

/** PUT /api/accounts/teen-mode { isTeen: boolean }: switch Teen Mode on or off. */
router.put("/teen-mode", auth, async (req, res) => {
  if (typeof req.body?.isTeen !== "boolean") return res.status(400).json({ success: false, message: "isTeen must be true or false" });
  try {
    const Model = MODELS[req.user.userType];
    if (!Model) return res.status(400).json({ success: false, message: "Invalid account" });
    const doc = await Model.findByIdAndUpdate(req.user.id, { $set: { isTeen: req.body.isTeen } }, { new: true }).select("isTeen").lean();
    if (!doc) return res.status(404).json({ success: false, message: "Account not found" });
    res.json({ success: true, message: doc.isTeen ? "Teen Mode is on" : "Teen Mode is off", data: { isTeen: doc.isTeen } });
  } catch (e) {
    sendError(res, e, "Could not change Teen Mode");
  }
});

/** PUT /api/accounts/teen-avatar { teenAvatar }: save the cartoon avatar (null = use the standard avatar). */
router.put("/teen-avatar", auth, async (req, res) => {
  try {
    const Model = MODELS[req.user.userType];
    if (!Model) return res.status(400).json({ success: false, message: "Invalid account" });
    const teenAvatar = normalizeTeenAvatar(req.body ? req.body.teenAvatar : undefined);
    const doc = await Model.findByIdAndUpdate(req.user.id, { $set: { teenAvatar } }, { new: true }).select("teenAvatar").lean();
    if (!doc) return res.status(404).json({ success: false, message: "Account not found" });
    res.json({ success: true, message: "Cartoon avatar saved", data: { teenAvatar: doc.teenAvatar || null } });
  } catch (e) {
    sendError(res, e, "Could not save your cartoon avatar");
  }
});

/** PUT /api/accounts/username { username }: set or change your own username. */
router.put("/username", auth, async (req, res) => {
  try {
    const Model = MODELS[req.user.userType];
    if (!Model) return res.status(400).json({ success: false, message: "Invalid account" });
    const username = await setUsername(Model, req.user.userType, req.user.id, req.body?.username);
    res.json({ success: true, message: "Username saved", data: { username } });
  } catch (e) {
    sendError(res, e, "Could not save your username");
  }
});


/** POST /api/accounts/pin { pin, confirmPin, currentPin?, currentPassword? }: set or change the Quick PIN. */
router.post("/pin", auth, async (req, res) => {
  try {
    const b = req.body || {};
    const str = (v) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : undefined);
    const data = await setPin(req.user.userType, req.user.id, {
      pin: str(b.pin),
      confirmPin: str(b.confirmPin),
      currentPin: str(b.currentPin),
      currentPassword: str(b.currentPassword),
    });
    res.json({ success: true, message: "Quick PIN saved. You can now sign in with it.", data });
  } catch (e) {
    sendError(res, e, "Could not save your PIN");
  }
});

/** DELETE /api/accounts/pin { currentPin? | currentPassword? }: turn Quick PIN off. */
router.delete("/pin", auth, async (req, res) => {
  try {
    const b = req.body || {};
    const str = (v) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : undefined);
    const data = await disablePin(req.user.userType, req.user.id, { currentPin: str(b.currentPin), currentPassword: str(b.currentPassword) });
    res.json({ success: true, message: "Quick PIN turned off", data });
  } catch (e) {
    sendError(res, e, "Could not turn off your PIN");
  }
});

module.exports = router;
