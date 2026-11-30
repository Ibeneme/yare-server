const cron = require("node-cron");
const AnalyticsDaily = require("../models/AnalyticsDaily");
const { ANALYTICS_RETENTION_DAYS } = require("../config/analytics");

const startAnalyticsCleanupJob = () => {
  cron.schedule("30 3 * * *", async () => {
    try {
      await AnalyticsDaily.deleteMany({ at: { $lt: new Date(Date.now() - ANALYTICS_RETENTION_DAYS * 86_400_000) } });
    } catch (e) {
      console.error("[analytics] cleanup failed:", e.message);
    }
  }, { timezone: process.env.TZ });
};

module.exports = { startAnalyticsCleanupJob };
