const PlatformSettings = require("../models/PlatformSettings");

const get = async () =>
  (await PlatformSettings.findOneAndUpdate({ key: "platform" }, { $setOnInsert: { key: "platform" } }, { upsert: true, new: true, setDefaultsOnInsert: true })).toObject();

const getTrial = async () => (await get()).trial;

/** What parents may use right now. Older documents without `payments` count as "both". */
const getPaymentMethods = async () => {
  const mode = (await get()).payments?.mode || "both";
  return {
    mode,
    paystack: mode === "paystack" || mode === "both",
    bankTransfer: mode === "bank_transfer" || mode === "both",
  };
};

module.exports = { get, getTrial, getPaymentMethods };
