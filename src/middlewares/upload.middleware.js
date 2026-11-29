const multer = require("multer");

const bad = (m, s = 400) => Object.assign(new Error(m), { status: s });

const MAX_RECEIPT_BYTES = 5 * 1024 * 1024; // 5 MB per file
const MAX_RECEIPTS = 5;

const RECEIPT_MIME_TYPES = new Set([
  "application/pdf",
  "image/jpeg",
  "image/png",
  "image/webp",
]);

/**
 * Checks the file's first bytes, so a renamed .exe cannot pass as "receipt.pdf".
 * Returns the real MIME type, or null when the content is not an allowed type.
 */
const sniffMime = (buf) => {
  if (!buf || buf.length < 12) return null;
  if (buf.slice(0, 5).toString("ascii") === "%PDF-") return "application/pdf";
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (buf.slice(0, 4).toString("ascii") === "RIFF" && buf.slice(8, 12).toString("ascii") === "WEBP") return "image/webp";
  return null;
};

const receiptMulter = multer({
  storage: multer.memoryStorage(), // buffers go straight to Backblaze, nothing is written to disk
  limits: { fileSize: MAX_RECEIPT_BYTES, files: MAX_RECEIPTS, fields: 30 },
  fileFilter: (_req, file, cb) => {
    if (!RECEIPT_MIME_TYPES.has(file.mimetype)) {
      return cb(bad("Receipts must be PDF, JPG, PNG or WEBP files"));
    }
    cb(null, true);
  },
});

const MULTER_MESSAGES = {
  LIMIT_FILE_SIZE: `Each receipt must be ${MAX_RECEIPT_BYTES / (1024 * 1024)} MB or smaller`,
  LIMIT_FILE_COUNT: `You can upload at most ${MAX_RECEIPTS} receipts at once`,
  LIMIT_UNEXPECTED_FILE: `Upload receipts in the "receipts" field (max ${MAX_RECEIPTS})`,
};

/**
 * Accepts up to MAX_RECEIPTS files in the multipart field "receipts".
 * Multer errors become 400s for the shared errorHandler, and every file's content is verified.
 */
const uploadReceipts = (req, res, next) => {
  receiptMulter.array("receipts", MAX_RECEIPTS)(req, res, (err) => {
    if (err) {
      if (err instanceof multer.MulterError) {
        return next(bad(MULTER_MESSAGES[err.code] || err.message));
      }
      return next(err.status ? err : bad(err.message));
    }
    for (const file of req.files || []) {
      const real = sniffMime(file.buffer);
      if (!real) return next(bad(`"${file.originalname}" is not a valid PDF or image file`));
      file.mimetype = real; // trust the bytes, not the browser's label
    }
    next();
  });
};

module.exports = { uploadReceipts, MAX_RECEIPTS, MAX_RECEIPT_BYTES, sniffMime };
