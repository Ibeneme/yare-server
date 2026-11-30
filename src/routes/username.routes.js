const router = require("express").Router();
const auth = require("../middlewares/auth.middleware");
const { checkAvailability } = require("../services/username.service");

/**
 * GET /api/usernames/check?u=ada_l — live availability check used while typing.
 * Public (registration needs it) and rate-limited in app.js. Says only whether the name is
 * free, never who has it.
 */
router.get("/check", auth.optional, async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  try {
    const result = await checkAvailability(req.query.u, req.user?.id);
    res.json({ success: true, ...result });
  } catch (e) {
    console.error("username check failed:", e.message);
    res.status(500).json({ success: false, message: "Could not check that username" });
  }
});

module.exports = router;
