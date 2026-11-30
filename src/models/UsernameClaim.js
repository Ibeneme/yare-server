const mongoose = require("mongoose");

/**
 * Usernames are unique across every account type (students, parents, teachers, admins).
 * Each account collection has its own unique index, and this registry — keyed by the username
 * itself — makes the cross-collection check atomic: claiming a name is a single insert.
 */
const usernameClaimSchema = new mongoose.Schema(
  {
    _id: { type: String }, // the normalized username
    userId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
    userType: { type: String, enum: ["student", "parent", "teacher", "admin"], required: true },
  },
  { timestamps: true, versionKey: false },
);

module.exports = mongoose.model("UsernameClaim", usernameClaimSchema);
