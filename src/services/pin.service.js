const crypto = require("crypto");
const bcrypt = require("bcryptjs");

/** All four account types can use Quick PIN; each lookup stays inside one collection. */
const MODELS = {
  student: () => require("../models/Student"),
  parent: () => require("../models/Parent"),
  teacher: () => require("../models/Teacher"),
  admin: () => require("../models/Admin"),
};
const modelFor = (userType) => {
  const m = MODELS[String(userType || "").toLowerCase()];
  return m ? m() : null;
};
const { normalizeSchoolId } = require("./schoolId.service");
const { normalizeUsername } = require("./username.service");

/**
 * Quick PIN sign-in for every account type (optional; the password stays the main way in).
 *
 * A 4-digit PIN has only 10,000 values, so it is protected in depth:
 *  - stored as bcrypt( HMAC(server secret, studentId:PIN) ) — useless without the server secret,
 *    and different for every student even when two pick the same PIN;
 *  - per-account lockout: 5 wrong PINs lock it for 15 minutes, doubling each round (max 24 h);
 *    after 20 wrong PINs in a row the PIN is switched off until the student signs in with their
 *    password and sets a new one;
 *  - per-IP and per-identifier rate limits in app.js;
 *  - the same reply for "no such student", "no PIN set" and "wrong PIN".
 */

const LOCK_EVERY = 5;
const LOCK_BASE_MS = 15 * 60_000;
const LOCK_MAX_MS = 24 * 60 * 60_000;
const DISABLE_AFTER = 20;

const pepper = () => process.env.OTP_SECRET || process.env.JWT_SECRET || "";
const peppered = (accountId, pin) => crypto.createHmac("sha256", pepper()).update(`${accountId}:${pin}`).digest("hex");

// Used when there's no account, so a miss takes as long as a real check.
const DUMMY_HASH = bcrypt.hashSync("dummy-pin-for-timing", 10);

/** Returns null when the PIN is acceptable, otherwise why not. */
const pinProblem = (pin) => {
  if (typeof pin !== "string" || !/^\d{4}$/.test(pin)) return "Your PIN must be exactly 4 digits";
  if (/^(\d)\1{3}$/.test(pin)) return "Pick a PIN that isn't the same digit four times";
  const d = pin.split("").map(Number);
  const steps = d.slice(1).map((x, i) => x - d[i]);
  if (steps.every((s) => s === 1) || steps.every((s) => s === -1)) return "Pick a PIN that isn't a straight run like 1234";
  if (pin[0] === pin[2] && pin[1] === pin[3]) return "Pick a PIN that isn't a repeated pair like 1212";
  return null;
};

const hashPin = (studentId, pin) => bcrypt.hash(peppered(String(studentId), pin), 10);
const comparePin = (studentId, pin, hash) =>
  typeof pin === "string" && hash ? bcrypt.compare(peppered(String(studentId), pin), hash) : Promise.resolve(false);

/** Turns what someone typed into a lookup: email, school/user ID or username. */
const identifierQuery = (raw) => {
  const v = typeof raw === "string" ? raw.trim() : "";
  if (!v || v.length > 200) return null;
  if (v.includes("@") && !v.startsWith("@")) return { email: v.toLowerCase() };
  const schoolId = normalizeSchoolId(v);
  if (schoolId) return { schoolId };
  const username = normalizeUsername(v);
  if (/^[a-z][a-z0-9._]{2,19}$/.test(username)) return { username };
  return null;
};

const fail = (status, message, code) => Object.assign(new Error(message), { status, code });
const GENERIC = "Those details don't match. Check your email, username or ID and PIN.";
const LOCKED = "Too many attempts. Please wait a few minutes, or sign in with your password.";

/** Records a wrong PIN and applies the lockout rules. */
const registerFailure = async (Model, accountId) => {
  const s = await Model.findOneAndUpdate({ _id: accountId }, { $inc: { pinFailedCount: 1 } }, { new: true }).select("+pinFailedCount");
  const n = s?.pinFailedCount || 0;
  if (n >= DISABLE_AFTER) {
    await Model.updateOne({ _id: accountId }, { $set: { quickPinEnabled: false, pinHash: null, pinLockedUntil: null, pinFailedCount: 0 } });
    return;
  }
  if (n > 0 && n % LOCK_EVERY === 0) {
    const ms = Math.min(LOCK_BASE_MS * 2 ** (n / LOCK_EVERY - 1), LOCK_MAX_MS);
    await Model.updateOne({ _id: accountId }, { $set: { pinLockedUntil: new Date(Date.now() + ms) } });
  }
};

/**
 * Checks account type + identifier + PIN. Only the chosen account type's collection is searched.
 * Resolves to the account document (secrets removed) or throws { status: 401 | 403 | 429 }.
 */
const verifyPinSignIn = async ({ userType, identifier, pin }) => {
  const Model = modelFor(userType);
  const q = identifierQuery(identifier);
  const pinOk = typeof pin === "string" && /^\d{4}$/.test(pin);
  const student = Model && q && pinOk ? await Model.findOne(q).select("+pinHash +pinFailedCount +pinLockedUntil") : null;

  if (!student || student.isDeleted || !student.quickPinEnabled || !student.pinHash) {
    await bcrypt.compare("x", DUMMY_HASH); // same timing as a real check
    throw fail(401, GENERIC, "invalid_pin");
  }
  if (student.pinLockedUntil && student.pinLockedUntil.getTime() > Date.now()) {
    throw fail(429, LOCKED, "pin_locked");
  }
  if (!(await comparePin(student._id, pin, student.pinHash))) {
    await registerFailure(Model, student._id);
    throw fail(401, GENERIC, "invalid_pin");
  }
  if (student.isSuspended) throw fail(403, "This account has been suspended. Please contact support.", "suspended");

  await Model.updateOne({ _id: student._id }, { $set: { pinFailedCount: 0, pinLockedUntil: null } });
  const clean = student.toObject();
  delete clean.pinHash;
  delete clean.pinFailedCount;
  delete clean.pinLockedUntil;
  delete clean.password;
  delete clean.__v;
  return clean;
};

/**
 * Sets or changes a PIN. When a PIN already exists the caller must prove it's them
 * with the current PIN or their account password.
 */
const setPin = async (userType, studentId, { pin, confirmPin, currentPin, currentPassword }) => {
  const Model = modelFor(userType);
  if (!Model) throw fail(400, "Invalid account");
  const student = await Model.findById(studentId).select("+pinHash +password +pinFailedCount +pinLockedUntil");
  if (!student) throw fail(404, "Account not found");

  if (student.quickPinEnabled && student.pinHash) {
    if (student.pinLockedUntil && student.pinLockedUntil.getTime() > Date.now() && !currentPassword) {
      throw fail(429, "Too many wrong PINs. Use your password to change your PIN.");
    }
    const viaPin = currentPin ? await comparePin(student._id, String(currentPin), student.pinHash) : false;
    const viaPassword = !viaPin && currentPassword ? await student.matchPassword(String(currentPassword)) : false;
    if (!viaPin && !viaPassword) {
      if (currentPin) await registerFailure(Model, student._id);
      throw fail(400, "Enter your current PIN or your password to change it");
    }
  }

  const problem = pinProblem(pin);
  if (problem) throw fail(400, problem);
  if (pin !== confirmPin) throw fail(400, "The two PINs don't match");

  await Model.updateOne(
    { _id: student._id },
    { $set: { pinHash: await hashPin(student._id, pin), quickPinEnabled: true, pinSetAt: new Date(), pinFailedCount: 0, pinLockedUntil: null } },
  );
  return { quickPinEnabled: true, pinSetAt: new Date() };
};

/** Turns Quick PIN off (needs the current PIN or the password). */
const disablePin = async (userType, studentId, { currentPin, currentPassword }) => {
  const Model = modelFor(userType);
  if (!Model) throw fail(400, "Invalid account");
  const student = await Model.findById(studentId).select("+pinHash +password");
  if (!student) throw fail(404, "Account not found");
  if (!student.quickPinEnabled) return { quickPinEnabled: false };
  const viaPin = currentPin ? await comparePin(student._id, String(currentPin), student.pinHash) : false;
  const viaPassword = !viaPin && currentPassword ? await student.matchPassword(String(currentPassword)) : false;
  if (!viaPin && !viaPassword) {
    if (currentPin) await registerFailure(Model, student._id);
    throw fail(400, "Enter your current PIN or your password to turn Quick PIN off");
  }
  await Model.updateOne({ _id: student._id }, { $set: { quickPinEnabled: false, pinHash: null, pinSetAt: null, pinFailedCount: 0, pinLockedUntil: null } });
  return { quickPinEnabled: false };
};

/** Normalized identifier for rate-limit buckets (same bucket however it's typed). */
const identifierKey = (raw) => {
  const q = identifierQuery(raw);
  return q ? Object.values(q)[0] : String(raw || "").trim().toLowerCase().slice(0, 100);
};

module.exports = {
  modelFor,
  pinProblem,
  hashPin,
  comparePin,
  identifierQuery,
  identifierKey,
  verifyPinSignIn,
  setPin,
  disablePin,
  PIN_MESSAGES: { GENERIC, LOCKED },
};
