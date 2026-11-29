const mongoose = require("mongoose");
const BankAccount = require("../models/BankAccount");

const bad = (m, s = 400) => Object.assign(new Error(m), { status: s });
const PUBLIC_FIELDS = "bankName accountNumber accountName";
const MAX_BATCH = 20;

const clean = (v) => (typeof v === "string" ? v.trim() : "");
const cleanNumber = (v) => clean(v).replace(/[\s-]/g, "");

/** Validates one account from the request body. `partial` allows updates with only some fields. */
const parseAccount = (raw, { partial = false } = {}) => {
  if (!raw || typeof raw !== "object") throw bad("Each bank account must be an object");
  const out = {};
  if (raw.bankName !== undefined || !partial) {
    out.bankName = clean(raw.bankName);
    if (!out.bankName) throw bad("Bank name is required");
  }
  if (raw.accountNumber !== undefined || !partial) {
    out.accountNumber = cleanNumber(raw.accountNumber);
    if (!/^[A-Za-z0-9]{6,34}$/.test(out.accountNumber)) {
      throw bad("Account number must be 6-34 letters or digits");
    }
  }
  if (raw.accountName !== undefined || !partial) {
    out.accountName = clean(raw.accountName);
    if (!out.accountName) throw bad("Account name is required");
  }
  if (raw.isActive !== undefined) {
    if (typeof raw.isActive !== "boolean") throw bad("isActive must be true or false");
    out.isActive = raw.isActive;
  }
  return out;
};

const duplicateError = (e) =>
  e?.code === 11000 ? bad("This account number is already listed for that bank", 409) : e;

const findOr404 = async (id) => {
  if (!mongoose.Types.ObjectId.isValid(id)) throw bad("Bank account not found", 404);
  const acc = await BankAccount.findById(id);
  if (!acc) throw bad("Bank account not found", 404);
  return acc;
};

/** Parent (and admin): accounts to transfer into. Only active ones, only the public fields. */
const listActive = async (_req, res) => {
  const data = await BankAccount.find({ isActive: true }).select(PUBLIC_FIELDS).sort({ createdAt: 1 }).lean();
  res.json({ success: true, data });
};

/** Admin: every account, active or not. */
const listAll = async (_req, res) => {
  const data = await BankAccount.find().sort({ createdAt: 1 }).lean();
  res.json({ success: true, data });
};

/**
 * Admin: create one account (`{ bankName, accountNumber, accountName }`)
 * or several at once (`{ accounts: [...] }` or a bare array). All-or-nothing validation.
 */
const create = async (req, res) => {
  const body = req.body;
  const list = Array.isArray(body) ? body : Array.isArray(body?.accounts) ? body.accounts : [body];
  if (!list.length) throw bad("Provide at least one bank account");
  if (list.length > MAX_BATCH) throw bad(`You can add at most ${MAX_BATCH} accounts at once`);

  const docs = list.map((raw) => ({ ...parseAccount(raw), createdBy: req.user.id, updatedBy: req.user.id }));
  const keys = docs.map((d) => `${d.bankName.toLowerCase()}|${d.accountNumber}`);
  if (new Set(keys).size !== keys.length) throw bad("The same account appears twice in this request");

  let created;
  try {
    created = await BankAccount.insertMany(docs, { ordered: true });
  } catch (e) {
    throw duplicateError(e);
  }
  const data = created.map((d) => d.toObject());
  res.status(201).json({ success: true, data: Array.isArray(body) || Array.isArray(body?.accounts) ? data : data[0] });
};

/** Admin: edit any of the fields, or switch an account on/off with `isActive`. */
const update = async (req, res) => {
  const changes = parseAccount(req.body, { partial: true });
  if (!Object.keys(changes).length) throw bad("Nothing to update");
  const acc = await findOr404(req.params.id);
  Object.assign(acc, changes, { updatedBy: req.user.id });
  try {
    await acc.save();
  } catch (e) {
    throw duplicateError(e);
  }
  res.json({ success: true, data: acc.toObject() });
};

/** Admin: remove an account. Past payments keep their own snapshot of it. */
const remove = async (req, res) => {
  const acc = await findOr404(req.params.id);
  await acc.deleteOne();
  res.json({ success: true, data: { _id: acc._id }, message: "Bank account removed" });
};

module.exports = { listActive, listAll, create, update, remove };
