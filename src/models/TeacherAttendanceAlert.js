const mongoose = require("mongoose");

/**
 * An attendance anomaly for a teacher:
 *  - no_show        nobody from the teaching side opened a scheduled session in time
 *  - wrong_section  a teacher tried to join/start a class section they are not assigned to
 * One row per (reason, class, session, teacher) so the same problem is never alerted twice.
 */
const schema = new mongoose.Schema(
  {
    reason: { type: String, enum: ["no_show", "wrong_section"], required: true },
    teacherId: { type: mongoose.Schema.Types.ObjectId, ref: "Teacher", required: true },
    teacherName: { type: String, default: "" },
    teacherEmail: { type: String, default: "" },
    classId: { type: mongoose.Schema.Types.ObjectId, ref: "Class", required: true },
    classTitle: { type: String, default: "" },
    subjectName: { type: String, default: "" },
    /** The scheduled start of the session (no_show) or the section being entered (wrong_section). */
    scheduledAt: { type: Date, required: true },
    /** wrong_section only: who is assigned to the class. */
    assignedTeacherName: { type: String, default: "" },
    detail: { type: String, default: "" },
    sessionKey: { type: String, required: true },
    emailStatus: { type: String, enum: ["pending", "sent", "failed", "skipped"], default: "pending" },
    emailedAt: { type: Date, default: null },
    emailError: { type: String, default: "" },
    emailedTo: { type: [String], default: [] },
    resolved: { type: Boolean, default: false },
    resolvedAt: { type: Date, default: null },
  },
  { timestamps: true, versionKey: false },
);

schema.index({ sessionKey: 1, reason: 1, teacherId: 1 }, { unique: true });
schema.index({ createdAt: -1 });

module.exports = mongoose.model("TeacherAttendanceAlert", schema);
