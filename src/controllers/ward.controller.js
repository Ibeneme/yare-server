const crypto = require("crypto");
const mongoose = require("mongoose");
const Student = require("../models/Student");
const Parent = require("../models/Parent");
const Grade = require("../models/Grade");
const Subject = require("../models/Subject");
const sendEmail = require("../services/mail.service");
const studentWelcomeEmail = require("../templates/studentWelcomeEmail");

const bad = (m, s = 400) => Object.assign(new Error(m), { status: s });
const SAFE = "-password -reports";
const POPULATE_WARD = [
  { path: "gradeId", select: "title" },
  { path: "subjects", select: "name code" },
];

/** Validate grade (if given) and active subjects independently — grades are not linked to subjects. */
const validateEnrollment = async (gradeId, subjectIds = []) => {
  if (gradeId) {
    if (
      !mongoose.Types.ObjectId.isValid(gradeId) ||
      !(await Grade.exists({ _id: gradeId }))
    ) {
      throw bad("Grade not found", 404);
    }
  }
  const uniqueSubjectIds = [...new Set((subjectIds || []).map(String).filter(Boolean))];
  if (uniqueSubjectIds.length) {
    if (uniqueSubjectIds.some((id) => !mongoose.Types.ObjectId.isValid(id))) {
      throw bad("One or more subject IDs are invalid");
    }
    const found = await Subject.find({
      _id: { $in: uniqueSubjectIds },
      isActive: true,
    })
      .select("_id")
      .lean();
    if (found.length !== uniqueSubjectIds.length)
      throw bad("One or more subjects do not exist");
  }
};

const syncSubjectChildren = async (studentId, before = [], after = []) => {
  const b = before.map(String);
  const a = after.map(String);
  const removed = b.filter((x) => !a.includes(x));
  const added = a.filter((x) => !b.includes(x));
  await Promise.all([
    removed.length &&
      Subject.updateMany(
        { _id: { $in: removed } },
        { $pull: { children: studentId } },
      ),
    added.length &&
      Subject.updateMany(
        { _id: { $in: added } },
        { $addToSet: { children: studentId } },
      ),
  ]);
};

const listWards = async (req, res) => {
  const data = await Student.find({ parentId: req.user.id })
    .select(SAFE)
    .populate(POPULATE_WARD)
    .lean();
  res.json({ success: true, data });
};

const addWard = async (req, res) => {
  const body = req.body && typeof req.body === "object" ? req.body : {};
  const {
    firstName,
    lastName,
    email,
    password: rawPassword,
    gradeId,
  } = body;
  const rawSubjects = Array.isArray(body.subjectIds)
    ? body.subjectIds
    : Array.isArray(body.subjects)
      ? body.subjects
      : [];
  const subjectIds = [...new Set(rawSubjects.map(String).filter(Boolean))];
  if (!firstName || !lastName || !email)
    throw bad("firstName, lastName and email are required");
  await validateEnrollment(gradeId, subjectIds);

  const hasProvidedPassword =
    typeof rawPassword === "string" && rawPassword.trim().length > 0;
  if (
    rawPassword !== undefined &&
    rawPassword !== null &&
    !hasProvidedPassword
  ) {
    throw bad("Password cannot be blank");
  }

  const password = hasProvidedPassword
    ? rawPassword
    : crypto.randomBytes(6).toString("base64url");
  const { createWithUsername, normalizeUsername, usernameProblem } = require("../services/username.service");
  if (normalizeUsername(body.username) && usernameProblem(body.username)) throw bad(usernameProblem(body.username));
  const ward = await createWithUsername(body.username, "student", (_id, username) =>
    Student.create({
      _id,
      ...(username && { username }),
      firstName,
      lastName,
      email: String(email).toLowerCase().trim(),
      password,
      parentId: req.user.id,
      gradeId: gradeId || null,
      subjects: subjectIds,
    }),
  );
  await Parent.findByIdAndUpdate(req.user.id, {
    $addToSet: { children: ward._id },
  });
  if (gradeId)
    await Grade.findByIdAndUpdate(gradeId, {
      $addToSet: { studentIds: String(ward._id) },
    });
  await syncSubjectChildren(ward._id, [], subjectIds);

  sendEmail(
    ward.email,
    "Welcome to Yare",
    studentWelcomeEmail({ firstName, email: ward.email, password }),
  ).catch((e) => console.error("ward welcome email failed:", e.message));
  const out = await Student.findById(ward._id)
    .select(SAFE)
    .populate(POPULATE_WARD)
    .lean();
  res.status(201).json({ success: true, data: out });
};

const ownWard = async (req) => {
  const ward = await Student.findOne({
    _id: req.params.id,
    parentId: req.user.id,
  });
  if (!ward) throw bad("Ward not found", 404);
  return ward;
};

/** Parent edits profile, grade and subject enrollment of one of their wards. */
const updateWard = async (req, res) => {
  const body = req.body && typeof req.body === "object" ? req.body : {};
  if (!Object.keys(body).length) {
    throw bad("Request body is required");
  }

  const ward = await ownWard(req);
  const { firstName, lastName, gradeId } = body;
  const hasSubjectUpdate = body.subjectIds !== undefined || body.subjects !== undefined;
  const rawSubjectIds = body.subjectIds !== undefined ? body.subjectIds : body.subjects;
  const normalizedSubjectIds = hasSubjectUpdate
    ? [...new Set((Array.isArray(rawSubjectIds) ? rawSubjectIds : []).map(String).filter(Boolean))]
    : undefined;

  const nextGrade = gradeId !== undefined ? gradeId || null : ward.gradeId;
  const nextSubjects = normalizedSubjectIds !== undefined ? normalizedSubjectIds : ward.subjects;
  await validateEnrollment(nextGrade, nextSubjects);

  if (
    gradeId !== undefined &&
    String(ward.gradeId || "") !== String(nextGrade || "")
  ) {
    if (ward.gradeId)
      await Grade.findByIdAndUpdate(ward.gradeId, {
        $pull: { studentIds: String(ward._id) },
      });
    if (nextGrade)
      await Grade.findByIdAndUpdate(nextGrade, {
        $addToSet: { studentIds: String(ward._id) },
      });
    ward.gradeId = nextGrade;
  }
  if (normalizedSubjectIds !== undefined) {
    await syncSubjectChildren(ward._id, ward.subjects, normalizedSubjectIds);
    ward.subjects = normalizedSubjectIds;
  }
  if (firstName) ward.firstName = firstName;
  if (lastName) ward.lastName = lastName;
  await ward.save();
  res.json({
    success: true,
    data: await Student.findById(ward._id)
      .select(SAFE)
      .populate(POPULATE_WARD)
      .lean(),
  });
};

const removeWard = async (req, res) => {
  const ward = await ownWard(req);
  await Promise.all([
    Parent.findByIdAndUpdate(req.user.id, { $pull: { children: ward._id } }),
    ward.gradeId &&
      Grade.findByIdAndUpdate(ward.gradeId, {
        $pull: { studentIds: String(ward._id) },
      }),
    syncSubjectChildren(ward._id, ward.subjects, []),
  ]);
  await ward.deleteOne();
  await require("../services/username.service").releaseUsernames(ward._id);
  res.json({ success: true, message: "Ward removed" });
};

/** Public catalogue a parent picks from: independent grades and active subjects. */
const catalogue = async (req, res) => {
  const [grades, subjects] = await Promise.all([
    Grade.find().select("title description").lean(),
    Subject.find({ isActive: true }).select("name code description").lean(),
  ]);
  res.json({ success: true, data: { grades, subjects } });
};

module.exports = { listWards, addWard, updateWard, removeWard, catalogue };
