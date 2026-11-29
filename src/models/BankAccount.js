const mongoose = require("mongoose");

/**
 * A bank account the school receives manual transfers into.
 * Admins manage these; parents only ever see the active ones.
 */
const bankAccountSchema = new mongoose.Schema(
  {
    bankName: { type: String, required: true, trim: true, maxlength: 120 },
    // Kept as a string: leading zeros matter and some accounts are not purely numeric.
    accountNumber: {
      type: String,
      required: true,
      trim: true,
      match: [/^[A-Za-z0-9]{6,34}$/, "Account number must be 6-34 letters or digits"],
    },
    accountName: { type: String, required: true, trim: true, maxlength: 160 },
    isActive: { type: Boolean, default: true, index: true },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "Admin", default: null },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "Admin", default: null },
  },
  { timestamps: true }
);

// The same account cannot be listed twice at the same bank.
bankAccountSchema.index({ bankName: 1, accountNumber: 1 }, { unique: true });

module.exports = mongoose.model("BankAccount", bankAccountSchema);
