const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");

const { Schema } = mongoose;

const TeacherSchema = new Schema(
  {
    avatarUrl: { type: String, default: "" },
    // Identity
    firstName: { type: String, required: true, trim: true },
    lastName: { type: String, required: true, trim: true },
    email: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
      index: true,
    },
    password: { type: String, select: false }, // opt in with .select("+password")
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
    classIds: [{ type: String }], // could be ObjectId if classes are separate model
   
    // Relationships
    subjectIds: [{ type: Schema.Types.ObjectId, ref: "Subject" }],
    gradeIds: [{ type: Schema.Types.ObjectId, ref: "Grade" }],


    
    // Roles & Metadata
    userType: {
      type: String,
      enum: ["teacher", "admin", "superadmin"],
      default: "teacher",
      index: true,
    },
    certifications: [{ type: String }],
    skills: [{ type: String }],
    languages: [{ type: String }],
    educationBackground: { type: String },

    // Status
    isSuspended: { type: Boolean, default: false },
    inClass: { type: Boolean, default: false },
    reported: { type: Boolean, default: false },

    // Reporting
    reports: [
      {
        reporterUserType: {
          type: String,
          enum: ["student", "parent", "admin", "teacher"],
          required: true,
        },
        reporterId: {
          type: Schema.Types.ObjectId,
          required: true,
          refPath: "reports.reporterUserType",
        },
        reportText: { type: String, required: true },
      },
    ],
  },
  {
    timestamps: true,
  }
);

// 🔐 Hash password before saving
// Every account gets a school/user ID it can sign in with.
TeacherSchema.pre("save", async function (next) {
  if (this.schoolId) return next();
  try {
    const { generateUniqueSchoolId } = require("../services/schoolId.service");
    this.schoolId = await generateUniqueSchoolId();
  } catch (e) {
    console.error("ID generation failed:", e.message); // backfilled at next start
  }
  next();
});

TeacherSchema.pre("save", async function (next) {
  if (!this.isModified("password") || !this.password) return next();
  try {
    const salt = await bcrypt.genSalt(12);
    this.password = await bcrypt.hash(this.password, salt);
    next();
  } catch (error) {
    next(error);
  }
});

// 🔍 Compare password method
TeacherSchema.methods.matchPassword = async function (enteredPassword) {
  if (!this.password || typeof enteredPassword !== "string") return false;
  return await bcrypt.compare(enteredPassword, this.password);
};

module.exports = mongoose.model("Teacher", TeacherSchema);