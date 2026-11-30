const express = require("express");
const cors = require("cors");
const { CORS_ORIGINS, TRUST_PROXY } = require("./config/env");
const routes = require("./routes");
const { paystackWebhook } = require("./controllers/payment.controller");
const { notFound, errorHandler } = require("./middlewares/errorHandler");
const { studentReadOnlyGuard } = require("./middlewares/studentAccess.middleware");
const { maintenanceGate } = require("./middlewares/maintenance.middleware");
const { securityHeaders, sanitizeBody, rateLimit, bodyEmail } = require("./middlewares/security.middleware");
const { rooms } = require("./sockets/roomState");

const MIN = 60_000;
/** Applies a limiter to POST requests only. */
const postOnly = (limiter) => (req, res, next) => (req.method === "POST" ? limiter(req, res, next) : next());

/** Brute-force protection for every unauthenticated credential/code endpoint. */
const authLimits = () => {
  const perIp = rateLimit({ windowMs: 15 * MIN, max: 30 });
  const perAccount = rateLimit({ windowMs: 15 * MIN, max: 10, key: (req) => `acct:${bodyEmail(req) || req.ip}` });
  const codes = rateLimit({ windowMs: 15 * MIN, max: 5, key: (req) => `otp:${bodyEmail(req) || req.ip}` });
  const signup = rateLimit({ windowMs: 60 * MIN, max: 20 });

  return [
    // sign in
    [["/api/users/auth/signin", "/api/admin/login"], [perIp, perAccount]],
    // codes sent by email (also stops email bombing)
    [["/api/users/forgot-password", "/api/users/resend-otp", "/api/admin/forgot-password", "/api/admin/resend-otp", "/api/users/register-parent"], [perIp, codes]],
    // code checks and resets
    [
      ["/api/users/verify-forgot-password", "/api/admin/verify-forgot-password", "/api/users/reset-password", "/api/admin/reset-password", "/api/users/register-students", "/api/users/register-students-array"],
      [perIp, perAccount],
    ],
    [["/api/users/signup/student"], [signup]],
    [["/api/accounts/change-password", "/api/accounts/pin"], [perIp]],
    // live username checks while typing: generous, but not a scraping tool
    [["/api/usernames/check"], [rateLimit({ windowMs: MIN, max: 60, message: "Slow down a little and try again." })]],
    [["/api/accounts/username"], [rateLimit({ windowMs: 15 * MIN, max: 20 })]],
    [["/api/accounts/avatar", "/api/accounts/teen-avatar", "/api/accounts/teen-mode"], [rateLimit({ windowMs: 15 * MIN, max: 60 })]],
    // Developer Sandbox (Beta): Rust runs go to an outside runner, so keep them modest.
    [["/api/sandbox/run"], [
      rateLimit({ windowMs: MIN, max: 8, message: "You're running Rust code very quickly. Wait a minute and try again." }),
      rateLimit({ windowMs: 60 * MIN, max: 120, message: "Hourly Rust run limit reached. Try again later." }),
    ]],
    // Creating share links is limited; opening them isn't (beyond the general API limits).
    [["/api/sandbox/snippets"], [postOnly(rateLimit({ windowMs: 60 * MIN, max: 60, message: "Too many share links for now. Try again later." }))]],
  ];
};

const createApp = () => {
  const app = express();
  app.disable("x-powered-by");
  // Behind Render's proxy: trust exactly that hop so req.ip is the real client (rate limits, logs).
  app.set("trust proxy", TRUST_PROXY);

  // Only our own web app may call the API with credentials. Requests without an Origin header
  // (server-to-server, Paystack webhooks, curl) aren't browser-driven and pass through.
  const corsOptions = {
    origin: (origin, cb) => cb(null, !origin || CORS_ORIGINS.includes(origin.replace(/\/+$/, ""))),
    methods: ["GET", "HEAD", "PUT", "PATCH", "POST", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "X-Requested-With"],
    credentials: true,
    maxAge: 600,
  };
  app.use(cors(corsOptions));
  app.use(securityHeaders);

  // Keep the raw bytes: Paystack signs the exact body, so the webhook must hash those, not re-serialised JSON.
  app.use(
    express.json({
      limit: "1mb",
      verify: (req, _res, buf) => {
        req.rawBody = buf;
      },
    }),
  );
  // `extended: false` never builds nested objects from form fields (no operator smuggling).
  app.use(express.urlencoded({ extended: false, limit: "100kb" }));
  app.use(sanitizeBody);

  // Paystack webhook (set this URL in the Paystack dashboard); verified by signature in the controller.
  app.post("/api/payment/webhook/paystack", paystackWebhook);

  app.get("/health", (req, res) => res.json({ ok: true, rooms: Object.keys(rooms).length }));

  for (const [paths, limiters] of authLimits()) app.use(paths, ...limiters);

  // Session endpoints run before the maintenance gate so people can still refresh and sign out.
  app.use("/api/auth", require("./routes/auth.routes"));

  app.use(maintenanceGate); // blocking maintenance window: admins only
  app.use(studentReadOnlyGuard); // view-only students cannot write (neutral message)
  app.use(routes);

  app.use(notFound);
  app.use(errorHandler);
  return app;
};

module.exports = { createApp };
