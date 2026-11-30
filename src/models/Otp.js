const mongoose = require("mongoose");

/**
 * Emailed one-time codes. Only an HMAC of the code is stored; codes are tied to a purpose
 * ("register" | "reset") and account type, allow a few attempts, and expire after 30 minutes.
 */
const otpSchema = new mongoose.Schema({
  email: { type: String, required: true, lowercase: true, trim: true },
  purpose: { type: String, enum: ["register", "reset"], default: "reset" },
  userType: { type: String, default: null },
  codeHash: { type: String },
  /** Legacy plaintext field from older records; never written any more. */
  otp: { type: String, select: false },
  attempts: { type: Number, default: 0 },
  createdAt: { type: Date, default: Date.now, expires: 1800 }, // 30 minutes TTL
});

otpSchema.index({ email: 1, purpose: 1, userType: 1 });

module.exports = mongoose.model("Otp", otpSchema);
