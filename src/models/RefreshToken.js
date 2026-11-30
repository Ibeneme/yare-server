const mongoose = require("mongoose");

/**
 * Server-side record of each refresh token. Only a SHA-256 hash of the token is stored, so a
 * database leak doesn't expose usable tokens.
 *
 * Tokens rotate: every refresh revokes the presented token and issues a new one in the same
 * `familyId`. Presenting an already-rotated token is a sign of theft, so the whole family
 * (that device's session) is revoked.
 */
const refreshTokenSchema = new mongoose.Schema(
  {
    tokenHash: { type: String, required: true, unique: true },
    familyId: { type: String, required: true, index: true },
    userId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
    userType: { type: String, enum: ["admin", "teacher", "student", "parent"], required: true },
    expiresAt: { type: Date, required: true },
    revokedAt: { type: Date, default: null },
    /** rotated | logout | logout_all | reuse_detected | password_changed | account_disabled */
    revokedReason: { type: String, default: null },
    replacedByHash: { type: String, default: null },
    lastUsedAt: { type: Date, default: null },
    userAgent: { type: String, maxlength: 300 },
    ip: { type: String, maxlength: 64 },
  },
  { timestamps: true }
);

// MongoDB deletes records automatically once they expire.
refreshTokenSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
refreshTokenSchema.index({ userId: 1, userType: 1, revokedAt: 1 });

module.exports = mongoose.model("RefreshToken", refreshTokenSchema);
