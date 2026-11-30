// models/Admin.js
const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");

const adminSchema = new mongoose.Schema(
  {
    avatarUrl: { type: String, default: "" },
    email: {
      type: String,
      required: true,
      unique: true,
    },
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
    // Never returned by queries unless asked for with .select("+password").
    password: {
      type: String,
      required: true,
      select: false,
    },
    userType: {
      type: String,
    },
    role: {
      type: String,
      enum: ["superadmin", "admin"],
      default: "admin",
    },
    firstName: {
      type: String,
      required: true,
    },
    lastName: {
      type: String,
      required: true,
    },
    isSuspended: {
      type: Boolean,
      default: false,
    },
    superadmin: {
      type: Boolean,
      default: false,
    },
    isDeleted: {
      type: Boolean,
      default: false,
    },
    deletedAt: Date,
  },
  { timestamps: true }
);

// Hash password before save
// Every account gets a school/user ID it can sign in with.
adminSchema.pre("save", async function (next) {
  if (this.schoolId) return next();
  try {
    const { generateUniqueSchoolId } = require("../services/schoolId.service");
    this.schoolId = await generateUniqueSchoolId();
  } catch (e) {
    console.error("ID generation failed:", e.message); // backfilled at next start
  }
  next();
});

adminSchema.pre("save", async function (next) {
  if (!this.isModified("password")) return next();
  this.password = await bcrypt.hash(this.password, 12);
  next();
});

adminSchema.methods.matchPassword = function (enteredPassword) {
  if (!this.password || typeof enteredPassword !== "string") return Promise.resolve(false);
  return bcrypt.compare(enteredPassword, this.password);
};

module.exports = mongoose.model("Admin", adminSchema);
