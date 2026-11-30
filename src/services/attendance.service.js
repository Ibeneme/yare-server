const Class = require("../models/Class");
const Teacher = require("../models/Teacher");
const Admin = require("../models/Admin");
const ActivityEvent = require("../models/ActivityEvent");
const TeacherAttendanceAlert = require("../models/TeacherAttendanceAlert");
const sendEmail = require("./mail.service");
const { occurrencesOnDay } = require("./schedule.service");
const { ADMIN_ALERT_EMAILS, TEACHER_NOSHOW_MINUTES } = require("../config/analytics");
const { SUPER_ADMIN_EMAIL, FRONTEND_URL } = require("../config/env");

/**
 * Teacher attendance monitoring.
 *  - no_show: a scheduled session passed its start window and nobody on the teaching side
 *    (the assigned teacher, or an admin standing in) opened the room.
 *  - wrong_section: a teacher tried to enter a class they aren't assigned to.
 * Each problem is stored once (unique per reason + session + teacher) and emailed once.
 */

const MIN = 60_000;
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const when = (d) => new Date(d).toLocaleString("en-NG", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: process.env.TZ || "Africa/Lagos" });
const fullName = (t) => (t ? `${t.firstName || ""} ${t.lastName || ""}`.trim() : "");

/** Who gets the email: ADMIN_ALERT_EMAILS, else the Super Admin, else every admin account. */
const adminRecipients = async () => {
  if (ADMIN_ALERT_EMAILS.length) return ADMIN_ALERT_EMAILS;
  if (SUPER_ADMIN_EMAIL) return [SUPER_ADMIN_EMAIL];
  const admins = await Admin.find().select("email").lean();
  return [...new Set(admins.map((a) => String(a.email || "").toLowerCase()).filter(Boolean))];
};

const REASON_TEXT = {
  no_show: "Teacher did not start the class",
  wrong_section: "Teacher tried to join a class they are not assigned to",
};

const alertHtml = (a) => `
<div style="font-family:Arial,Helvetica,sans-serif;max-width:560px;margin:auto;border:1px solid #e5e7eb;border-radius:14px;overflow:hidden">
  <div style="background:#b42318;color:#fff;padding:16px 20px;font-size:17px;font-weight:700">Teacher attendance alert</div>
  <div style="padding:20px;color:#1f2937;font-size:14px;line-height:1.6">
    <p style="margin:0 0 12px"><strong>${esc(REASON_TEXT[a.reason])}</strong></p>
    <table style="width:100%;border-collapse:collapse">
      <tr><td style="padding:6px 0;color:#6b7280;width:150px">Teacher</td><td>${esc(a.teacherName || "Unknown")}${a.teacherEmail ? ` (${esc(a.teacherEmail)})` : ""}</td></tr>
      <tr><td style="padding:6px 0;color:#6b7280">Class</td><td>${esc(a.classTitle)}</td></tr>
      <tr><td style="padding:6px 0;color:#6b7280">Subject</td><td>${esc(a.subjectName || "-")}</td></tr>
      <tr><td style="padding:6px 0;color:#6b7280">${a.reason === "no_show" ? "Scheduled for" : "Attempted at"}</td><td>${esc(when(a.scheduledAt))}</td></tr>
      ${a.assignedTeacherName ? `<tr><td style="padding:6px 0;color:#6b7280">Assigned teacher</td><td>${esc(a.assignedTeacherName)}</td></tr>` : ""}
      <tr><td style="padding:6px 0;color:#6b7280">Reason</td><td>${esc(a.detail)}</td></tr>
    </table>
    <p style="margin:18px 0 0"><a href="${esc(FRONTEND_URL)}/app/admin/analytics" style="background:#1a5f3a;color:#fff;padding:10px 16px;border-radius:10px;text-decoration:none;font-weight:600">Open Platform Analytics</a></p>
  </div>
</div>`;

const sendAlertEmail = async (row) => {
  try {
    const to = await adminRecipients();
    if (!to.length) {
      row.emailStatus = "skipped";
      row.emailError = "No admin email address is configured";
    } else {
      const subject = `Attendance alert: ${row.teacherName || "A teacher"} (${row.classTitle})`;
      await sendEmail(to.join(","), subject, alertHtml(row), `${REASON_TEXT[row.reason]}\nTeacher: ${row.teacherName}\nClass: ${row.classTitle}\nWhen: ${when(row.scheduledAt)}\nReason: ${row.detail}`);
      row.emailStatus = "sent";
      row.emailedAt = new Date();
      row.emailedTo = to;
      row.emailError = "";
    }
  } catch (e) {
    row.emailStatus = "failed";
    row.emailError = String(e.message || e).slice(0, 200);
  }
  await row.save();
  return row;
};

/**
 * Creates the alert once, then emails once. Returns the row, or null when this exact alert
 * already exists (a repeat) so nobody gets duplicate emails.
 */
const raise = async (data) => {
  let row;
  try {
    row = await TeacherAttendanceAlert.create(data);
  } catch (e) {
    if (e && e.code === 11000) return null;
    throw e;
  }
  return sendAlertEmail(row);
};

const resendAlert = async (id) => {
  const row = await TeacherAttendanceAlert.findById(id);
  return row ? sendAlertEmail(row) : null;
};

/** Scans today's timetable for sessions whose teacher never showed. Safe to run every minute. */
const checkNoShows = async (now = new Date()) => {
  const classes = await Class.find({ "schedules.0": { $exists: true }, teacherId: { $ne: null } }).populate("subjectId", "name").lean();
  let raised = 0;
  for (const cls of classes) {
    for (const { startsAt } of occurrencesOnDay(cls, now)) {
      const late = now.getTime() - startsAt.getTime();
      // Overdue past the grace period, but only chase it for the next 3 hours.
      if (late < TEACHER_NOSHOW_MINUTES * MIN || late > 180 * MIN) continue;
      const opened = await ActivityEvent.exists({ classId: cls._id, kind: "session_hosted", sessionStart: startsAt });
      if (opened) continue;
      const teacher = await Teacher.findById(cls.teacherId).select("firstName lastName email").lean();
      const row = await raise({
        reason: "no_show",
        teacherId: cls.teacherId,
        teacherName: fullName(teacher),
        teacherEmail: teacher?.email || "",
        classId: cls._id,
        classTitle: cls.title,
        subjectName: cls.subjectId?.name || "",
        scheduledAt: startsAt,
        sessionKey: `${cls._id}:${startsAt.toISOString()}`,
        detail: `Nobody opened the class within ${TEACHER_NOSHOW_MINUTES} minutes of its scheduled start.`,
      });
      if (row) raised += 1;
    }
  }
  return raised;
};

/** A teacher tried to enter a class they aren't assigned to (called from the classroom socket). */
const reportWrongSection = async ({ teacherId, classId, now = new Date() }) => {
  try {
    const [cls, teacher] = await Promise.all([
      Class.findById(classId).select("title subjectId teacherId").populate("subjectId", "name").lean(),
      Teacher.findById(teacherId).select("firstName lastName email").lean(),
    ]);
    if (!cls || !teacher) return null;
    const assigned = cls.teacherId ? await Teacher.findById(cls.teacherId).select("firstName lastName").lean() : null;
    const hour = new Date(now);
    hour.setMinutes(0, 0, 0); // one alert per teacher per class per hour
    return await raise({
      reason: "wrong_section",
      teacherId,
      teacherName: fullName(teacher),
      teacherEmail: teacher.email || "",
      classId,
      classTitle: cls.title,
      subjectName: cls.subjectId?.name || "",
      scheduledAt: now,
      assignedTeacherName: fullName(assigned) || "No teacher assigned",
      sessionKey: `${classId}:${hour.toISOString()}`,
      detail: "This teacher tried to join or start a class section that is assigned to someone else.",
    });
  } catch (e) {
    console.error("[attendance] wrong-section report failed:", e.message);
    return null;
  }
};

module.exports = { checkNoShows, reportWrongSection, resendAlert, adminRecipients, raise };
