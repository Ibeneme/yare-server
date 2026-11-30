const crypto = require("crypto");

/**
 * School IDs look like "YH-7K3Q9P": random (not sequential, so they can't be guessed by
 * counting), no look-alike characters (0/O, 1/I/L), and unique across students.
 */
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const PATTERN = /^YH-?[2-9A-HJ-KM-NP-Z]{6}$/;

const randomSchoolId = () => {
  let s = "";
  for (let i = 0; i < 6; i++) s += ALPHABET[crypto.randomInt(ALPHABET.length)];
  return `YH-${s}`;
};

/** Normalizes what a person typed ("yh7k3q9p", "YH-7K3Q9P ") to the stored form, or "" if it isn't one. */
const normalizeSchoolId = (v) => {
  if (typeof v !== "string") return "";
  const t = v.trim().toUpperCase().replace(/\s+/g, "");
  if (!PATTERN.test(t)) return "";
  return t.includes("-") ? t : `YH-${t.slice(2)}`;
};

/** A school/user ID not used by any account type (IDs are unique across all four). */
const generateUniqueSchoolId = async () => {
  const models = ["Student", "Parent", "Teacher", "Admin"].map((m) => require(`../models/${m}`));
  for (let i = 0; i < 8; i++) {
    const id = randomSchoolId();
    const used = await Promise.all(models.map((M) => M.exists({ schoolId: id })));
    if (!used.some(Boolean)) return id;
  }
  throw new Error("could not allocate a school ID");
};

/** Gives existing accounts a school/user ID (runs at startup; quick no-op once everyone has one). */
const backfillSchoolIds = async () => {
  let done = 0;
  for (const name of ["Student", "Parent", "Teacher", "Admin"]) done += await backfillModel(require(`../models/${name}`));
  if (done) console.log(`[schoolId] assigned IDs to ${done} account(s)`);
};

const backfillModel = async (Student) => {
  let done = 0;
  for (;;) {
    const batch = await Student.find({ $or: [{ schoolId: { $exists: false } }, { schoolId: null }, { schoolId: "" }] })
      .select("_id")
      .limit(200)
      .lean();
    if (!batch.length) break;
    for (const s of batch) {
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          await Student.updateOne({ _id: s._id }, { $set: { schoolId: await generateUniqueSchoolId() } });
          done++;
          break;
        } catch (e) {
          if (e.code !== 11000) throw e; // collision: try another
        }
      }
    }
  }
  return done;
};

module.exports = { randomSchoolId, normalizeSchoolId, generateUniqueSchoolId, backfillSchoolIds, SCHOOL_ID_PATTERN: PATTERN };
