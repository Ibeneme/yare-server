const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");

const parentSchema = new mongoose.Schema({
  firstName: { type: String, required: true },
  lastName: { type: String, required: true },
  email: { type: String, required: true, unique: true },
  // Unique across all account types (see services/username.service.js). Lowercase, trimmed.
    username: { type: String, lowercase: true, trim: true, unique: true, sparse: true },
    // Chosen illustrated avatar (validated by services/avatar.service.js). null = default face.
    avatarConfig: { type: Object, default: null },
    // Teen Mode: a playful UI theme for the dashboard and pages (switchable any time in Settings).
    isTeen: { type: Boolean, default: false },
    // Optional cartoon avatar from the Teen Pack (only shown while Teen Mode is on).
    teenAvatar: { type: Object, default: null },
  // School ID (students) / user ID (everyone else): random, never sequential, e.g. "YH-7K3Q9P".
  schoolId: { type: String, uppercase: true, trim: true, unique: true, sparse: true },
  // Optional Quick PIN sign-in (4 digits). Only a peppered bcrypt hash is stored.
  pinHash: { type: String, select: false, default: null },
  quickPinEnabled: { type: Boolean, default: false },
  pinSetAt: { type: Date, default: null },
  pinFailedCount: { type: Number, default: 0, select: false },
  pinLockedUntil: { type: Date, default: null, select: false },
  phoneNumber: { type: String, required: true },
  password: { type: String, required: true, select: false }, // opt in with .select("+password")
  isSuspended: { type: Boolean, default: false },
  reported: { type: Boolean, default: false },
  children: [{ type: mongoose.Schema.Types.ObjectId, ref: "Student" }],
  userType: { type: String, default: "parent" },
  isVerified: { type: Boolean, default: false },
  avatarUrl: { type: String, default: "" },
  // What the parent wants to hear about, and how (see /api/notifications/preferences)
  notificationPrefs: {
    email: { type: Boolean, default: true },
    classReminders: { type: Boolean, default: true },
    feeNotices: { type: Boolean, default: true },
    awards: { type: Boolean, default: true },
    wards: [
      {
        studentId: { type: mongoose.Schema.Types.ObjectId, ref: "Student" },
        classReminders: { type: Boolean, default: true }, // reminders for this child's classes
        joinAlerts: { type: Boolean, default: false }, // tell me when this child joins a live class
      },
    ],
  },
});

// Hash password before saving
// Every account gets a school/user ID it can sign in with.
parentSchema.pre("save", async function (next) {
  if (this.schoolId) return next();
  try {
    const { generateUniqueSchoolId } = require("../services/schoolId.service");
    this.schoolId = await generateUniqueSchoolId();
  } catch (e) {
    console.error("ID generation failed:", e.message); // backfilled at next start
  }
  next();
});

parentSchema.pre("save", async function (next) {
  if (!this.isModified("password")) return next();
  this.password = await bcrypt.hash(this.password, 12);
  next();
});

// Compare passwords
parentSchema.methods.matchPassword = async function (enteredPassword) {
  if (!this.password || typeof enteredPassword !== "string") return false;
  return await bcrypt.compare(enteredPassword, this.password);
};

module.exports = mongoose.model("Parent", parentSchema);
