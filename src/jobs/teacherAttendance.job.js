const cron = require("node-cron");
const { checkNoShows } = require("../services/attendance.service");

let running = false;
const tick = async () => {
  if (running) return;
  running = true;
  try {
    await checkNoShows();
  } catch (e) {
    console.error("[attendance] job error:", e.message);
  } finally {
    running = false;
  }
};

const startTeacherAttendanceJob = () => {
  cron.schedule("* * * * *", tick, { timezone: process.env.TZ });
  console.log("Teacher attendance monitor running (every minute)");
};

module.exports = { startTeacherAttendanceJob, tick };
