const crypto = require("crypto");
const mongoose = require("mongoose");
const ManualPayment = require("../models/ManualPayment");
const { MANUAL_PAYMENT_STATUSES } = require("../models/ManualPayment");
const BankAccount = require("../models/BankAccount");
const Student = require("../models/Student");
const Parent = require("../models/Parent");
const LessonFee = require("../models/LessonFee");
const { CURRENCIES } = require("../config/constants");
const { addDays } = require("../services/payment.service");
const { uploadToBackblaze } = require("../utils/uploadToBackblaze");
const createAndSendNotification = require("../services/notification.service");

const bad = (m, s = 400) => Object.assign(new Error(m), { status: s });
const isId = (v) => mongoose.Types.ObjectId.isValid(v);
const MAX_DURATION_DAYS = 730;

const POPULATE = [
  { path: "parentId", select: "firstName lastName email phoneNumber" },
  { path: "studentIds", select: "firstName lastName email enrollmentStatus isPaid isSubscribed gradeId", populate: { path: "gradeId", select: "title" } },
  { path: "reviewedBy", select: "firstName lastName email" },
];
// Parents see their own payment without the admin's identity.
const POPULATE_PARENT = [{ path: "studentIds", select: "firstName lastName enrollmentStatus" }];

/** multipart fields arrive as strings: "id", repeated "id" fields, or a JSON array string. */
const toIdList = (raw) => {
  if (raw === undefined || raw === null || raw === "") return [];
  let list = raw;
  if (typeof raw === "string") {
    const s = raw.trim();
    if (s.startsWith("[")) {
      try {
        list = JSON.parse(s);
      } catch {
        throw bad("studentIds must be a list of student IDs");
      }
    } else {
      list = s.split(",");
    }
  }
  if (!Array.isArray(list)) list = [list];
  return [...new Set(list.map((v) => String(v).trim()).filter(Boolean))];
};

const safeFileName = (name) => {
  const base = String(name || "receipt").replace(/[^A-Za-z0-9._-]+/g, "_").slice(-80) || "receipt";
  // Random prefix: receipt URLs are public on the bucket, so they must not be guessable.
  return `${crypto.randomBytes(12).toString("hex")}-${base}`;
};

const notifyParent = async (payment, title, description) => {
  try {
    const parent = await Parent.findById(payment.parentId).select("email notificationPrefs").lean();
    if (!parent) return;
    await createAndSendNotification({
      title,
      description,
      recipientId: parent._id,
      recipientModel: "Parent",
      email: parent.notificationPrefs?.feeNotices === false ? undefined : parent.email,
      emailSubject: title,
      type: "payment",
      relatedId: payment._id,
      meta: { manualPaymentId: payment._id, status: payment.status },
    });
  } catch (e) {
    console.error("[manual-payment] parent notification failed:", e.message); // never block the review
  }
};

/**
 * Students on a pending payment show as "pending" unless they are already enrolled.
 * After a rejection, put back "not_enrolled" for anyone with no other pending payment.
 */
const releasePending = async (studentIds, exceptPaymentId) => {
  for (const sid of studentIds) {
    const stillPending = await ManualPayment.exists({
      _id: { $ne: exceptPaymentId },
      status: "pending",
      studentIds: sid,
    });
    if (!stillPending) {
      await Student.updateOne({ _id: sid, enrollmentStatus: "pending" }, { enrollmentStatus: "not_enrolled" });
    }
  }
};

// ───────────────────────── Parent ─────────────────────────

/**
 * POST /api/manual-payments (multipart/form-data)
 *   receipts[]     1-5 PDF / image files
 *   studentIds     one or more of the parent's own children
 *   bankAccountId  optional: the account they paid into
 *   amount, currency, note  optional
 */
const submit = async (req, res) => {
  const files = req.files || [];
  if (!files.length) throw bad("Upload at least one payment receipt");

  const studentIds = toIdList(req.body.studentIds ?? req.body["studentIds[]"]);
  if (!studentIds.length) throw bad("Select at least one child to pay for");
  if (studentIds.some((id) => !isId(id))) throw bad("One or more student IDs are invalid");

  // Ownership: a parent may only pay for their own children.
  const owned = await Student.find({ _id: { $in: studentIds }, parentId: req.user.id }).select("_id").lean();
  if (owned.length !== studentIds.length) {
    throw bad("You can only submit payments for your own children", 403);
  }

  let bankAccountId = null;
  let bankAccountSnapshot;
  if (req.body.bankAccountId) {
    if (!isId(req.body.bankAccountId)) throw bad("Bank account not found", 404);
    const acc = await BankAccount.findOne({ _id: req.body.bankAccountId, isActive: true }).lean();
    if (!acc) throw bad("That bank account is no longer available", 404);
    bankAccountId = acc._id;
    bankAccountSnapshot = { bankName: acc.bankName, accountNumber: acc.accountNumber, accountName: acc.accountName };
  }

  let amount = null;
  if (req.body.amount !== undefined && req.body.amount !== "") {
    amount = Number(req.body.amount);
    if (!Number.isFinite(amount) || amount <= 0) throw bad("Amount must be a positive number");
  }
  const currency = String(req.body.currency || "NGN").toUpperCase();
  if (!CURRENCIES.includes(currency)) throw bad(`Currency must be one of ${CURRENCIES.join(", ")}`);

  const note = typeof req.body.note === "string" ? req.body.note.trim() : "";
  if (note.length > 500) throw bad("Note must be 500 characters or fewer");

  // Validation is done; only now spend time on uploads.
  const receipts = [];
  for (const file of files) {
    const url = await uploadToBackblaze(file.buffer, safeFileName(file.originalname), "payment-receipts");
    receipts.push({ url, fileName: file.originalname, mimeType: file.mimetype, size: file.size });
  }

  const payment = await ManualPayment.create({
    parentId: req.user.id,
    studentIds,
    bankAccountId,
    bankAccountSnapshot,
    amount,
    currency,
    payerNote: note,
    receipts,
  });

  await Student.updateMany(
    { _id: { $in: studentIds }, enrollmentStatus: { $ne: "enrolled" } },
    { enrollmentStatus: "pending" }
  );

  const data = await ManualPayment.findById(payment._id).populate(POPULATE_PARENT).lean();
  res.status(201).json({ success: true, data, message: "Receipt submitted. We'll confirm it shortly." });
};

/** GET /api/manual-payments/mine: the parent's own submissions, newest first. */
const mine = async (req, res) => {
  const { status } = req.query;
  const filter = { parentId: req.user.id };
  if (status) {
    if (!MANUAL_PAYMENT_STATUSES.includes(status)) throw bad("Unknown status");
    filter.status = status;
  }
  const data = await ManualPayment.find(filter)
    .select("-reviewedBy")
    .populate(POPULATE_PARENT)
    .sort({ createdAt: -1 })
    .lean();
  res.json({ success: true, data });
};

// ───────────────────────── Admin ─────────────────────────

/** GET /api/manual-payments?status=pending&page=1&limit=25 */
const list = async (req, res) => {
  const { status = "pending" } = req.query;
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 25));
  const filter = {};
  if (status !== "all") {
    if (!MANUAL_PAYMENT_STATUSES.includes(status)) throw bad("Unknown status");
    filter.status = status;
  }
  const [data, total, counts] = await Promise.all([
    ManualPayment.find(filter)
      .populate(POPULATE)
      .sort({ createdAt: status === "pending" ? 1 : -1 }) // oldest pending first: review in order
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    ManualPayment.countDocuments(filter),
    ManualPayment.aggregate([{ $group: { _id: "$status", count: { $sum: 1 } } }]),
  ]);
  res.json({
    success: true,
    data,
    total,
    page,
    counts: Object.fromEntries(counts.map((c) => [c._id, c.count])),
  });
};

/** GET /api/manual-payments/:id: admin, or the parent who submitted it. */
const getOne = async (req, res) => {
  if (!isId(req.params.id)) throw bad("Payment not found", 404);
  const isAdmin = req.user.role === "admin" || req.user.role === "superadmin";
  const filter = { _id: req.params.id };
  if (!isAdmin) filter.parentId = req.user.id;
  const data = await ManualPayment.findOne(filter)
    .select(isAdmin ? "" : "-reviewedBy")
    .populate(isAdmin ? POPULATE : POPULATE_PARENT)
    .lean();
  if (!data) throw bad("Payment not found", 404);
  res.json({ success: true, data });
};

/**
 * PATCH /api/manual-payments/:id/approve  { durationDays?, note? }
 * Marks the payment approved and enrolls every student on it. With durationDays, a paid
 * LessonFee is created per student so the normal expiry job handles the end of the period.
 */
const approve = async (req, res) => {
  if (!isId(req.params.id)) throw bad("Payment not found", 404);
  const body = req.body && typeof req.body === "object" ? req.body : {};

  let durationDays = null;
  if (body.durationDays !== undefined && body.durationDays !== null && body.durationDays !== "") {
    durationDays = Number(body.durationDays);
    if (!Number.isInteger(durationDays) || durationDays < 1 || durationDays > MAX_DURATION_DAYS) {
      throw bad(`durationDays must be a whole number from 1 to ${MAX_DURATION_DAYS}`);
    }
  }
  const note = typeof body.note === "string" ? body.note.trim().slice(0, 500) : "";
  const now = new Date();

  // Atomic claim: only one admin can move a given payment out of "pending".
  const payment = await ManualPayment.findOneAndUpdate(
    { _id: req.params.id, status: "pending" },
    { status: "approved", reviewedBy: req.user.id, reviewedAt: now, reviewNote: note, durationDays },
    { new: true }
  );
  if (!payment) {
    const exists = await ManualPayment.exists({ _id: req.params.id });
    throw exists ? bad("This payment has already been reviewed", 409) : bad("Payment not found", 404);
  }

  const studentIds = payment.studentIds;
  const perStudent =
    payment.amount && studentIds.length ? Math.round((payment.amount / studentIds.length) * 100) / 100 : 0;

  for (const sid of studentIds) {
    // Ranks: early renewal check happens before this payment replaces the current plan.
    await require("../services/activity.service").recordPaymentTiming({ parentId: payment.parentId, studentId: sid, paidAt: now, ref: `manual-${payment._id}` });
    const patch = {
      enrollmentStatus: "enrolled",
      isPaid: true,
      isSubscribed: true,
      subscriptionExpiredAt: null,
      expiryGraceEndsAt: null,
      feeReminderLastOn: "",
      feeReminderCount: 0,
      readOnlyNotified: false,
    };
    if (durationDays) {
      const fee = await LessonFee.create({
        studentId: sid,
        payerId: payment.parentId,
        planName: `Bank transfer (${durationDays} days)`,
        duration: String(durationDays),
        amount: perStudent,
        currency: payment.currency,
        reference: `manual-${payment._id}`,
        expiresAt: addDays(now, durationDays),
        paid: {
          isPaid: true,
          timestamp: now,
          paymentMethod: "bank_transfer",
          paymentService: "manual",
          details: { manualPaymentId: payment._id, approvedBy: req.user.id },
        },
      });
      patch.lessonFeeId = fee._id;
    }
    await Student.updateOne({ _id: sid }, patch);
  }

  await notifyParent(
    payment,
    "Payment approved",
    `Your bank transfer has been confirmed and ${studentIds.length} child${studentIds.length === 1 ? " is" : "ren are"} now enrolled.`
  );

  const data = await ManualPayment.findById(payment._id).populate(POPULATE).lean();
  res.json({ success: true, data, message: "Payment approved and students enrolled" });
};

/** PATCH /api/manual-payments/:id/reject  { reason } */
const reject = async (req, res) => {
  if (!isId(req.params.id)) throw bad("Payment not found", 404);
  const reason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
  if (!reason) throw bad("Give the parent a reason for the rejection");
  if (reason.length > 500) throw bad("Reason must be 500 characters or fewer");

  const payment = await ManualPayment.findOneAndUpdate(
    { _id: req.params.id, status: "pending" },
    { status: "rejected", reviewedBy: req.user.id, reviewedAt: new Date(), reviewNote: reason },
    { new: true }
  );
  if (!payment) {
    const exists = await ManualPayment.exists({ _id: req.params.id });
    throw exists ? bad("This payment has already been reviewed", 409) : bad("Payment not found", 404);
  }

  await releasePending(payment.studentIds, payment._id);
  await notifyParent(payment, "Payment not approved", `We couldn't confirm your bank transfer: ${reason}`);

  const data = await ManualPayment.findById(payment._id).populate(POPULATE).lean();
  res.json({ success: true, data, message: "Payment rejected" });
};

module.exports = { submit, mine, list, getOne, approve, reject };
