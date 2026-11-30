const mongoose = require("mongoose");

/**
 * One row per meaningful thing someone did on the platform. Ranks & Badges are worked out
 * from these (see services/rank.service.js), so they always reflect real activity.
 *
 * kind:
 *  - active_day       signed in / used the app that day (one per user per day)
 *  - class_joined     student joined a live class session (one per session)
 *  - session_hosted   teacher/admin opened a live class session as host (one per session)
 *  - resource_shared  teacher uploaded a study material
 *  - ward_checked     parent looked at their child's classes, schedule or progress (one per day)
 *  - renewal_missed   a child's subscription lapsed into view-only (logged for the parent)
 *  - renewal_early    parent renewed while the child's current plan was still running
 *  - class_participated  student raised a hand or chatted in a live class (one per class per day)
 *  - sandbox_run      ran code in the Code Sandbox (one per mode per day)
 *
 * `key` makes repeats idempotent: e.g. "class:<classId>:<2026-11-30T09:00>" for a session.
 */
const activityEventSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, required: true },
    userType: { type: String, enum: ["student", "parent", "teacher", "admin"], required: true },
    kind: {
      type: String,
      enum: [
        "active_day", "class_joined", "session_hosted", "resource_shared", "ward_checked",
        "renewal_missed", "renewal_early", "class_participated", "sandbox_run",
      ],
      required: true,
    },
    key: { type: String, required: true },
    day: { type: String, required: true }, // YYYY-MM-DD (server time zone, Africa/Lagos)
    classId: { type: mongoose.Schema.Types.ObjectId, default: null },
    subjectId: { type: mongoose.Schema.Types.ObjectId, default: null },
    /** Session start this event belongs to (for live-class events). */
    sessionStart: { type: Date, default: null },
    /** class_joined: joined before the start time. session_hosted: opened within the on-time window. */
    early: { type: Boolean, default: false },
    onTime: { type: Boolean, default: false },
    at: { type: Date, default: Date.now },
  },
  { versionKey: false },
);

activityEventSchema.index({ userId: 1, kind: 1, key: 1 }, { unique: true });
activityEventSchema.index({ userId: 1, kind: 1, at: -1 });
activityEventSchema.index({ classId: 1, kind: 1, sessionStart: 1 });

module.exports = mongoose.model("ActivityEvent", activityEventSchema);
