const mongoose = require("mongoose");
const ActivityEvent = require("../models/ActivityEvent");
const Student = require("../models/Student");
const Class = require("../models/Class");
const { occurrencesOnDay } = require("./schedule.service");
const { resolveStudentIds } = require("./classAudience.service");
const { dayKey } = require("./activity.service");

/**
 * Activity Ranks & Badges. Everything is computed from real activity (ActivityEvent rows,
 * payments, wards, class schedules), so ranks can't be set by hand and always match what
 * people actually did.
 */

const TIERS = {
  student: [
    ["Fresh Spark", 0],
    ["Rising Star", 100],
    ["Class Trailblazer", 300],
    ["Study Sprinter", 600],
    ["Honor Scholar", 1000],
    ["Dean's List", 1600],
    ["Academic Ace", 2400],
    ["Subject Prodigy", 3500],
    ["Valedictorian", 5000],
    ["Yare Grandmaster", 7500],
  ],
  parent: [
    ["Caring Supporter", 0],
    ["Engaged Parent", 120],
    ["Steady Anchor", 350],
    ["Family Advocate", 700],
    ["Pillar Guardian", 1200],
    ["Honor Mentor", 1900],
    ["Champion Patron", 2800],
    ["Community Beacon", 4000],
    ["Legacy Steward", 5500],
  ],
  teacher: [
    ["Class Guide", 0],
    ["Active Mentor", 200],
    ["Lead Educator", 600],
    ["Senior Instructor", 1300],
    ["Curriculum Crafter", 2400],
    ["Master Tutor", 4000],
    ["Distinguished Fellow", 6500],
    ["Yare Luminary", 10000],
  ],
};

/** XP per thing done. Returned to the app as `xpRules` for the "How XP & Ranks work" section. */
const XP = {
  student: { classJoined: 20, earlyJoin: 10, activeDay: 3, subject: 25, participation: 5, sandboxDay: 5, badge: 50 },
  parent: { ward: 100, payment: 60, earlyRenewal: 40, checkIn: 10, activeDay: 3, badge: 50 },
  teacher: { session: 25, onTime: 10, resource: 15, activeDay: 2, badge: 50 },
};

const XP_RULES = {
  student: [
    ["Join a live class", XP.student.classJoined],
    ["Join before the class starts (bonus)", XP.student.earlyJoin],
    ["Take part in class: raise your hand or chat (once per class a day)", XP.student.participation],
    ["Each new subject you join classes in (up to 10)", XP.student.subject],
    ["Practise in the Code Sandbox (once per language a day)", XP.student.sandboxDay],
    ["Each day you use Yare Height", XP.student.activeDay],
    ["Every badge you unlock", XP.student.badge],
  ],
  parent: [
    ["Each child on your account", XP.parent.ward],
    ["Each successful payment", XP.parent.payment],
    ["Renewing before access runs out (bonus)", XP.parent.earlyRenewal],
    ["Checking your child's classes, timetable or progress (once a day)", XP.parent.checkIn],
    ["Each day you use Yare Height", XP.parent.activeDay],
    ["Every badge you unlock", XP.parent.badge],
  ],
  teacher: [
    ["Host a live session", XP.teacher.session],
    ["Start a session on time (bonus)", XP.teacher.onTime],
    ["Share a study material or class assignment", XP.teacher.resource],
    ["Each day you use Yare Height", XP.teacher.activeDay],
    ["Every badge you unlock", XP.teacher.badge],
  ],
};

const TERM_DAYS = 90;
const DAY = 86_400_000;
const oid = (v) => new mongoose.Types.ObjectId(String(v));
const pct = (a, b) => (b > 0 ? Math.round((a / b) * 1000) / 10 : 0);

/** Hour of day in Lagos time (sessions are scheduled in local time). */
const lagosHour = (d) => Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Lagos", hour: "2-digit", hour12: false }).format(new Date(d))) % 24;

/** Longest and current run of consecutive days in a set of YYYY-MM-DD keys. */
const streaks = (days) => {
  const sorted = [...new Set(days)].sort();
  let longest = 0;
  let run = 0;
  let prev = null;
  for (const d of sorted) {
    const t = new Date(`${d}T12:00:00`).getTime();
    run = prev !== null && Math.round((t - prev) / DAY) === 1 ? run + 1 : 1;
    longest = Math.max(longest, run);
    prev = t;
  }
  // The current streak counts if the run reaches today or yesterday.
  const today = new Date(`${dayKey()}T12:00:00`).getTime();
  const current = prev !== null && Math.round((today - prev) / DAY) <= 1 ? run : 0;
  return { longest, current };
};

/** Monday-based week index, for "checked in every week" badges. */
const weekIndex = (d) => {
  const t = new Date(`${d}T12:00:00`);
  const monday = new Date(t);
  monday.setDate(t.getDate() - ((t.getDay() + 6) % 7));
  return Math.round(monday.getTime() / (7 * DAY));
};

/** Consecutive weeks with at least one day, ending this week (or last week if this week is empty so far). */
const consecutiveWeeks = (days) => {
  const weeks = new Set(days.map(weekIndex));
  let w = weekIndex(dayKey());
  if (!weeks.has(w)) w -= 1;
  let n = 0;
  while (weeks.has(w)) {
    n++;
    w--;
  }
  return n;
};

const tierFor = (role, xp) => {
  const list = TIERS[role];
  let i = 0;
  for (let k = 0; k < list.length; k++) if (xp >= list[k][1]) i = k;
  const [name, minXp] = list[i];
  const next = list[i + 1] ? { name: list[i + 1][0], minXp: list[i + 1][1], xpToGo: list[i + 1][1] - xp } : null;
  const progress = next ? Math.max(0, Math.min(1, (xp - minXp) / (next.minXp - minXp))) : 1;
  return { tier: { index: i, name, minXp, of: list.length }, next, progress, tiers: list.map(([n, m]) => ({ name: n, minXp: m })) };
};

const badge = (id, name, description, howTo, current, target, unlocked = current >= target) => ({
  id,
  name,
  description,
  howTo,
  unlocked: Boolean(unlocked),
  progress: { current: Math.max(0, Math.min(current, target)), target },
});

const eventsFor = (userId, kinds, since) =>
  ActivityEvent.find({ userId: oid(userId), kind: { $in: kinds }, ...(since ? { at: { $gte: since } } : {}) })
    .select("kind day classId subjectId sessionStart early onTime key at userId")
    .lean();

const finish = (role, xp, badges, stats) => ({
  role,
  xp,
  ...tierFor(role, xp),
  badges,
  stats,
  xpRules: XP_RULES[role].map(([label, points]) => ({ label, xp: points })),
});

// ───────────────────────────── Shared helpers ─────────────────────────────

/** Classes a student belongs to: picked directly, through enrolled subjects, or through a group. */
const classesForStudent = async (student) => {
  const or = [{ studentIds: student._id }];
  if (Array.isArray(student.subjects) && student.subjects.length) {
    or.push({ audience: { $in: ["general", "grade"] }, subjectId: { $in: student.subjects } });
  }
  const StudentGroup = require("../models/StudentGroup");
  const groups = await StudentGroup.find({ studentIds: student._id }).select("_id").lean();
  if (groups.length) or.push({ audience: "groups", groupIds: { $in: groups.map((g) => g._id) } });
  return Class.find({ $or: or }).select("schedules subjectId title").lean();
};

/** Scheduled sessions (already started) in [from, now] across classes. */
const scheduledSessions = (classes, from, now = new Date()) => {
  const out = [];
  const day = new Date(from);
  day.setHours(12, 0, 0, 0);
  while (day.getTime() <= now.getTime() + DAY) {
    for (const cls of classes) {
      for (const o of occurrencesOnDay(cls, day)) {
        if (o.startsAt >= from && o.startsAt <= now) out.push({ classId: String(cls._id), startsAt: o.startsAt });
      }
    }
    day.setDate(day.getDate() + 1);
  }
  return out;
};

const sessionKey = (classId, start) => `${classId}:${new Date(start).toISOString()}`;

/** A student's attendance this term: sessions joined / sessions scheduled for them. */
const attendanceFor = async (student, joins) => {
  const now = new Date();
  const from = new Date(Math.max(now.getTime() - TERM_DAYS * DAY, new Date(student.createdAt || 0).getTime()));
  const classes = await classesForStudent(student);
  const scheduled = scheduledSessions(classes, from, now);
  const keys = new Set(scheduled.map((s) => sessionKey(s.classId, s.startsAt)));
  const attended = new Set(joins.filter((e) => e.sessionStart && e.classId).map((e) => sessionKey(e.classId, e.sessionStart)).filter((k) => keys.has(k))).size;
  return { scheduled: scheduled.length, attended, attendance: pct(attended, scheduled.length) };
};

// ───────────────────────────── Students ─────────────────────────────

const studentRank = async (userId) => {
  const student = await Student.findById(userId).select("gradeId subjects createdAt").lean();
  if (!student) return null;
  const events = await eventsFor(userId, ["active_day", "class_joined", "class_participated", "sandbox_run"]);
  const joins = events.filter((e) => e.kind === "class_joined");
  const early = joins.filter((e) => e.early).length;
  const evening = joins.filter((e) => lagosHour(e.sessionStart || e.at) >= 18).length;
  const participated = events.filter((e) => e.kind === "class_participated").length;
  const sandboxRuns = events.filter((e) => e.kind === "sandbox_run").length;
  const sandboxDays = new Set(events.filter((e) => e.kind === "sandbox_run").map((e) => e.day)).size;
  const activeDays = [...new Set(events.map((e) => e.day))];
  const { longest, current } = streaks(activeDays);
  const subjects = new Set(joins.map((e) => e.subjectId && String(e.subjectId)).filter(Boolean)).size;
  const att = await attendanceFor(student, joins);

  // Top of the Class: most live classes joined this term among students in the same class level.
  let classPosition = null;
  let topOther = 0;
  const myTermJoins = joins.filter((e) => new Date(e.at) >= new Date(Date.now() - TERM_DAYS * DAY)).length;
  if (student.gradeId) {
    const mates = await Student.find({ gradeId: student.gradeId, _id: { $ne: student._id } }).select("_id").limit(2000).lean();
    if (mates.length) {
      const counts = await ActivityEvent.aggregate([
        { $match: { kind: "class_joined", userId: { $in: mates.map((m) => m._id) }, at: { $gte: new Date(Date.now() - TERM_DAYS * DAY) } } },
        { $group: { _id: "$userId", n: { $sum: 1 } } },
      ]);
      topOther = counts.reduce((m, c) => Math.max(m, c.n), 0);
      classPosition = 1 + counts.filter((c) => c.n > myTermJoins).length;
    }
  }
  const topOfClass = classPosition === 1 && myTermJoins >= 5 && myTermJoins > topOther;

  const badges = [
    badge("first_bell", "First Bell", "Joined your first live class.", "Join any live class.", joins.length, 1),
    badge("early_bird", "Early Bird", "Joined 5 classes before they started.", "Join 5 live classes before the start time.", early, 5),
    badge("streak_7", "7-Day Streak", "Active 7 days in a row.", "Use Yare Height 7 days in a row.", longest, 7),
    badge("streak_14", "14-Day Unstoppable", "Active 14 days in a row.", "Keep your streak going for 14 days in a row.", longest, 14),
    badge("streak_30", "30-Day Legend", "Active 30 days in a row.", "Keep your streak going for 30 days in a row.", longest, 30),
    badge("multi_subject", "Multi-Subject Explorer", "Active in 3 or more subjects.", "Join live classes in 3 different subjects.", subjects, 3),
    badge("night_owl", "Night Owl", "Joined an evening class.", "Join a live class that starts at 6pm or later.", evening, 1),
    badge("active_participant", "Active Participant", "Took part in 10 live classes.", "Raise your hand or chat in 10 different live classes.", participated, 10),
    badge(
      "perfect_term",
      "Perfect Term",
      "95%+ attendance this term.",
      "Attend at least 95% of your scheduled classes this term (needs 10+ sessions).",
      Math.floor(att.attendance),
      95,
      att.scheduled >= 10 && att.attendance >= 95,
    ),
    badge(
      "top_of_class",
      "Top of the Class",
      "Joined the most live classes in your class level this term.",
      "Join more live classes this term than anyone else in your class level (at least 5).",
      myTermJoins,
      Math.max(5, topOther + 1),
      topOfClass,
    ),
    badge("sandbox_coder", "Sandbox Coder", "Ran code in the Code Sandbox.", "Open the Code Sandbox and run any example.", sandboxRuns, 1),
  ];
  const x = XP.student;
  const unlocked = badges.filter((b) => b.unlocked).length;
  const xp =
    joins.length * x.classJoined +
    early * x.earlyJoin +
    activeDays.length * x.activeDay +
    Math.min(subjects, 10) * x.subject +
    participated * x.participation +
    sandboxDays * x.sandboxDay +
    unlocked * x.badge;
  return finish("student", xp, badges, {
    classesJoined: joins.length,
    earlyJoins: early,
    eveningClasses: evening,
    participated,
    activeDays: activeDays.length,
    currentStreak: current,
    longestStreak: longest,
    subjects,
    attendance: att.attendance,
    sessionsThisTerm: att.scheduled,
    attendedThisTerm: att.attended,
    classPosition: classPosition || 0,
    sandboxDays,
  });
};

// ───────────────────────────── Parents ─────────────────────────────

const parentRank = async (userId) => {
  const Transaction = mongoose.models.Transaction || require("../models/Transaction");
  const ManualPayment = mongoose.models.ManualPayment || require("../models/ManualPayment");
  const LessonFee = mongoose.models.LessonFee || require("../models/LessonFee");
  const yearAgo = new Date(Date.now() - 365 * DAY);
  const [children, paystack, manual, events, fees] = await Promise.all([
    Student.find({ parentId: oid(userId) }).select("gradeId subjects createdAt").lean(),
    Transaction.countDocuments({ parentId: oid(userId), status: "success" }),
    ManualPayment.countDocuments({ parentId: oid(userId), status: "approved" }),
    eventsFor(userId, ["active_day", "ward_checked", "renewal_missed", "renewal_early"]),
    LessonFee.find({ payerId: oid(userId), $or: [{ "paid.isPaid": true }, { reference: /^manual-/ }] }).select("duration").lean(),
  ]);
  const wards = children.length;
  const payments = paystack + manual;
  const checkDays = events.filter((e) => e.kind === "ward_checked").map((e) => e.day);
  const checkWeeks = consecutiveWeeks(checkDays);
  const missed = events.filter((e) => e.kind === "renewal_missed" && new Date(e.at) >= yearAgo).length;
  const earlyRenewals = events.filter((e) => e.kind === "renewal_early").length;
  const activeDays = [...new Set(events.filter((e) => e.kind === "active_day" || e.kind === "ward_checked").map((e) => e.day))];
  const { current } = streaks(activeDays);
  const termPlans = fees.filter((f) => Number(f.duration) >= 84).length;

  // 100% Ward Attendance: any child with a perfect attendance record this term (10+ sessions).
  let bestAttendance = 0;
  let perfectChild = false;
  for (const child of children.slice(0, 10)) {
    const joins = await ActivityEvent.find({ userId: child._id, kind: "class_joined" }).select("classId sessionStart").lean();
    const a = await attendanceFor(child, joins);
    if (a.scheduled >= 10) {
      bestAttendance = Math.max(bestAttendance, a.attendance);
      if (a.attendance >= 100) perfectChild = true;
    }
  }

  const badges = [
    badge("first_step", "First Step", "Linked your first child.", "Add a child to your account.", wards, 1),
    badge(
      "consistency_champion",
      "Consistency Champion",
      "Zero missed renewals.",
      missed ? "Renew before access ends. A missed renewal in the last 12 months keeps this locked." : "Make 2 payments with no missed renewals in the last 12 months.",
      missed ? 0 : payments,
      2,
      payments >= 2 && missed === 0,
    ),
    badge("active_watcher", "Active Watcher", "Checked your child's schedule or progress every week.", "Look at your child's classes, timetable or progress at least once a week for 4 weeks in a row.", checkWeeks, 4),
    badge("multi_ward_hero", "Multi-Ward Hero", "Supporting 2 or more children.", "Add a second child to your account.", wards, 2),
    badge("early_bird_payer", "Early Bird Payer", "Renewed before access ran out.", "Renew a child's plan while their current one is still running.", earlyRenewals, 1),
    badge("term_supporter", "Term Supporter", "Paid for a full term.", "Choose a term-length plan (about 3 months) for a child.", termPlans, 1),
    badge(
      "full_ward_attendance",
      "100% Ward Attendance",
      "A child attended every scheduled class this term.",
      "Help a child attend 100% of their scheduled classes this term (at least 10 sessions).",
      Math.floor(bestAttendance),
      100,
      perfectChild,
    ),
  ];
  const x = XP.parent;
  const unlocked = badges.filter((b) => b.unlocked).length;
  const xp = wards * x.ward + payments * x.payment + earlyRenewals * x.earlyRenewal + checkDays.length * x.checkIn + activeDays.length * x.activeDay + unlocked * x.badge;
  return finish("parent", xp, badges, {
    wards,
    payments,
    earlyRenewals,
    missedRenewals: missed,
    termPlans,
    checkInDays: checkDays.length,
    checkInWeeksInARow: checkWeeks,
    activeDays: activeDays.length,
    currentStreak: current,
    bestWardAttendance: bestAttendance,
  });
};

// ───────────────────────────── Teachers ─────────────────────────────

const teacherRank = async (userId) => {
  const ClassAssignment = mongoose.models.ClassAssignment || require("../models/ClassAssignment");
  const [events, assignments, myClasses] = await Promise.all([
    eventsFor(userId, ["active_day", "session_hosted", "resource_shared"]),
    ClassAssignment.countDocuments({ teacherId: oid(userId) }).catch(() => 0),
    Class.find({ $or: [{ teacherId: oid(userId) }, { teacherIds: oid(userId) }] }).select("schedules audience gradeId groupIds studentIds").lean(),
  ]);
  const hosted = events.filter((e) => e.kind === "session_hosted");
  const onTime = hosted.filter((e) => e.onTime).length;
  const resources = assignments + events.filter((e) => e.kind === "resource_shared").length;
  const activeDays = [...new Set(events.map((e) => e.day))];
  const { current } = streaks(activeDays);

  // Turnout + repeat students, from students' joins to the sessions this teacher hosted.
  const since = new Date(Date.now() - TERM_DAYS * DAY);
  const hostedKeys = hosted.filter((e) => e.classId).map((e) => `class:${String(e.key).replace(/^host:/, "")}`);
  const classIds = [...new Set(hosted.filter((e) => e.classId).map((e) => String(e.classId)))];
  let turnoutSessions = 0;
  let turnoutSum = 0;
  let loyalStudents = 0;
  if (classIds.length) {
    const joins = await ActivityEvent.find({ kind: "class_joined", key: { $in: hostedKeys.slice(-2000) } }).select("key userId").lean();
    const perSession = {};
    const perStudent = {};
    for (const j of joins) {
      perSession[j.key] = (perSession[j.key] || 0) + 1;
      perStudent[String(j.userId)] = (perStudent[String(j.userId)] || 0) + 1;
    }
    loyalStudents = Object.values(perStudent).filter((n) => n >= 5).length;
    const recent = hosted.filter((e) => new Date(e.at) >= since && e.classId).slice(-200);
    const classes = await Class.find({ _id: { $in: [...new Set(recent.map((e) => String(e.classId)))].map(oid) } }).select("audience gradeId groupIds studentIds").lean();
    const audience = {};
    for (const c of classes) audience[String(c._id)] = (await resolveStudentIds(c)).length;
    for (const e of recent) {
      const size = audience[String(e.classId)] || 0;
      if (!size) continue;
      turnoutSessions++;
      turnoutSum += Math.min(1, (perSession[`class:${String(e.key).replace(/^host:/, "")}`] || 0) / size);
    }
  }
  const turnout = turnoutSessions ? Math.round((turnoutSum / turnoutSessions) * 1000) / 10 : 0;

  // Zero Missed Classes: every scheduled session of their classes in the last 30 days was hosted.
  const scheduled = scheduledSessions(myClasses, new Date(Date.now() - 30 * DAY), new Date(Date.now() - 30 * 60_000));
  const hostedSet = new Set(hosted.filter((e) => e.sessionStart && e.classId).map((e) => sessionKey(e.classId, e.sessionStart)));
  const hostedScheduled = scheduled.filter((s) => hostedSet.has(sessionKey(s.classId, s.startsAt))).length;
  const missedSessions = scheduled.length - hostedScheduled;

  const badges = [
    badge("first_lecture", "First Lecture", "Hosted your first live class.", "Start a live class as the host.", hosted.length, 1),
    badge("clockwork", "Clockwork", "Started 10 sessions right on time.", "Open 10 live sessions within 10 minutes before to 2 minutes after the start time.", onTime, 10),
    badge("resource_builder", "Resource Builder", "Shared 5+ study materials.", "Share 5 study materials or class assignments.", resources, 5),
    badge(
      "full_house",
      "Full House",
      "90%+ average class turnout.",
      "Keep average turnout at 90% or more across at least 5 sessions this term.",
      Math.floor(turnout),
      90,
      turnoutSessions >= 5 && turnout >= 90,
    ),
    badge("fifty_sessions", "50 Sessions Milestone", "Taught 50 live sessions.", "Host 50 live sessions.", hosted.length, 50),
    badge("century_club", "Century Club", "Taught 100 live sessions.", "Host 100 live sessions.", hosted.length, 100),
    badge(
      "zero_missed",
      "Zero Missed Classes",
      "Hosted every scheduled session for 30 days.",
      "Host every scheduled session of your classes for 30 days (at least 8 sessions).",
      hostedScheduled,
      Math.max(8, scheduled.length),
      scheduled.length >= 8 && missedSessions === 0,
    ),
    badge("student_favorite", "Student Favorite", "10 students keep coming back.", "Have 10 students attend 5 or more of your sessions.", loyalStudents, 10),
  ];
  const x = XP.teacher;
  const unlocked = badges.filter((b) => b.unlocked).length;
  const xp = hosted.length * x.session + onTime * x.onTime + resources * x.resource + activeDays.length * x.activeDay + unlocked * x.badge;
  return finish("teacher", xp, badges, {
    sessionsHosted: hosted.length,
    onTimeStarts: onTime,
    resourcesShared: resources,
    averageTurnout: turnout,
    turnoutSessions,
    loyalStudents,
    scheduledLast30: scheduled.length,
    missedLast30: missedSessions,
    activeDays: activeDays.length,
    currentStreak: current,
  });
};

// ───────────────────────────── Entry point ─────────────────────────────

const cache = new Map(); // `${role}:${id}` -> { at, value }
const CACHE_MS = 60_000;

/** Rank data for one account, or null for roles without ranks (admins). */
const getRank = async (userType, userId) => {
  const role = userType === "student" || userType === "parent" || userType === "teacher" ? userType : null;
  if (!role || !mongoose.isValidObjectId(String(userId))) return null;
  const k = `${role}:${userId}`;
  const hit = cache.get(k);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  const value = role === "student" ? await studentRank(userId) : role === "parent" ? await parentRank(userId) : await teacherRank(userId);
  if (cache.size > 5000) cache.clear();
  cache.set(k, { at: Date.now(), value });
  return value;
};

module.exports = { getRank, TIERS, XP, XP_RULES, streaks, consecutiveWeeks, tierFor, scheduledSessions, lagosHour };
