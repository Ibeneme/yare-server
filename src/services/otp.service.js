const crypto = require("crypto");
const Otp = require("../models/Otp");

/**
 * One-time codes for registration and password reset.
 * - 6 digits from a cryptographic RNG (not Math.random)
 * - stored as an HMAC, never in plaintext
 * - bound to email + purpose + account type, so a sign-up code can't reset a password
 * - 5 wrong attempts burn the code; it expires after 30 minutes and works once
 */
const MAX_ATTEMPTS = 5;
const TTL_MS = 30 * 60 * 1000;

const key = () => process.env.OTP_SECRET || process.env.JWT_SECRET || "";
const digest = (code) => crypto.createHmac("sha256", key()).update(String(code)).digest("hex");
const norm = (email) => String(email || "").toLowerCase().trim();

/** Creates (or replaces) the code for this email/purpose/type and returns the plain code to email. */
const createOtp = async ({ email, purpose, userType = null }) => {
  const code = String(crypto.randomInt(100000, 1000000));
  await Otp.findOneAndUpdate(
    { email: norm(email), purpose, userType },
    { codeHash: digest(code), attempts: 0, createdAt: new Date(), $unset: { otp: 1 } },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );
  return code;
};

/**
 * Checks a code. Returns the record on success (not yet consumed), or throws a 400 with a
 * generic message. Wrong codes count towards the attempt limit.
 */
const verifyOtp = async ({ email, purpose, userType = null, code }) => {
  const fail = (message = "Invalid or expired code") => Object.assign(new Error(message), { status: 400 });
  const clean = String(code ?? "").trim();
  if (!/^\d{6}$/.test(clean)) throw fail();

  const filter = { email: norm(email), purpose };
  if (userType) filter.userType = userType;
  const record = await Otp.findOne(filter).sort({ createdAt: -1 });
  if (!record || !record.codeHash) throw fail();
  if (Date.now() - record.createdAt.getTime() > TTL_MS || record.attempts >= MAX_ATTEMPTS) {
    await Otp.deleteOne({ _id: record._id });
    throw fail(record.attempts >= MAX_ATTEMPTS ? "Too many attempts. Request a new code." : "Invalid or expired code");
  }

  const a = Buffer.from(digest(clean), "hex");
  const b = Buffer.from(record.codeHash, "hex");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    await Otp.updateOne({ _id: record._id }, { $inc: { attempts: 1 } });
    throw fail();
  }
  return record;
};

/** Deletes a code after it has been used. Returns true if it still existed (single use). */
const consumeOtp = async (id) => (await Otp.deleteOne({ _id: id })).deletedCount === 1;

module.exports = { createOtp, verifyOtp, consumeOtp, MAX_ATTEMPTS };
