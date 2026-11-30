const mongoose = require("mongoose");
const UsernameClaim = require("../models/UsernameClaim");

/**
 * Unique usernames across students, parents, teachers and admins.
 *
 * Rules: 3–20 characters, lowercase letters, numbers, "." and "_", starts with a letter,
 * no "..", doesn't end with "." or "_", isn't a reserved word, and can't look like a school ID.
 * Stored lowercase and trimmed. A typed leading "@" is ignored.
 */

const RESERVED = new Set([
  "admin", "administrator", "superadmin", "root", "system", "support", "help", "helpdesk", "yare",
  "yareheight", "staff", "teacher", "tutor", "parent", "student", "moderator", "official", "security",
  "api", "auth", "login", "signin", "signup", "register", "account", "settings", "null", "undefined",
  "me", "you", "owner", "billing", "payments", "contact", "info", "noreply", "no_reply",
]);

const SCHOOL_ID_LIKE = /^yh[-_.]?[a-z0-9]{6}$/;

const normalizeUsername = (v) =>
  typeof v === "string" ? v.trim().replace(/^@+/, "").toLowerCase() : "";

/** Returns null when valid, otherwise a short reason a person can act on. */
const usernameProblem = (raw) => {
  const u = normalizeUsername(raw);
  if (!u) return "Enter a username";
  if (u.length < 3) return "Use at least 3 characters";
  if (u.length > 20) return "Use 20 characters or fewer";
  if (!/^[a-z]/.test(u)) return "Start with a letter";
  if (!/^[a-z0-9._]+$/.test(u)) return "Use only letters, numbers, dots and underscores";
  if (u.includes("..")) return "Don't use two dots in a row";
  if (/[._]$/.test(u)) return "Don't end with a dot or underscore";
  if (RESERVED.has(u) || RESERVED.has(u.replace(/[._]/g, ""))) return "That username is reserved";
  if (SCHOOL_ID_LIKE.test(u)) return "That looks like a school ID; pick something else";
  return null;
};

const badRequest = (message, status = 400) => Object.assign(new Error(message), { status });

/** { available, reason, username } — `exceptUserId` lets a user re-check their own name. */
const checkAvailability = async (raw, exceptUserId) => {
  const username = normalizeUsername(raw);
  const reason = usernameProblem(username);
  if (reason) return { available: false, reason, username };
  const claim = await UsernameClaim.findById(username).lean();
  if (claim && String(claim.userId) !== String(exceptUserId || "")) {
    return { available: false, reason: "That username is taken", username };
  }
  return { available: true, reason: null, username };
};

/**
 * Atomically reserves a username for a user. Throws a 409 if someone else has it.
 * Idempotent when the user already owns it.
 */
const claimUsername = async (raw, { userId, userType }) => {
  const username = normalizeUsername(raw);
  const reason = usernameProblem(username);
  if (reason) throw badRequest(reason);
  try {
    await UsernameClaim.create({ _id: username, userId, userType });
  } catch (e) {
    if (e && e.code === 11000) {
      const existing = await UsernameClaim.findById(username).lean();
      if (existing && String(existing.userId) === String(userId)) return username;
      throw badRequest("That username is taken", 409);
    }
    throw e;
  }
  return username;
};

/** Frees every username a user holds except `keep` (used after a change and on deletion). */
const releaseUsernames = async (userId, keep) => {
  const q = { userId };
  if (keep) q._id = { $ne: keep };
  await UsernameClaim.deleteMany(q);
};

/**
 * Sets (or changes) the username on an account document's model.
 * Claims the new one first, updates the account, then frees the old one.
 */
const setUsername = async (Model, userType, userId, raw) => {
  const username = await claimUsername(raw, { userId, userType });
  try {
    const updated = await Model.findByIdAndUpdate(userId, { $set: { username } }, { new: true, runValidators: true });
    if (!updated) throw badRequest("Account not found", 404);
  } catch (e) {
    // Undo the claim if the account update failed (keeps the registry consistent).
    await UsernameClaim.deleteOne({ _id: username, userId }).catch(() => {});
    if (e && e.code === 11000) throw badRequest("That username is taken", 409);
    throw e;
  }
  await releaseUsernames(userId, username);
  return username;
};

/**
 * For account creation: reserves the username for a pre-generated id, runs `create(_id)`,
 * and frees the name again if creation fails. With no username it just runs `create`.
 */
const createWithUsername = async (raw, userType, create) => {
  const _id = new mongoose.Types.ObjectId();
  if (!normalizeUsername(raw)) return create(_id, undefined);
  const username = await claimUsername(raw, { userId: _id, userType });
  try {
    return await create(_id, username);
  } catch (e) {
    await UsernameClaim.deleteOne({ _id: username, userId: _id }).catch(() => {});
    throw e;
  }
};

module.exports = {
  normalizeUsername,
  usernameProblem,
  checkAvailability,
  claimUsername,
  releaseUsernames,
  setUsername,
  createWithUsername,
};
