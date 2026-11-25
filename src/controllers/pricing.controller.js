const Pricing = require("../models/Pricing");
const { CURRENCIES } = require("../config/constants");

const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });

const validatePrices = (prices) => {
  if (!prices) throw bad("prices { NGN, USD } is required");
  for (const c of CURRENCIES) {
    const v = Number(prices[c]);
    if (!Number.isFinite(v) || v < 0)
      throw bad(`prices.${c} must be a number >= 0`);
  }
  return { NGN: Number(prices.NGN), USD: Number(prices.USD) };
};

const normalizeKind = (rawKind) => {
  if (!rawKind || rawKind === "product" || rawKind === "subscription") {
    return "subscription";
  }
  return rawKind;
};

const list = async (req, res) => {
  const filter = {};
  if (req.query.kind) filter.kind = normalizeKind(req.query.kind);

  // Fetch directly from the database; public listing only shows active rows.
  const isAdmin =
    req.user?.userType === "admin" || req.user?.userType === "superadmin";
  if (!isAdmin || req.query.active === "true") filter.isActive = true;

  const data = await Pricing.find(filter)
    .sort({ durationDays: 1, name: 1 })
    .lean();
  res.json({ success: true, data });
};

const upsert = async (req, res) => {
  const kind = normalizeKind(req.body.kind);
  if (kind !== "subscription") {
    throw bad(
      "Pricing is configured for product subscriptions only (not grade or subject)",
    );
  }

  const prices = validatePrices(req.body.prices);
  const resolvedName =
    (typeof req.body.name === "string" && req.body.name.trim()) ||
    "Product Subscription";
  const resolvedKey =
    (typeof req.body.planKey === "string" && req.body.planKey.trim()) ||
    (typeof req.body.key === "string" && req.body.key.trim()) ||
    resolvedName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/(^-|-$)/g, "") ||
    "default";

  const update = {
    kind: "subscription",
    planKey: resolvedKey,
    name: resolvedName,
    description: req.body.description ?? "",
    prices,
    updatedBy: req.user.id,
  };

  if (req.body.meta && typeof req.body.meta === "object") {
    update.meta = req.body.meta;
  }
  if (req.body.durationDays !== undefined && req.body.durationDays !== "") {
    const days = Number(req.body.durationDays);
    if (!Number.isFinite(days) || days <= 0) {
      throw bad("durationDays must be a positive number");
    }
    update.durationDays = days;
  }
  if (typeof req.body.isActive === "boolean") {
    update.isActive = req.body.isActive;
  }

  const query = req.body._id
    ? { _id: req.body._id }
    : { kind: "subscription", planKey: resolvedKey };

  const doc = await Pricing.findOneAndUpdate(
    query,
    { $set: update, $unset: { refId: "" } },
    {
      upsert: true,
      new: true,
      runValidators: true,
      setDefaultsOnInsert: true,
    },
  );

  res.status(201).json({ success: true, data: doc });
};

const update = async (req, res) => {
  const patch = {};
  [
    "name",
    "planKey",
    "description",
    "durationDays",
    "isActive",
    "meta",
  ].forEach((k) => {
    if (req.body[k] !== undefined) patch[k] = req.body[k];
  });
  if (patch.durationDays !== undefined) {
    const days = Number(patch.durationDays);
    if (!Number.isFinite(days) || days <= 0) {
      throw bad("durationDays must be a positive number");
    }
    patch.durationDays = days;
  }
  if (req.body.prices) patch.prices = validatePrices(req.body.prices);
  patch.updatedBy = req.user.id;

  const doc = await Pricing.findByIdAndUpdate(req.params.id, patch, {
    new: true,
    runValidators: true,
  });
  if (!doc) throw bad("Price not found", 404);
  res.json({ success: true, data: doc });
};

const remove = async (req, res) => {
  const doc = await Pricing.findByIdAndDelete(req.params.id);
  if (!doc) throw bad("Price not found", 404);
  res.json({ success: true, message: "Price removed" });
};

module.exports = {
  list,
  upsert,
  update,
  remove,
};
