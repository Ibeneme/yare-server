const express = require("express");
const Parent = require("../models/Parent");
const Student = require("../models/Student");
const sendEmail = require("../services/mail.service");
const generatePassword = require("../services/password.service");
const auth = require("../middlewares/auth.middleware");
const { revokeAllForUser } = require("../services/session.service");

const router = express.Router();

// Legacy parent management: admins only (it previously had no authentication at all).
router.use(...auth.adminOnly);

router.post("/", async (req, res) => {
  const { firstName, lastName, email, phoneNumber, children = [] } = req.body;

  try {
    const existing = await Parent.findOne({ email });
    if (existing)
      return res.status(400).json({ message: "Parent already exists." });

    const password = generatePassword();
    const newParent = new Parent({
      firstName,
      lastName,
      email,
      phoneNumber,
      password,
    });

    let childDocs = [];

    if (Array.isArray(children) && children.length > 0) {
      childDocs = await Promise.all(
        children.map(async (child) => {
          const studentPassword = generatePassword();
          // eslint-disable-next-line no-unused-vars
          const { username, schoolId, pinHash, quickPinEnabled, pinSetAt, pinFailedCount, pinLockedUntil, avatarConfig, teenAvatar, ...fields } = child || {};
          const student = new Student({
            ...fields,
            password: studentPassword,
          });

          await student.save();
          await sendEmail(
            child.email,
            "Student Account Created",
            `Your login credentials:\nUsername: ${child.username}\nPassword: ${studentPassword}`
          );

          return student._id;
        })
      );
    }

    newParent.children = childDocs;
    await newParent.save();
    await sendEmail(
      email,
      "Parent Account Created",
      `Your login credentials:\nEmail: ${email}\nPassword: ${password}`
    );

    res.status(201).json({
      message:
        children.length > 0
          ? "Parent and children created successfully."
          : "Parent created successfully.",
    });
  } catch (err) {
    console.error("Error creating parent:", err);
    res.status(500).json({ message: "Server error" });
  }
});

router.get("/", async (req, res) => {
  try {
    const parents = await Parent.find().populate("children");
    res.json(parents);
  } catch (err) {
    res.status(500).json({ message: "Server error" });
  }
});

router.get("/:id", async (req, res) => {
  try {
    const parent = await Parent.findById(req.params.id).populate("children");
    if (!parent) return res.status(404).json({ message: "Parent not found" });
    res.json(parent);
  } catch (err) {
    res.status(500).json({ message: "Server error" });
  }
});

router.put("/:id", async (req, res) => {
  const { firstName, lastName, phoneNumber } = req.body;
  try {
    const parent = await Parent.findByIdAndUpdate(
      req.params.id,
      { firstName, lastName, phoneNumber },
      { new: true }
    ).populate("children");

    if (!parent) return res.status(404).json({ message: "Parent not found" });
    res.json(parent);
  } catch (err) {
    res.status(500).json({ message: "Server error" });
  }
});

// DELETE parent
router.delete("/:id", async (req, res) => {
  try {
    const parent = await Parent.findById(req.params.id);
    if (!parent) return res.status(404).json({ message: "Parent not found" });

    // Delete children, then the parent, and end all their sessions
    const childIds = parent.children || [];
    await Student.deleteMany({ _id: { $in: childIds } });
    await parent.deleteOne();
    await revokeAllForUser(parent._id, "parent", "account_disabled");
    await require("../services/username.service").releaseUsernames(parent._id);
    await Promise.all(childIds.map((cid) => revokeAllForUser(cid, "student", "account_disabled")));
    res.json({ message: "Parent and children deleted successfully." });
  } catch (err) {
    res.status(500).json({ message: "Server error" });
  }
});

module.exports = router;
