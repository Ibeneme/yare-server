const mongoose = require("mongoose");

/**
 * Usage analytics, aggregated per day so storage stays small and queries stay fast.
 * One row per (day, type, key, role, user):
 *  - type "page"     key = a normalised route like "/app/classes/:id"
 *  - type "feature"  key = a feature id like "code_sandbox"
 *  - type "login"    key = "login"
 * `count` is how many times it happened that day; `lastAt` is the most recent time.
 */
const schema = new mongoose.Schema(
  {
    day: { type: String, required: true }, // YYYY-MM-DD (Africa/Lagos)
    type: { type: String, enum: ["page", "feature", "login"], required: true },
    key: { type: String, required: true, maxlength: 120 },
    role: { type: String, enum: ["student", "parent", "teacher", "admin"], required: true },
    userId: { type: mongoose.Schema.Types.ObjectId, required: true },
    email: { type: String, default: "" }, // lower-cased; used to apply the exclusion list
    name: { type: String, default: "" },
    count: { type: Number, default: 0 },
    lastAt: { type: Date, default: Date.now },
    at: { type: Date, default: Date.now }, // when the row was first created (retention)
  },
  { versionKey: false },
);

schema.index({ day: 1, type: 1, key: 1, role: 1, userId: 1 }, { unique: true });
schema.index({ type: 1, day: 1, role: 1 });
schema.index({ userId: 1, type: 1, lastAt: -1 });

module.exports = mongoose.model("AnalyticsDaily", schema);
