require("./env");
/**
 * Analytics settings.
 *
 * ANALYTICS_EXCLUDED_EMAILS: accounts whose activity never appears in page-visit, feature-usage or
 * login analytics (owner / test accounts). Comma-separated or a JSON array in the environment,
 * e.g. ANALYTICS_EXCLUDED_EMAILS=a@x.com,b@y.com . Values are trimmed and lower-cased.
 * When the variable is not set, the two default owner emails below are used.
 */
const DEFAULT_EXCLUDED = ["ikennaibenemee@gmail.com", "ibenemeikenna2021@gmail.com"];

const normalize = (list) => [...new Set((list || []).map((e) => String(e || "").trim().toLowerCase()).filter(Boolean))];

const parse = (raw) => {
  if (raw === undefined || raw === null || String(raw).trim() === "") return null;
  const s = String(raw).trim();
  if (s.startsWith("[")) {
    try {
      const arr = JSON.parse(s);
      if (Array.isArray(arr)) return arr;
    } catch {
      /* fall through to comma parsing */
    }
  }
  return s.split(",");
};

const ANALYTICS_EXCLUDED_EMAILS = normalize(parse(process.env.ANALYTICS_EXCLUDED_EMAILS) || DEFAULT_EXCLUDED);

const isExcludedEmail = (email) => ANALYTICS_EXCLUDED_EMAILS.includes(String(email || "").trim().toLowerCase());

module.exports = {
  ANALYTICS_EXCLUDED_EMAILS,
  isExcludedEmail,
  normalizeEmails: normalize,
  /** Analytics rows older than this are deleted automatically. */
  ANALYTICS_RETENTION_DAYS: Number(process.env.ANALYTICS_RETENTION_DAYS) || 400,
  /** A teacher counts as a no-show when nobody has opened the session this many minutes after the start. */
  TEACHER_NOSHOW_MINUTES: Number(process.env.TEACHER_NOSHOW_MINUTES) || 10,
  /** Where attendance alert emails go (comma-separated). Falls back to the Super Admin / all admins. */
  ADMIN_ALERT_EMAILS: normalize(parse(process.env.ADMIN_ALERT_EMAILS) || []),
};
