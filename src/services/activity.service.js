const ActivityEvent = require("../models/ActivityEvent");
const { occurrencesOnDay } = require("./schedule.service");

/**
 * Records real platform activity for Ranks & Badges. Every write is best-effort and
 * idempotent: recording never blocks or breaks the request that triggered it.
 */

const dayKey = (d = new Date()) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

const RANKED = new Set(["student", "parent", "teacher"]);

const record = async (ev) => {
  try {
    await ActivityEvent.updateOne(
      { userId: ev.userId, kind: ev.kind, key: ev.key },
      { $setOnInsert: { ...ev, day: ev.day || dayKey(ev.at || new Date()), at: ev.at || new Date() } },
      { upsert: true },
    );
  } catch (e) {
    if (e && e.code !== 11000) console.error("[activity] record failed:", e.message);
  }
};

// In-memory "already logged today" set, so busy users cost one write per day, not per request.
const seenToday = new Set();
let seenDay = dayKey();
const onceToday = (k) => {
  const today = dayKey();
  if (today !== seenDay) {
    seenToday.clear();
    seenDay = today;
  }
  if (seenToday.has(k)) return false;
  seenToday.add(k);
  if (seenToday.size > 50_000) seenToday.clear(); // memory guard
  return true;
};

// Parent pages that count as checking in on a child (schedule, classes, progress, awards).
const WARD_CHECK = /^\/api\/(wards|class|classroom|tasks|awards|awards-for-student|subject|accounts\/me|ranks\/ward)/;

/**
 * Called on authenticated requests: one active_day per user per day, plus ward_checked for
 * parents looking at their children's schedule or progress.
 */
const touch = (user, req) => {
  if (!user || !RANKED.has(user.userType)) return;
  const today = dayKey();
  if (onceToday(`d:${user.id}`)) {
    void record({ userId: user.id, userType: user.userType, kind: "active_day", key: `day:${today}` });
  }
  if (user.userType === "parent" && req && req.method === "GET" && WARD_CHECK.test(req.originalUrl || req.url || "")) {
    if (onceToday(`w:${user.id}`)) {
      void record({ userId: user.id, userType: "parent", kind: "ward_checked", key: `ward:${today}` });
    }
  }
};

/** The session of `cls` that `now` belongs to (started up to 15 min from now, or still running). */
const currentSession = (cls, now = new Date()) => {
  const hhmm = (d) => d.getHours() * 60 + d.getMinutes();
  const nowMin = hhmm(now);
  let best = null;
  for (const o of occurrencesOnDay(cls, now)) {
    const [eh, em] = String(o.slot.endTime || "23:59").split(":").map(Number);
    const startMin = hhmm(o.startsAt);
    if (nowMin >= startMin - 60 && nowMin <= eh * 60 + em + 15) {
      if (!best || Math.abs(startMin - nowMin) < Math.abs(hhmm(best) - nowMin)) best = o.startsAt;
    }
  }
  return best;
};

/**
 * A person joined a live class room. Students get class_joined (early if before the start);
 * hosts get session_hosted (on time if opened between 10 minutes before and 2 minutes after).
 * Sessions outside the timetable are keyed by the day so ad-hoc calls still count once.
 */
const recordClassJoin = async ({ user, cls, isHost, now = new Date() }) => {
  if (!user || !cls) return;
  const start = currentSession(cls, now);
  const sessionKey = `${cls._id}:${start ? start.toISOString() : dayKey(now)}`;
  const base = { classId: cls._id, subjectId: cls.subjectId || null, sessionStart: start, at: now };
  if (isHost && (user.userType === "teacher" || user.userType === "admin")) {
    const diff = start ? now.getTime() - start.getTime() : null;
    await record({
      ...base,
      userId: user.id,
      userType: user.userType,
      kind: "session_hosted",
      key: `host:${sessionKey}`,
      onTime: diff !== null && diff >= -10 * 60_000 && diff <= 2 * 60_000,
    });
  } else if (user.userType === "student") {
    await record({
      ...base,
      userId: user.id,
      userType: "student",
      kind: "class_joined",
      key: `class:${sessionKey}`,
      early: Boolean(start && now.getTime() < start.getTime()),
    });
  }
};

const recordResourceShared = (user, resourceId) => {
  if (!user || !["teacher", "admin"].includes(user.userType)) return;
  void record({ userId: user.id, userType: user.userType, kind: "resource_shared", key: `res:${resourceId}` });
};

/** A child's subscription lapsed: counts against the parent's "zero missed renewals" badge. */
const recordRenewalMissed = (parentId, studentId, when = new Date()) => {
  if (!parentId) return;
  void record({ userId: parentId, userType: "parent", kind: "renewal_missed", key: `lapse:${studentId}:${dayKey(when)}` });
};

/** Student raised a hand or chatted in a live class (counts once per class per day). */
const recordParticipation = (user, classId) => {
  if (!user || user.userType !== "student" || !classId) return;
  const k = `p:${user.id}:${classId}`;
  if (!onceToday(k)) return;
  void record({ userId: user.id, userType: "student", kind: "class_participated", key: `part:${classId}:${dayKey()}`, classId });
};

/** Ran code in the Code Sandbox (once per mode per day). */
const recordSandboxRun = (user, mode) => {
  if (!user || !RANKED.has(user.userType)) return;
  const m = ["web", "python", "rust", "rn"].includes(mode) ? mode : "web";
  if (!onceToday(`s:${user.id}:${m}`)) return;
  void record({ userId: user.id, userType: user.userType, kind: "sandbox_run", key: `sbx:${m}:${dayKey()}` });
};

/**
 * Called just before a payment extends a child's access: if their current plan was still
 * running, the parent renewed early ("Early Bird Payer").
 */
const recordPaymentTiming = async ({ parentId, studentId, paidAt = new Date(), ref }) => {
  if (!parentId || !studentId) return;
  try {
    const Student = require("../models/Student");
    const LessonFee = require("../models/LessonFee");
    const s = await Student.findById(studentId).select("lessonFeeId").lean();
    const fee = s && s.lessonFeeId ? await LessonFee.findById(s.lessonFeeId).select("expiresAt").lean() : null;
    if (fee && fee.expiresAt && new Date(fee.expiresAt).getTime() > new Date(paidAt).getTime()) {
      await record({ userId: parentId, userType: "parent", kind: "renewal_early", key: `early:${studentId}:${ref || dayKey(new Date(paidAt))}` });
    }
  } catch (e) {
    console.error("[activity] payment timing failed:", e.message);
  }
};

module.exports = {
  dayKey,
  record,
  touch,
  recordClassJoin,
  recordResourceShared,
  recordRenewalMissed,
  recordParticipation,
  recordSandboxRun,
  recordPaymentTiming,
  currentSession,
};
