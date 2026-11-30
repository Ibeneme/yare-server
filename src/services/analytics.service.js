const mongoose = require("mongoose");
const AnalyticsDaily = require("../models/AnalyticsDaily");
const { isExcludedEmail } = require("../config/analytics");

/**
 * Lightweight, non-blocking usage analytics: page views, feature use and logins, rolled up per day.
 * Accounts on ANALYTICS_EXCLUDED_EMAILS (owner/test accounts) are never recorded, and are also
 * filtered out when reading, so adding an email to the list hides its past activity too.
 */

const DAY = 86_400_000;
const ROLES = ["student", "parent", "teacher", "admin"];
const dayKey = (d = new Date()) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** Features the app reports, with the label shown to admins. Unknown ids are ignored. */
const FEATURES = {
  live_class_join: "Live class join",
  code_sandbox: "Code Sandbox",
  ranks_badges: "Ranks & Badges",
  timetable: "Timetable",
  quick_pin_login: "Quick PIN login",
  support_bot: "Support bot",
  resource_download: "Resource downloads",
  assignments: "Assignments",
  grades: "Grades",
  awards: "Awards",
  payments: "Payments & fees",
  teen_mode: "Teen Mode",
  avatar_customizer: "Avatar customizer",
  notifications: "Notifications",
};

/** Makes a path safe and groupable: drops query/hash, swaps ids for ":id". Returns null if unusable. */
const normalizePath = (raw) => {
  if (typeof raw !== "string") return null;
  let p = raw.split("#")[0].split("?")[0].trim();
  if (!p.startsWith("/")) return null;
  p = p.replace(/\/{2,}/g, "/");
  if (p.length > 1) p = p.replace(/\/+$/, "");
  const parts = p.split("/").map((seg) => (/^[0-9a-f]{24}$/i.test(seg) || /^\d{3,}$/.test(seg) ? ":id" : seg.slice(0, 40)));
  // Live class URLs carry the class title and subject: collapse them.
  if (parts[1] === "app" && parts[2] === "live") return "/app/live/:classId";
  const out = parts.join("/").slice(0, 120);
  return /^[\w\-./:]+$/.test(out) ? out : null;
};

// ── who is this? (cached so busy users cost one lookup) ──
const identityCache = new Map();
const MODEL_FOR = { student: "Student", parent: "Parent", teacher: "Teacher", admin: "Admin" };
const who = async (userId, role) => {
  const k = `${role}:${userId}`;
  const hit = identityCache.get(k);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit;
  let info = { email: "", name: "", at: Date.now() };
  try {
    const Model = mongoose.model(MODEL_FOR[role]);
    const u = await Model.findById(userId).select("email firstName lastName name").lean();
    if (u) info = { email: String(u.email || "").trim().toLowerCase(), name: `${u.firstName || ""} ${u.lastName || ""}`.trim() || u.name || "", at: Date.now() };
  } catch {
    /* unknown model: leave blank */
  }
  if (identityCache.size > 5000) identityCache.clear();
  identityCache.set(k, info);
  return info;
};

const bump = async ({ type, key, role, userId, email, name, count = 1, at = new Date() }) => {
  await AnalyticsDaily.updateOne(
    { day: dayKey(at), type, key, role, userId },
    { $inc: { count }, $set: { lastAt: at, email, name }, $setOnInsert: { at } },
    { upsert: true },
  );
};

/**
 * Ingests a batch from the web app: [{ t: "page"|"feature", k, n }]. Never throws.
 * `user` is { id, userType } from the verified token (never trusted from the body).
 */
const ingest = async (user, events) => {
  try {
    if (!user || !ROLES.includes(user.userType) || !Array.isArray(events)) return 0;
    const ident = await who(user.id, user.userType);
    if (isExcludedEmail(ident.email)) return 0;
    let n = 0;
    for (const ev of events.slice(0, 60)) {
      if (!ev || typeof ev !== "object") continue;
      const count = Math.min(Math.max(parseInt(ev.n, 10) || 1, 1), 50);
      if (ev.t === "page") {
        const key = normalizePath(ev.k);
        if (key) await bump({ type: "page", key, role: user.userType, userId: user.id, ...ident, count });
        else continue;
      } else if (ev.t === "feature" && FEATURES[ev.k]) {
        await bump({ type: "feature", key: ev.k, role: user.userType, userId: user.id, ...ident, count });
      } else continue;
      n += 1;
    }
    return n;
  } catch (e) {
    console.error("[analytics] ingest failed:", e.message);
    return 0;
  }
};

/** A sign-in happened (password or PIN). Fire and forget. */
const recordLogin = (userId, role, method = "password") => {
  void (async () => {
    try {
      if (!ROLES.includes(role)) return;
      const ident = await who(userId, role);
      if (isExcludedEmail(ident.email)) return;
      await bump({ type: "login", key: "login", role, userId, ...ident });
      if (method === "pin") await bump({ type: "feature", key: "quick_pin_login", role, userId, ...ident });
    } catch (e) {
      console.error("[analytics] login record failed:", e.message);
    }
  })();
};

/** Server-side feature hit (e.g. live class join from the socket). */
const recordFeature = (user, key) => {
  if (!user || !FEATURES[key]) return;
  void ingest(user, [{ t: "feature", k: key }]);
};

// ── Reading (admin) ──
const RANGES = { today: 0, "7d": 6, "30d": 29, all: null };

const fromDay = (range) => {
  const back = RANGES[range] === undefined ? RANGES["7d"] : RANGES[range];
  return back === null ? null : dayKey(new Date(Date.now() - back * DAY));
};

const baseMatch = (range, extra = {}) => {
  const from = fromDay(range);
  const { ANALYTICS_EXCLUDED_EMAILS } = require("../config/analytics");
  const m = { ...extra, email: { $nin: ANALYTICS_EXCLUDED_EMAILS } };
  if (from) m.day = { $gte: from };
  return m;
};

const summary = async (range = "7d") => {
  const r = RANGES[range] === undefined ? "7d" : range;
  const [pages, features, logins, active] = await Promise.all([
    AnalyticsDaily.aggregate([
      { $match: baseMatch(r, { type: "page" }) },
      { $group: { _id: { key: "$key", role: "$role" }, views: { $sum: "$count" }, users: { $addToSet: "$userId" } } },
    ]),
    AnalyticsDaily.aggregate([
      { $match: baseMatch(r, { type: "feature" }) },
      { $group: { _id: "$key", uses: { $sum: "$count" }, users: { $addToSet: "$userId" } } },
      { $sort: { uses: -1 } },
      { $limit: 30 },
    ]),
    AnalyticsDaily.aggregate([
      { $match: baseMatch(r, { type: "login" }) },
      {
        $group: {
          _id: { userId: "$userId", role: "$role" },
          logins: { $sum: "$count" },
          lastAt: { $max: "$lastAt" },
          name: { $last: "$name" },
          email: { $last: "$email" },
          days: { $sum: 1 },
        },
      },
      { $sort: { logins: -1 } },
    ]),
    AnalyticsDaily.aggregate([
      { $match: baseMatch(r, {}) },
      { $group: { _id: { userId: "$userId", role: "$role" }, lastAt: { $max: "$lastAt" } } },
    ]),
  ]);

  // Pages: overall + per role
  const byRole = { all: new Map(), student: new Map(), parent: new Map(), teacher: new Map(), admin: new Map() };
  const add = (map, key, views, users) => {
    const cur = map.get(key) || { path: key, views: 0, users: new Set() };
    cur.views += views;
    users.forEach((u) => cur.users.add(String(u)));
    map.set(key, cur);
  };
  for (const row of pages) {
    add(byRole.all, row._id.key, row.views, row.users);
    if (byRole[row._id.role]) add(byRole[row._id.role], row._id.key, row.views, row.users);
  }
  const top = (map, n = 15) =>
    [...map.values()].sort((a, b) => b.views - a.views).slice(0, n).map((p) => ({ path: p.path, views: p.views, users: p.users.size }));

  const lastActive = new Map(active.map((a) => [`${a._id.role}:${a._id.userId}`, a.lastAt]));
  const leaders = { student: [], parent: [], teacher: [] };
  for (const l of logins) {
    const list = leaders[l._id.role];
    if (!list || list.length >= 10) continue;
    list.push({
      userId: String(l._id.userId),
      name: l.name || l.email || "Unknown",
      email: l.email || "",
      logins: l.logins,
      activeDays: l.days,
      lastActiveAt: lastActive.get(`${l._id.role}:${l._id.userId}`) || l.lastAt,
    });
  }

  const totalViews = [...byRole.all.values()].reduce((s, p) => s + p.views, 0);
  return {
    range: r,
    totals: {
      pageViews: totalViews,
      featureUses: features.reduce((s, f) => s + f.uses, 0),
      logins: logins.reduce((s, l) => s + l.logins, 0),
      activeUsers: active.length,
    },
    pages: { all: top(byRole.all), student: top(byRole.student), parent: top(byRole.parent), teacher: top(byRole.teacher), admin: top(byRole.admin) },
    features: features.map((f) => ({ id: f._id, label: FEATURES[f._id] || f._id, uses: f.uses, users: f.users.length })),
    topUsers: leaders,
  };
};

module.exports = { ingest, recordLogin, recordFeature, summary, normalizePath, FEATURES, RANGES, dayKey };
