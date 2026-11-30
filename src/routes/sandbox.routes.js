const router = require("express").Router();
const crypto = require("crypto");
const auth = require("../middlewares/auth.middleware");
const SandboxSnippet = require("../models/SandboxSnippet");
const { runRust } = require("../services/rustRunner.service");

/**
 * Developer Sandbox (Beta).
 *   POST /api/sandbox/run/rust      { code }   compile & run Rust (forwarded, rate-limited)
 *   POST /api/sandbox/snippets      { state }  save a shared sandbox → { id }
 *   GET  /api/sandbox/snippets/:id             load a shared sandbox
 * Public on purpose so share links work for anyone; rate limits live in app.js.
 */

const MODES = ["web", "python", "rust", "rn"];
const MAX_STATE_BYTES = 200_000;
const ID_ALPHABET = "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const DAY = 86_400_000;
const newId = () => Array.from({ length: 10 }, () => ID_ALPHABET[crypto.randomInt(ID_ALPHABET.length)]).join("");

const send = (res, e, fallback) => {
  if (e && e.status && e.status < 600) return res.status(e.status).json({ success: false, message: e.message });
  console.error(fallback, e && e.message);
  return res.status(500).json({ success: false, message: fallback });
};

/** Only the fields the sandbox uses, all strings, within size limits. */
const cleanState = (s) => {
  if (!s || typeof s !== "object" || s.v !== 1 || !MODES.includes(s.mode) || !s.files || typeof s.files !== "object") {
    throw Object.assign(new Error("That sandbox can't be saved."), { status: 400 });
  }
  const allowedFiles = s.mode === "web" ? ["html", "css", "js"] : ["code"];
  const files = {};
  for (const k of allowedFiles) {
    if (s.files[k] !== undefined && typeof s.files[k] !== "string") throw Object.assign(new Error("That sandbox can't be saved."), { status: 400 });
    files[k] = s.files[k] || "";
  }
  const out = { v: 1, mode: s.mode, files };
  if (s.mode === "rn") out.lang = s.lang === "jsx" ? "jsx" : "tsx";
  const views = { web: ["desktop", "tablet", "mobile"], rn: ["ios", "android"] }[s.mode];
  if (views && views.includes(s.view)) out.view = s.view;
  const size = Buffer.byteLength(JSON.stringify(out));
  if (size > MAX_STATE_BYTES) throw Object.assign(new Error(`Sandboxes can be shared up to ${MAX_STATE_BYTES / 1000} KB.`), { status: 413 });
  return { state: out, size };
};

/** POST /api/sandbox/activity { mode }: counts a sandbox run toward the "Sandbox Coder" badge. */
router.post("/activity", auth.optional, (req, res) => {
  if (req.user) require("../services/activity.service").recordSandboxRun(req.user, req.body && req.body.mode);
  res.status(204).end();
});

router.post("/run/rust", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  try {
    const data = await runRust(req.body && req.body.code);
    res.json({ success: true, data });
  } catch (e) {
    send(res, e, "Couldn't run that Rust code.");
  }
});

router.post("/snippets", auth.optional, async (req, res) => {
  try {
    const { state, size } = cleanState(req.body && req.body.state);
    let id;
    for (let i = 0; i < 5; i++) {
      id = newId();
      try {
        await SandboxSnippet.create({
          _id: id,
          mode: state.mode,
          state,
          size,
          ownerId: req.user ? req.user.id : null,
          ownerType: req.user ? req.user.userType : null,
          expiresAt: new Date(Date.now() + 365 * DAY),
        });
        break;
      } catch (e) {
        if (e.code !== 11000 || i === 4) throw e;
      }
    }
    res.status(201).json({ success: true, data: { id } });
  } catch (e) {
    send(res, e, "Couldn't save the sandbox.");
  }
});

router.get("/snippets/:id", async (req, res) => {
  const id = String(req.params.id || "");
  if (!/^[a-zA-Z0-9]{6,16}$/.test(id)) return res.status(404).json({ success: false, message: "Not found" });
  try {
    // Each view pushes expiry out again, so links people use keep working.
    const doc = await SandboxSnippet.findOneAndUpdate(
      { _id: id },
      { $inc: { views: 1 }, $set: { expiresAt: new Date(Date.now() + 365 * DAY) } },
      { new: true },
    ).lean();
    if (!doc) return res.status(404).json({ success: false, message: "That sandbox link has expired or doesn't exist." });
    res.setHeader("Cache-Control", "private, max-age=60");
    res.json({ success: true, data: { state: doc.state, createdAt: doc.createdAt } });
  } catch (e) {
    send(res, e, "Couldn't load the sandbox.");
  }
});

module.exports = router;
