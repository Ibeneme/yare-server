const mongoose = require("mongoose");

const MANUAL_PAYMENT_STATUSES = Object.freeze(["pending", "approved", "rejected"]);

const receiptSchema = new mongoose.Schema(
  {
    url: { type: String, required: true },
    fileName: { type: String, required: true },
    mimeType: { type: String, required: true },
    size: { type: Number, required: true }, // bytes
  },
  { _id: true }
);

/**
 * A parent's bank transfer, proven by one or more uploaded receipts.
 * Starts "pending"; an admin approves (students become enrolled) or rejects it.
 */
const manualPaymentSchema = new mongoose.Schema(
  {
    parentId: { type: mongoose.Schema.Types.ObjectId, ref: "Parent", required: true, index: true },
    studentIds: {
      type: [{ type: mongoose.Schema.Types.ObjectId, ref: "Student" }],
      validate: [(v) => Array.isArray(v) && v.length > 0, "At least one student is required"],
    },
    // Which of the school's accounts the parent says they paid into (optional).
    bankAccountId: { type: mongoose.Schema.Types.ObjectId, ref: "BankAccount", default: null },
    // Snapshot, so history still reads correctly if the account is later edited or deleted.
    bankAccountSnapshot: {
      bankName: String,
      accountNumber: String,
      accountName: String,
    },
    amount: { type: Number, min: 0, default: null }, // major units, as stated by the parent
    currency: { type: String, enum: ["NGN", "USD"], default: "NGN" },
    payerNote: { type: String, trim: true, maxlength: 500, default: "" },
    receipts: {
      type: [receiptSchema],
      validate: [(v) => Array.isArray(v) && v.length > 0, "At least one receipt is required"],
    },
    status: { type: String, enum: MANUAL_PAYMENT_STATUSES, default: "pending", index: true },
    reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: "Admin", default: null },
    reviewedAt: { type: Date, default: null },
    reviewNote: { type: String, trim: true, maxlength: 500, default: "" },
    // Set on approval when the admin gives the subscription a length (creates LessonFee records).
    durationDays: { type: Number, min: 1, default: null },
  },
  { timestamps: true }
);

manualPaymentSchema.index({ status: 1, createdAt: -1 });

module.exports = mongoose.model("ManualPayment", manualPaymentSchema);
module.exports.MANUAL_PAYMENT_STATUSES = MANUAL_PAYMENT_STATUSES;
