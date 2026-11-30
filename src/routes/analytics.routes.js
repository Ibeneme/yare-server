const express = require("express");
const { rateLimit } = require("../middlewares/security.middleware");
const auth = require("../middlewares/auth.middleware");
const { ingest, summary, RANGES } = require("../services/analytics.service");
const TeacherAttendanceAlert = require("../models/TeacherAttendanceAlert");
const { resendAlert } = require("../services/attendance.service");

const router = express.Router();

const trackLimit = rateLimit({ windowMs: 60_000, max: 40, message: "Too many requests." });

/** POST /api/analytics/track { events: [{ t: "page"|"feature", k, n }] }: signed-in users only; always 204. */
router.post("/track", auth, trackLimit, (req, res) => {
  void ingest(req.user, req.body?.events);
  res.status(204).end();
});

/** GET /api/analytics/summary?range=today|7d|30d|all (admins) */
router.get("/summary", ...auth.adminOnly, async (req, res) => {
  const range = Object.prototype.hasOwnProperty.call(RANGES, req.query.range) ? req.query.range : "7d";
  try {
    res.json({ success: true, data: await summary(range) });
  } catch (e) {
    console.error("[analytics] summary failed:", e.message);
    res.status(500).json({ success: false, message: "Couldn't load analytics" });
  }
});

/** GET /api/analytics/attendance-alerts?range=...&reason=no_show|wrong_section (admins) */
router.get("/attendance-alerts", ...auth.adminOnly, async (req, res) => {
  try {
    const back = RANGES[req.query.range];
    const q = {};
    if (back !== undefined && back !== null) q.createdAt = { $gte: new Date(Date.now() - (back + 1) * 86_400_000) };
    if (["no_show", "wrong_section"].includes(req.query.reason)) q.reason = req.query.reason;
    const rows = await TeacherAttendanceAlert.find(q).sort({ createdAt: -1 }).limit(100).lean();
    res.json({ success: true, data: rows });
  } catch (e) {
    res.status(500).json({ success: false, message: "Couldn't load alerts" });
  }
});

/** POST /api/analytics/attendance-alerts/:id/resend (admins): retry a failed/skipped email */
router.post("/attendance-alerts/:id/resend", ...auth.adminOnly, async (req, res) => {
  try {
    const row = await resendAlert(req.params.id);
    if (!row) return res.status(404).json({ success: false, message: "Alert not found" });
    res.json({ success: true, data: row });
  } catch (e) {
    res.status(500).json({ success: false, message: "Couldn't resend the email" });
  }
});

/** PATCH /api/analytics/attendance-alerts/:id/resolve (admins) */
router.patch("/attendance-alerts/:id/resolve", ...auth.adminOnly, async (req, res) => {
  try {
    const row = await TeacherAttendanceAlert.findByIdAndUpdate(req.params.id, { resolved: true, resolvedAt: new Date() }, { new: true }).lean();
    if (!row) return res.status(404).json({ success: false, message: "Alert not found" });
    res.json({ success: true, data: row });
  } catch {
    res.status(500).json({ success: false, message: "Couldn't update the alert" });
  }
});

module.exports = router;
