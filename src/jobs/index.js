const { startClassReminderJob } = require("./classReminder.job");
const { startSubscriptionExpiryJob } = require("./subscriptionExpiry.job");
const { startTeacherAttendanceJob } = require("./teacherAttendance.job");
const { startAnalyticsCleanupJob } = require("./analyticsCleanup.job");

const startJobs = () => {
  startClassReminderJob();
  startSubscriptionExpiryJob();
  startTeacherAttendanceJob();
  startAnalyticsCleanupJob();
};

module.exports = { startJobs };
