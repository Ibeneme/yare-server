const mongoose = require("mongoose");
const { PAYMENT_MODES } = require("../config/constants");

// Single document (key "platform") holding admin-controlled switches.
const platformSettingsSchema = new mongoose.Schema(
  {
    key: { type: String, default: "platform", unique: true },
    trial: {
      enabled: { type: Boolean, default: true },
      days: { type: Number, default: 7, min: 1, max: 365 },
    },
    // Which ways parents can pay: "paystack" | "bank_transfer" | "both".
    payments: {
      mode: { type: String, enum: PAYMENT_MODES, default: "both" },
      updatedAt: { type: Date, default: null },
      updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "Admin", default: null },
    },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "Admin" },
  },
  { timestamps: true }
);

module.exports = mongoose.model("PlatformSettings", platformSettingsSchema);
