const mongoose = require("mongoose");

/**
 * A shared Developer Sandbox (Beta) snippet: the code, language and preview mode behind a
 * /sandbox/<id> link. Only used when a sandbox is too big to fit in the link itself.
 * Snippets are public to anyone with the link and expire after a year without views.
 */
const sandboxSnippetSchema = new mongoose.Schema(
  {
    _id: { type: String }, // short random id, e.g. "k3Hq9ZpT2a"
    mode: { type: String, enum: ["web", "python", "rust", "rn"], required: true },
    state: { type: Object, required: true },
    size: { type: Number, required: true },
    ownerId: { type: mongoose.Schema.Types.ObjectId, default: null },
    ownerType: { type: String, default: null },
    views: { type: Number, default: 0 },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true, versionKey: false },
);

sandboxSnippetSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model("SandboxSnippet", sandboxSnippetSchema);
