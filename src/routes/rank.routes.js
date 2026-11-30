const router = require("express").Router();
const mongoose = require("mongoose");
const auth = require("../middlewares/auth.middleware");
const Student = require("../models/Student");
const { getRank } = require("../services/rank.service");

/** GET /api/ranks/me: the signed-in user's rank, XP and badges (students, parents, teachers). */
router.get("/me", auth, async (req, res) => {
  try {
    const rank = await getRank(req.user.userType, req.user.id);
    if (!rank) return res.json({ success: true, data: null }); // admins have no rank
    res.json({ success: true, data: rank });
  } catch (e) {
    console.error("rank failed:", e.message);
    res.status(500).json({ success: false, message: "Could not load your rank" });
  }
});

/**
 * GET /api/ranks/user/:userType/:id: someone else's rank card.
 * Allowed: admins (anyone), a parent (their own child), a teacher (students).
 */
router.get("/user/:userType/:id", auth, async (req, res) => {
  const { userType, id } = req.params;
  if (!["student", "parent", "teacher"].includes(userType) || !mongoose.isValidObjectId(id)) {
    return res.status(400).json({ success: false, message: "Invalid request" });
  }
  const me = req.user;
  let allowed = me.userType === "admin" || (String(me.id) === String(id) && me.userType === userType);
  if (!allowed && me.userType === "parent" && userType === "student") {
    allowed = Boolean(await Student.exists({ _id: id, parentId: me.id }));
  }
  if (!allowed && me.userType === "teacher" && userType === "student") allowed = true;
  if (!allowed) return res.status(403).json({ success: false, message: "Not allowed" });
  try {
    res.json({ success: true, data: await getRank(userType, id) });
  } catch (e) {
    console.error("rank failed:", e.message);
    res.status(500).json({ success: false, message: "Could not load rank" });
  }
});

module.exports = router;
