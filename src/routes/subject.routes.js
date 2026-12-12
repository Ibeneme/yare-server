const express = require("express");
const router = express.Router();
const authMiddleware = require("../middlewares/auth.middleware");
const mongoose = require("mongoose");
const Subject = require("../models/Subject");
const Student = require("../models/Student");
const Parent = require("../models/Parent");
const Teacher = require("../models/Teacher");
const Grade = require("../models/Grade");
const Class = require("../models/Class");
const classesRouter = require("../routes/class.routes");
const { verifyToken } = require("../services/token.service");

const StudentGroup = mongoose.models.StudentGroup || null;
const Admin = mongoose.models.Admin || null;

const STUDENT_DETAIL_FIELDS =
  "firstName lastName name email gradeId gradeLevel subjects isSubscribed phone avatarUrl profilePicture createdAt isDeleted deleted deletedAt";

const TEACHER_DETAIL_FIELDS =
  "firstName lastName name email phone isDeleted deleted deletedAt";

// Mongo filter that excludes soft-deleted user documents
const notDeletedFilter = () => ({
  $and: [
    { isDeleted: { $ne: true } },
    { deleted: { $ne: true } },
    {
      $or: [{ deletedAt: { $exists: false } }, { deletedAt: null }],
    },
  ],
});

const isDocDeleted = (doc) => {
  if (!doc) return true;
  return (
    doc.isDeleted === true || doc.deleted === true || Boolean(doc.deletedAt)
  );
};

// Safely extract a string ID from an ObjectId, string, or populated document/object
const extractIdString = (entry) => {
  if (!entry) return "";
  if (typeof entry === "string") {
    const trimmed = entry.trim();
    return trimmed === "[object Object]" ? "" : trimmed;
  }
  if (typeof entry === "object") {
    if (typeof entry.toHexString === "function") {
      return entry.toHexString();
    }
    if (entry._id !== undefined && entry._id !== null) {
      return extractIdString(entry._id);
    }
    if (entry.id !== undefined && entry.id !== null) {
      return extractIdString(entry.id);
    }
    return "";
  }
  const str = String(entry).trim();
  return str === "[object Object]" ? "" : str;
};

const isValidObjectId = (id) =>
  typeof id === "string" && mongoose.Types.ObjectId.isValid(id);

const getModelForRole = (userType) => {
  switch ((userType || "").toLowerCase()) {
    case "student":
      return Student;
    case "parent":
      return Parent;
    case "teacher":
      return Teacher;
    case "admin":
    case "superadmin":
      return Admin;
    default:
      return null;
  }
};

// Checks whether the requesting user (student, parent, teacher, or admin) exists and is not deleted
const checkRequestingUserStatus = async (userId, userType) => {
  const cleanId = extractIdString(userId);
  if (!isValidObjectId(cleanId)) {
    return { ok: false, status: 400, message: "Invalid user ID" };
  }

  const Model = getModelForRole(userType);
  if (!Model) {
    if (["admin", "superadmin"].includes((userType || "").toLowerCase())) {
      return { ok: true, user: null };
    }
    return { ok: false, status: 400, message: "Unknown userType" };
  }

  const userDoc = await Model.findById(cleanId).lean();
  if (!userDoc) {
    return {
      ok: false,
      status: 404,
      message: `${userType || "User"} not found`,
    };
  }

  if (isDocDeleted(userDoc)) {
    return {
      ok: false,
      status: 403,
      message: "This account has been deleted",
    };
  }

  return { ok: true, user: userDoc };
};

// Normalize single ID or array of IDs into unique valid string IDs
const normalizeIds = (input) => {
  const arr = Array.isArray(input) ? input : input ? [input] : [];
  return [
    ...new Set(
      arr.map((id) => extractIdString(id)).filter((id) => isValidObjectId(id)),
    ),
  ];
};

// Extract explicit student IDs from a Class document
const extractExplicitClassStudentIds = (cls = {}) => {
  const rawIds = [
    ...(Array.isArray(cls.studentIds) ? cls.studentIds : []),
    ...(Array.isArray(cls.students) ? cls.students : []),
    ...(cls.student ? [cls.student] : []),
  ];

  return [
    ...new Set(
      rawIds
        .filter((entry) => !isDocDeleted(entry))
        .map((entry) => extractIdString(entry))
        .filter((id) => isValidObjectId(id)),
    ),
  ];
};

// Resolve student IDs belonging to any group in `cls.groupIds`
const resolveGroupStudentIdsForClass = async (cls = {}) => {
  const groupIds = (Array.isArray(cls.groupIds) ? cls.groupIds : [])
    .map((g) => extractIdString(g))
    .filter((id) => isValidObjectId(id));

  if (!StudentGroup || groupIds.length === 0) return [];

  try {
    const groups = await StudentGroup.find({ _id: { $in: groupIds } })
      .select("studentIds students children members")
      .lean();

    const ids = [];
    for (const g of groups) {
      const bucket =
        g.studentIds || g.students || g.children || g.members || [];
      for (const item of bucket) {
        if (isDocDeleted(item)) continue;
        const id = extractIdString(item);
        if (isValidObjectId(id)) ids.push(id);
      }
    }
    return [...new Set(ids)];
  } catch {
    return [];
  }
};

// Returns true only if a class has at least one active, non-deleted student
const hasActiveStudentsInClass = async (cls = {}) => {
  if (!cls) return false;

  const explicitIds = extractExplicitClassStudentIds(cls);
  const audience =
    cls.audience || (explicitIds.length > 0 ? "students" : "grade");

  if (audience === "students") {
    if (explicitIds.length === 0) return false;
    const activeCount = await Student.countDocuments({
      _id: { $in: explicitIds },
      ...notDeletedFilter(),
    });
    return activeCount > 0;
  }

  if (audience === "groups") {
    const groupStudentIds = await resolveGroupStudentIdsForClass(cls);
    const candidateIds = [...new Set([...explicitIds, ...groupStudentIds])];
    if (candidateIds.length === 0) return false;
    const activeCount = await Student.countDocuments({
      _id: { $in: candidateIds },
      ...notDeletedFilter(),
    });
    return activeCount > 0;
  }

  // audience === "general" or legacy "grade": all active students enrolled in this class's subject
  if (explicitIds.length > 0) {
    const activeCount = await Student.countDocuments({
      _id: { $in: explicitIds },
      ...notDeletedFilter(),
    });
    return activeCount > 0;
  }

  const clsSubjectId = extractIdString(cls.subjectId);
  if (isValidObjectId(clsSubjectId)) {
    const subjectDoc = await Subject.findById(clsSubjectId).select("children").lean();
    const subjectChildIds = normalizeIds(subjectDoc?.children || []);
    const subjectStudentCount = await Student.countDocuments({
      $and: [
        {
          $or: [
            { subjects: clsSubjectId },
            ...(subjectChildIds.length > 0 ? [{ _id: { $in: subjectChildIds } }] : []),
          ],
        },
        notDeletedFilter(),
      ],
    });
    return subjectStudentCount > 0;
  }

  return false;
};

// Check whether a specific student is actually in `cls`
const isStudentInClass = async (cls = {}, student = {}) => {
  if (!cls || !student || isDocDeleted(student)) return false;
  const studentId = extractIdString(student._id);
  if (!isValidObjectId(studentId)) return false;

  const explicitIds = extractExplicitClassStudentIds(cls);
  const audience =
    cls.audience || (explicitIds.length > 0 ? "students" : "general");

  if (audience === "students") {
    return explicitIds.includes(studentId);
  }

  if (audience === "groups") {
    if (explicitIds.includes(studentId)) return true;
    const groupStudentIds = await resolveGroupStudentIdsForClass(cls);
    return groupStudentIds.includes(studentId);
  }

  // audience === "general" or legacy "grade": matches explicit studentIds if set,
  // otherwise matches any student enrolled in this class's subject
  if (explicitIds.length > 0) {
    return explicitIds.includes(studentId);
  }

  const clsSubjectId = extractIdString(cls.subjectId);
  if (!isValidObjectId(clsSubjectId)) return false;

  const studentSubjectIds = Array.isArray(student.subjects)
    ? student.subjects.map((s) => extractIdString(s)).filter(Boolean)
    : [];
  if (studentSubjectIds.includes(clsSubjectId)) return true;

  const subjectDoc = await Subject.findById(clsSubjectId).select("children").lean();
  const subjectChildIds = normalizeIds(subjectDoc?.children || []);
  return subjectChildIds.includes(studentId);
};

// Enrich student documents with readable grade info and clean fields
const formatStudentDetails = async (students = []) => {
  if (!Array.isArray(students) || students.length === 0) return [];

  const activeStudents = students.filter((raw) => {
    const obj = typeof raw?.toObject === "function" ? raw.toObject() : raw;
    return !isDocDeleted(obj);
  });
  if (activeStudents.length === 0) return [];

  const gradeIds = [
    ...new Set(
      activeStudents
        .flatMap((s) => {
          const obj = typeof s?.toObject === "function" ? s.toObject() : s;
          return [
            obj?.gradeId,
            ...(Array.isArray(obj?.gradeLevel)
              ? obj.gradeLevel.map((g) => g?._id || g)
              : []),
          ];
        })
        .map((id) => extractIdString(id))
        .filter((id) => isValidObjectId(id)),
    ),
  ];

  let gradeMap = new Map();
  if (gradeIds.length > 0 && Grade) {
    try {
      const grades = await Grade.find({ _id: { $in: gradeIds } })
        .select("title name description")
        .lean();
      gradeMap = new Map(
        grades.map((g) => [String(g._id), g.title || g.name || ""]),
      );
    } catch {
      // Ignore if Grade model query fails
    }
  }

  return activeStudents.map((raw) => {
    const s = typeof raw?.toObject === "function" ? raw.toObject() : { ...raw };
    const resolvedGradeId =
      extractIdString(s.gradeId) ||
      (Array.isArray(s.gradeLevel) && s.gradeLevel.length > 0
        ? extractIdString(s.gradeLevel[0]?._id || s.gradeLevel[0])
        : "");

    const gradeTitle =
      s.gradeTitle ||
      (Array.isArray(s.gradeLevel) && s.gradeLevel[0]?.title) ||
      (resolvedGradeId ? gradeMap.get(resolvedGradeId) || "" : "");

    const fullName =
      `${s.firstName || ""} ${s.lastName || ""}`.trim() ||
      s.name ||
      s.email ||
      "Unnamed Student";

    return {
      ...s,
      fullName,
      gradeId: resolvedGradeId || undefined,
      gradeTitle: gradeTitle || undefined,
      subjectsCount: Array.isArray(s.subjects) ? s.subjects.length : 0,
    };
  });
};

// Exclude deleted teachers; subjects are not linked to grades
const mapGrades = (subjects) => {
  return subjects.map((sub) => {
    const obj =
      typeof sub.toObject === "function" ? sub.toObject() : { ...sub };
    const activeTeachers = Array.isArray(obj.teachers)
      ? obj.teachers.filter((t) => !isDocDeleted(t))
      : obj.teachers;
    return {
      ...obj,
      ...(Array.isArray(activeTeachers) ? { teachers: activeTeachers } : {}),
      gradeLevel: [],
      grades: [],
    };
  });
};

// Admin verification helper using verifyToken + deleted check
const requireAdmin = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return res.status(401).json({
        success: false,
        message: "No token provided",
      });
    }

    const token = authHeader.split(" ")[1];
    const decoded = verifyToken(token);

    if (!["admin", "superadmin"].includes(decoded.userType)) {
      return res.status(403).json({
        success: false,
        message: "Admin access required",
      });
    }

    const statusCheck = await checkRequestingUserStatus(
      decoded.id,
      decoded.userType,
    );
    if (!statusCheck.ok) {
      return res.status(statusCheck.status).json({
        success: false,
        message: statusCheck.message,
      });
    }

    req.user = decoded;
    next();
  } catch (err) {
    return res.status(401).json({
      success: false,
      message: "Invalid or expired token",
      error: err.message,
    });
  }
};

// Resolve full student details for a specific Class document (excluding deleted students)
const getStudentsForClassDoc = async (
  cls,
  fallbackStudents = [],
  { onlySubscribed = false } = {},
) => {
  if (!cls) return [];

  const activeFallbacks = (fallbackStudents || []).filter(
    (st) => !isDocDeleted(st),
  );
  const fallbackMap = new Map(
    activeFallbacks
      .map((st) => [extractIdString(st?._id || st), st])
      .filter(([id]) => Boolean(id)),
  );

  const explicitIds = extractExplicitClassStudentIds(cls);
  const audience =
    cls.audience || (explicitIds.length > 0 ? "students" : "grade");

  if (audience === "students" || audience === "groups") {
    const groupStudentIds =
      audience === "groups" ? await resolveGroupStudentIdsForClass(cls) : [];
    const targetIds = [...new Set([...explicitIds, ...groupStudentIds])];
    if (targetIds.length === 0) return [];

    const missingIds = targetIds.filter((id) => !fallbackMap.has(id));
    let fetchedMissing = [];
    if (missingIds.length > 0) {
      const docs = await Student.find({
        _id: { $in: missingIds },
        ...notDeletedFilter(),
        ...(onlySubscribed ? { isSubscribed: true } : {}),
      })
        .select(STUDENT_DETAIL_FIELDS)
        .lean();
      fetchedMissing = await formatStudentDetails(docs);
    }

    const combined = [
      ...targetIds.map((id) => fallbackMap.get(id)).filter(Boolean),
      ...fetchedMissing,
    ];

    return onlySubscribed
      ? combined.filter((st) => st.isSubscribed !== false && !isDocDeleted(st))
      : combined;
  }

  // audience === "general" or legacy "grade": all active students enrolled in this class's subject
  if (explicitIds.length > 0) {
    const missingIds = explicitIds.filter((id) => !fallbackMap.has(id));
    let fetchedMissing = [];
    if (missingIds.length > 0) {
      const docs = await Student.find({
        _id: { $in: missingIds },
        ...notDeletedFilter(),
        ...(onlySubscribed ? { isSubscribed: true } : {}),
      })
        .select(STUDENT_DETAIL_FIELDS)
        .lean();
      fetchedMissing = await formatStudentDetails(docs);
    }
    const combined = [
      ...explicitIds.map((id) => fallbackMap.get(id)).filter(Boolean),
      ...fetchedMissing,
    ];
    return onlySubscribed
      ? combined.filter((st) => st.isSubscribed !== false && !isDocDeleted(st))
      : combined;
  }

  if (activeFallbacks.length > 0) {
    return onlySubscribed
      ? activeFallbacks.filter((st) => st.isSubscribed !== false && !isDocDeleted(st))
      : activeFallbacks;
  }

  const clsSubjectId = extractIdString(cls.subjectId);
  if (isValidObjectId(clsSubjectId)) {
    const subjectDoc = await Subject.findById(clsSubjectId).select("children").lean();
    const subjectChildIds = normalizeIds(subjectDoc?.children || []);
    const subjectDocs = await Student.find({
      $and: [
        {
          $or: [
            { subjects: clsSubjectId },
            ...(subjectChildIds.length > 0 ? [{ _id: { $in: subjectChildIds } }] : []),
          ],
        },
        notDeletedFilter(),
        ...(onlySubscribed ? [{ isSubscribed: true }] : []),
      ],
    })
      .select(STUDENT_DETAIL_FIELDS)
      .lean();
    return formatStudentDetails(subjectDocs);
  }

  return [];
};

// Helper to fetch full non-deleted student details assigned to a subject (and optionally a specific class)
const getAssignedStudentsForSubject = async (
  subjectId,
  subjectChildrenIds = [],
  options = {},
) => {
  const { onlySubscribed = false, classId = null } = options;
  const cleanSubjectId = extractIdString(subjectId);

  if (classId && Class) {
    const cleanClassId = extractIdString(classId);
    if (!isValidObjectId(cleanClassId)) return [];
    const cls = await Class.findById(cleanClassId)
      .select("subjectId studentIds student students audience gradeId groupIds")
      .lean();
    if (!cls) return [];
    return getStudentsForClassDoc(cls, [], { onlySubscribed });
  }

  let classStudentIds = [];
  if (Class && isValidObjectId(cleanSubjectId)) {
    const subjectClasses = await Class.find({ subjectId: cleanSubjectId })
      .select("studentIds student students")
      .lean();
    classStudentIds = subjectClasses.flatMap((c) =>
      extractExplicitClassStudentIds(c),
    );
  }

  const normalizedChildrenIds = (subjectChildrenIds || [])
    .map((id) => extractIdString(id))
    .filter((id) => isValidObjectId(id));

  const combinedIds = [
    ...new Set([...normalizedChildrenIds, ...classStudentIds]),
  ];

  const orConditions = [];
  if (isValidObjectId(cleanSubjectId)) {
    orConditions.push({ subjects: cleanSubjectId });
  }
  if (combinedIds.length > 0) {
    orConditions.push({ _id: { $in: combinedIds } });
  }

  if (orConditions.length === 0) return [];

  const query = {
    $and: [
      { $or: orConditions },
      notDeletedFilter(),
      ...(onlySubscribed ? [{ isSubscribed: true }] : []),
    ],
  };

  const rawStudents = await Student.find(query)
    .select(STUDENT_DETAIL_FIELDS)
    .lean();

  return formatStudentDetails(rawStudents);
};

// Helper to fetch all classes belonging to a subject (via subject.classes OR Class.subjectId)
const getClassesForSubject = async (subjectId, subjectClassRefs = []) => {
  if (!Class) return [];

  const cleanSubjectId = extractIdString(subjectId);
  const refIds = (subjectClassRefs || [])
    .map((c) => extractIdString(c))
    .filter((id) => isValidObjectId(id));

  const orConditions = [];
  if (isValidObjectId(cleanSubjectId)) {
    orConditions.push({ subjectId: cleanSubjectId });
  }
  if (refIds.length > 0) {
    orConditions.push({ _id: { $in: refIds } });
  }

  if (orConditions.length === 0) return [];

  const classes = await Class.find({ $or: orConditions })
    .populate("teacherId", TEACHER_DETAIL_FIELDS)
    .lean();

  return classes.map((cls) => ({
    ...cls,
    teacherId:
      cls.teacherId && !isDocDeleted(cls.teacherId) ? cls.teacherId : null,
  }));
};

// Attach full student objects to `studentIds`, `assignedStudents`, and `students` on each class
const enrichClassesWithStudentDetails = async (
  rawClasses = [],
  fallbackStudents = [],
) => {
  return Promise.all(
    (rawClasses || []).map(async (cls) => {
      const classStudents = await getStudentsForClassDoc(cls, fallbackStudents);

      return {
        ...cls,
        title: cls.title || cls.name || "Untitled Session",
        studentIds: classStudents,
        assignedStudents: classStudents,
        students: classStudents,
        studentCount: classStudents.length,
      };
    }),
  );
};

// Helper to build deduplicated subjects & classes strictly for classes with active students that a parent's child is in
const buildParentSubjectsResponse = async (parentChildrenDocs = []) => {
  const activeChildrenDocs = (parentChildrenDocs || []).filter(
    (c) => !isDocDeleted(c) && c.isSubscribed === true,
  );
  if (activeChildrenDocs.length === 0) {
    return { subjects: [], students: [] };
  }

  const formattedChildren = await formatStudentDetails(activeChildrenDocs);
  const childById = new Map(
    formattedChildren.map((child) => [extractIdString(child._id), child]),
  );

  // subjectId -> Map(childId -> formattedChild)
  const subjectChildrenMap = new Map();
  // subjectId -> rawSubjectObj
  const uniqueSubjectMap = new Map();

  for (const child of activeChildrenDocs) {
    const childId = extractIdString(child?._id);
    const formattedChild = childById.get(childId);
    if (!childId || !formattedChild) continue;

    for (const subj of child.subjects || []) {
      const subjId = extractIdString(subj);
      if (!subjId) continue;

      const obj =
        typeof subj?.toObject === "function" ? subj.toObject() : { ...subj };

      // Verify child is listed in subject.children when subject.children is populated
      const listedInSubjectChildren =
        Array.isArray(obj.children) && obj.children.length > 0
          ? obj.children.some((ch) => extractIdString(ch) === childId)
          : false;

      if (!listedInSubjectChildren) continue;

      if (!uniqueSubjectMap.has(subjId)) {
        uniqueSubjectMap.set(subjId, obj);
      }

      if (!subjectChildrenMap.has(subjId)) {
        subjectChildrenMap.set(subjId, new Map());
      }
      subjectChildrenMap.get(subjId).set(childId, formattedChild);
    }
  }

  const subjectsWithClasses = await Promise.all(
    Array.from(uniqueSubjectMap.entries()).map(async ([subjId, obj]) => {
      const matchingChildren = Array.from(
        subjectChildrenMap.get(subjId)?.values() || [],
      );
      if (matchingChildren.length === 0) return null;

      const rawClasses = await getClassesForSubject(subjId, obj.classes || []);

      const enrichedClasses = (
        await Promise.all(
          rawClasses.map(async (cls) => {
            if (!cls) return null;

            // Never return a class that has zero active students
            const hasStudents = await hasActiveStudentsInClass(cls);
            if (!hasStudents) return null;

            const childrenInThisClass = [];
            for (const child of matchingChildren) {
              const inClass = await isStudentInClass(cls, child);
              if (inClass) {
                childrenInThisClass.push(child);
              }
            }

            if (childrenInThisClass.length === 0) {
              return null;
            }

            return {
              ...cls,
              title: cls.title || cls.name || "Untitled Session",
              studentIds: childrenInThisClass,
              assignedStudents: childrenInThisClass,
              students: childrenInThisClass,
              studentCount: childrenInThisClass.length,
            };
          }),
        )
      ).filter(Boolean);

      if (enrichedClasses.length === 0) {
        return null;
      }

      const activeClassStudentIds = new Set(
        enrichedClasses.flatMap((c) =>
          (c.students || []).map((s) => extractIdString(s._id)),
        ),
      );
      const activeSubjectChildren = matchingChildren.filter((c) =>
        activeClassStudentIds.has(extractIdString(c._id)),
      );

      return {
        ...obj,
        children: activeSubjectChildren,
        students: activeSubjectChildren,
        classes: enrichedClasses,
      };
    }),
  );

  const filteredSubjects = subjectsWithClasses.filter(Boolean);
  const childrenInAnyClassIds = new Set(
    filteredSubjects.flatMap((s) =>
      (s.students || []).map((st) => extractIdString(st._id)),
    ),
  );
  const activeFormattedChildren = formattedChildren.filter((c) =>
    childrenInAnyClassIds.has(extractIdString(c._id)),
  );

  return {
    subjects: mapGrades(filteredSubjects),
    students: activeFormattedChildren,
  };
};

// Helper to fetch and format a single subject with populated teachers, full student details, and classes
const buildSubjectResponse = async (subjectId) => {
  const cleanSubjectId = extractIdString(subjectId);
  if (!isValidObjectId(cleanSubjectId)) return null;

  const subject = await Subject.findById(cleanSubjectId)
    .populate("teachers", TEACHER_DETAIL_FIELDS)
    .populate("gradeLevel", "title description");

  if (!subject) return null;

  const subjectObj = subject.toObject();
  const detailedStudents = await getAssignedStudentsForSubject(
    cleanSubjectId,
    subjectObj.children || [],
  );

  const rawClasses = await getClassesForSubject(
    cleanSubjectId,
    subjectObj.classes || [],
  );
  const enrichedClasses = await enrichClassesWithStudentDetails(
    rawClasses,
    detailedStudents,
  );

  return mapGrades([
    {
      ...subjectObj,
      children: detailedStudents,
      students: detailedStudents,
      classes: enrichedClasses,
    },
  ])[0];
};

// Core handler for adding or removing teachers and/or students on a subject/class
const handleSubjectMembers = async (req, res, defaultAction = "add") => {
  try {
    const subjectId = extractIdString(req.params.id);
    if (!isValidObjectId(subjectId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid subject ID",
      });
    }

    const classId = req.params.classId || req.body.classId || null;
    const cleanClassId = classId ? extractIdString(classId) : null;
    const action = req.body.action === "remove" ? "remove" : defaultAction;

    const teacherIds = normalizeIds(req.body.teacherIds ?? req.body.teacherId);
    const studentIds = normalizeIds(req.body.studentIds ?? req.body.studentId);

    if (teacherIds.length === 0 && studentIds.length === 0) {
      return res.status(400).json({
        success: false,
        message:
          "Provide at least one teacherId/teacherIds or studentId/studentIds",
      });
    }

    const subject = await Subject.findById(subjectId);
    if (!subject) {
      return res.status(404).json({
        success: false,
        message: "Subject not found",
      });
    }

    let validTeacherIds = [];
    let validTeachersDocs = [];
    if (teacherIds.length > 0) {
      if (action === "add") {
        validTeachersDocs = await Teacher.find({
          $and: [{ _id: { $in: teacherIds } }, notDeletedFilter()],
        }).select(TEACHER_DETAIL_FIELDS);
        if (validTeachersDocs.length !== teacherIds.length) {
          return res.status(404).json({
            success: false,
            message:
              "One or more teacher IDs were not found or belong to deleted accounts",
          });
        }
        validTeacherIds = validTeachersDocs.map((t) => t._id);
      } else {
        validTeacherIds = teacherIds;
      }
    }

    let validStudentIds = [];
    let validStudentsDocs = [];
    if (studentIds.length > 0) {
      if (action === "add") {
        validStudentsDocs = await Student.find({
          $and: [{ _id: { $in: studentIds } }, notDeletedFilter()],
        }).select(STUDENT_DETAIL_FIELDS);
        if (validStudentsDocs.length !== studentIds.length) {
          return res.status(404).json({
            success: false,
            message:
              "One or more student IDs were not found or belong to deleted accounts",
          });
        }
        validStudentIds = validStudentsDocs.map((s) => s._id);
      } else {
        validStudentIds = studentIds;
      }
    }

    if (action === "remove") {
      await Subject.findByIdAndUpdate(subjectId, {
        $pull: {
          ...(validTeacherIds.length > 0
            ? { teachers: { $in: validTeacherIds } }
            : {}),
          ...(validStudentIds.length > 0
            ? { children: { $in: validStudentIds } }
            : {}),
        },
      });

      if (validStudentIds.length > 0) {
        await Student.updateMany(
          { _id: { $in: validStudentIds } },
          { $pull: { subjects: subjectId } },
        );
      }

      if (typeof classesRouter.removeUsersFromSubjectClasses === "function") {
        await classesRouter.removeUsersFromSubjectClasses(subjectId, {
          studentIds: validStudentIds,
          teacherIds: validTeacherIds,
          classId: cleanClassId,
        });
      } else if (Class && validStudentIds.length > 0) {
        await Class.updateMany(
          cleanClassId ? { _id: cleanClassId, subjectId } : { subjectId },
          {
            $pull: {
              studentIds: { $in: validStudentIds },
              students: { $in: validStudentIds },
            },
          },
        );
      }
    } else {
      await Subject.findByIdAndUpdate(subjectId, {
        $addToSet: {
          ...(validTeacherIds.length > 0
            ? { teachers: { $each: validTeacherIds } }
            : {}),
          ...(validStudentIds.length > 0
            ? { children: { $each: validStudentIds } }
            : {}),
        },
      });

      if (validStudentIds.length > 0) {
        await Student.updateMany(
          { _id: { $in: validStudentIds } },
          { $addToSet: { subjects: subjectId } },
        );
      }

      if (typeof classesRouter.addUsersToSubjectClasses === "function") {
        await classesRouter.addUsersToSubjectClasses(subjectId, {
          studentIds: validStudentIds,
          teacherIds: validTeacherIds,
          classId: cleanClassId,
        });
      } else if (Class && validStudentIds.length > 0) {
        await Class.updateMany(
          cleanClassId ? { _id: cleanClassId, subjectId } : { subjectId },
          {
            $addToSet: {
              studentIds: { $each: validStudentIds },
              students: { $each: validStudentIds },
            },
          },
        );
      }
    }

    const updatedSubject = await buildSubjectResponse(subjectId);
    const affectedStudents =
      action === "add"
        ? await formatStudentDetails(validStudentsDocs)
        : await formatStudentDetails(
            await Student.find({
              $and: [{ _id: { $in: validStudentIds } }, notDeletedFilter()],
            })
              .select(STUDENT_DETAIL_FIELDS)
              .lean(),
          );

    return res.status(200).json({
      success: true,
      message:
        action === "remove"
          ? "Removed teachers/students from subject successfully"
          : "Added teachers/students to subject successfully",
      action,
      teachersCount: validTeacherIds.length,
      studentsCount: validStudentIds.length,
      students: affectedStudents,
      teachers: validTeachersDocs,
      data: updatedSubject,
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: "Failed to update subject members",
      error: err.message,
    });
  }
};

// -------------------- GET ASSIGNED STUDENTS FOR SUBJECT / CLASS --------------------
router.get("/:id/students", authMiddleware, async (req, res) => {
  try {
    const subjectId = extractIdString(req.params.id);
    if (!isValidObjectId(subjectId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid subject ID",
      });
    }
    const classId = req.query.classId || null;

    const subject = await Subject.findById(subjectId).select("children").lean();
    if (!subject) {
      return res.status(404).json({
        success: false,
        message: "Subject not found",
      });
    }

    const students = await getAssignedStudentsForSubject(
      subjectId,
      subject.children || [],
      { classId },
    );

    return res.status(200).json({
      success: true,
      count: students.length,
      students,
      data: students,
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: "Failed to fetch assigned students",
      error: err.message,
    });
  }
});

// -------------------- ADMIN: ADD / REMOVE TEACHERS OR STUDENTS --------------------
router.post("/:id/members", requireAdmin, (req, res) =>
  handleSubjectMembers(req, res, "add"),
);

router.patch("/:id/members", requireAdmin, (req, res) =>
  handleSubjectMembers(req, res, req.body?.action || "add"),
);

router.put("/:id/members", requireAdmin, (req, res) =>
  handleSubjectMembers(req, res, req.body?.action || "add"),
);

router.delete("/:id/members", requireAdmin, (req, res) =>
  handleSubjectMembers(req, res, "remove"),
);

// Add / remove teachers
router.post("/:id/teachers", requireAdmin, (req, res) =>
  handleSubjectMembers(
    {
      ...req,
      body: {
        teacherIds: req.body.teacherIds ?? req.body.teacherId,
        classId: req.body.classId,
        action: req.body.action === "remove" ? "remove" : "add",
      },
    },
    res,
    req.body?.action === "remove" ? "remove" : "add",
  ),
);

router.post("/:id/teachers/remove", requireAdmin, (req, res) =>
  handleSubjectMembers(
    {
      ...req,
      body: {
        teacherIds: req.body.teacherIds ?? req.body.teacherId,
        classId: req.body.classId,
        action: "remove",
      },
    },
    res,
    "remove",
  ),
);

router.delete("/:id/teachers/:teacherId", requireAdmin, (req, res) =>
  handleSubjectMembers(
    {
      ...req,
      body: {
        teacherIds: [req.params.teacherId],
        classId: req.query.classId || req.body?.classId,
        action: "remove",
      },
    },
    res,
    "remove",
  ),
);

// Add / remove students (also supports optional :classId)
router.post("/:id/students", requireAdmin, (req, res) =>
  handleSubjectMembers(
    {
      ...req,
      body: {
        studentIds: req.body.studentIds ?? req.body.studentId,
        classId: req.body.classId,
        action: req.body.action === "remove" ? "remove" : "add",
      },
    },
    res,
    req.body?.action === "remove" ? "remove" : "add",
  ),
);

router.post("/:id/classes/:classId/students", requireAdmin, (req, res) =>
  handleSubjectMembers(
    {
      ...req,
      params: { ...req.params, classId: req.params.classId },
      body: {
        studentIds: req.body.studentIds ?? req.body.studentId,
        classId: req.params.classId,
        action: req.body.action === "remove" ? "remove" : "add",
      },
    },
    res,
    req.body?.action === "remove" ? "remove" : "add",
  ),
);

router.post("/:id/students/remove", requireAdmin, (req, res) =>
  handleSubjectMembers(
    {
      ...req,
      body: {
        studentIds: req.body.studentIds ?? req.body.studentId,
        classId: req.body.classId,
        action: req.body.action === "remove" ? "remove" : "add",
      },
    },
    res,
    "remove",
  ),
);

router.delete("/:id/students/:studentId", requireAdmin, (req, res) =>
  handleSubjectMembers(
    {
      ...req,
      body: {
        studentIds: [req.params.studentId],
        classId: req.query.classId || req.body?.classId,
        action: req.body.action === "remove" ? "remove" : "add",
      },
    },
    res,
    "remove",
  ),
);

// -------------------- CREATE SUBJECT --------------------
router.post("/", ...authMiddleware.adminOnly, async (req, res) => {
  try {
    const { name, code, description, isActive, teachers } = req.body;
    const cleanName = typeof name === "string" ? name.trim() : "";
    const cleanCode = typeof code === "string" ? code.trim().toUpperCase() : "";

    if (!cleanName || !cleanCode) {
      return res.status(400).json({
        success: false,
        message: "Subject name and code are required",
      });
    }

    const existing = await Subject.findOne({ code: cleanCode });
    if (existing) {
      return res.status(400).json({
        success: false,
        message: "Subject code already exists",
      });
    }

    const normalizedTeachers = Array.isArray(teachers) ? normalizeIds(teachers) : [];

    const newSubject = await Subject.create({
      name: cleanName,
      code: cleanCode,
      description: typeof description === "string" ? description.trim() : undefined,
      gradeLevel: [],
      isActive: isActive !== undefined ? Boolean(isActive) : true,
      teachers: normalizedTeachers,
    });

    publicCache = { at: 0, data: null };

    return res.status(201).json({
      success: true,
      message: "Subject created",
      data: mapGrades([newSubject])[0],
    });
  } catch (err) {
    if (err?.code === 11000) {
      return res.status(400).json({
        success: false,
        message: "Subject code already exists",
      });
    }
    if (err?.name === "ValidationError") {
      return res.status(400).json({
        success: false,
        message: err.message,
      });
    }
    return res.status(500).json({
      success: false,
      message: "Failed to create subject",
      error: err.message,
    });
  }
});

// -------------------- GET ALL SUBJECTS --------------------
// -------------------- PUBLIC: ACTIVE SUBJECTS FOR THE WEBSITE --------------------
/**
 * GET /api/subject/public — what the public /subjects page shows. No sign-in needed.
 * Only active subjects, and only public facts (name, description, class levels, counts):
 * never students, teachers' details or class membership.
 */
let publicCache = { at: 0, data: null };
router.get("/public", async (req, res) => {
  try {
    if (!publicCache.data || Date.now() - publicCache.at > 60_000) {
      const subjects = await Subject.find({ isActive: { $ne: false } })
        .select("name code description gradeLevel teachers classes updatedAt")
        .populate("gradeLevel", "title")
        .sort({ name: 1 })
        .lean();
      publicCache = {
        at: Date.now(),
        data: subjects.map((sub) => ({
          _id: sub._id,
          name: sub.name,
          code: sub.code || null,
          description: sub.description || "",
          grades: [],
          teacherCount: (sub.teachers || []).length,
          classCount: (sub.classes || []).length,
        })),
      };
    }
    res.setHeader("Cache-Control", "public, max-age=60");
    return res.json({ success: true, data: publicCache.data });
  } catch (err) {
    console.error("public subjects failed:", err.message);
    return res.status(500).json({ success: false, message: "Failed to fetch subjects" });
  }
});

router.get("/", authMiddleware, async (req, res) => {
  try {
    const subjects = await Subject.find()
      .populate("teachers", TEACHER_DETAIL_FIELDS)
      .populate("children", STUDENT_DETAIL_FIELDS)
      .populate("gradeLevel", "title description");

    const formatted = await Promise.all(
      subjects.map(async (sub) => {
        const obj = sub.toObject();
        const detailedStudents = await getAssignedStudentsForSubject(
          sub._id,
          obj.children || [],
        );
        const rawClasses = await getClassesForSubject(
          sub._id,
          obj.classes || [],
        );
        const enrichedClasses = await enrichClassesWithStudentDetails(
          rawClasses,
          detailedStudents,
        );

        return {
          ...obj,
          children: detailedStudents,
          students: detailedStudents,
          classes: enrichedClasses,
        };
      }),
    );

    return res.status(200).json({
      success: true,
      data: mapGrades(formatted),
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: "Failed to fetch subjects",
      error: err.message,
    });
  }
});

// -------------------- GET SUBJECTS BY TOKEN --------------------
router.get("/token", async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return res.status(401).json({
        success: false,
        message: "No token provided",
      });
    }

    const token = authHeader.split(" ")[1];
    const decoded = verifyToken(token);

    const statusCheck = await checkRequestingUserStatus(
      decoded.id,
      decoded.userType,
    );
    if (!statusCheck.ok) {
      return res.status(statusCheck.status).json({
        success: false,
        message: statusCheck.message,
      });
    }

    const fullPopulate = [
      { path: "teachers", select: TEACHER_DETAIL_FIELDS },
      { path: "children", select: STUDENT_DETAIL_FIELDS },
      {
        path: "classes",
        select:
          "title name gradeId gradeLevel audience groupIds studentIds isGeneral type student students status schedules recordings",
      },
      { path: "gradeLevel", select: "title description" },
    ];

    let subjects = [];
    let students = [];

    // 1️⃣ ADMIN / SUPERADMIN
    if (["admin", "superadmin"].includes(decoded.userType)) {
      subjects = await Subject.find().populate(fullPopulate);

      const enriched = await Promise.all(
        subjects.map(async (subj) => {
          const obj = subj.toObject();
          const subjectStudents = await getAssignedStudentsForSubject(
            subj._id,
            obj.children || [],
          );
          const rawClasses = await getClassesForSubject(
            subj._id,
            obj.classes || [],
          );
          const enrichedClasses = await enrichClassesWithStudentDetails(
            rawClasses,
            subjectStudents,
          );
          return {
            ...obj,
            children: subjectStudents,
            students: subjectStudents,
            classes: enrichedClasses,
          };
        }),
      );

      return res.status(200).json({
        success: true,
        data: mapGrades(enriched),
        students: [],
      });
    }

    // 2️⃣ PARENT
    if (decoded.userType === "parent") {
      const parent = await Parent.findById(decoded.id).populate({
        path: "children",
        select: STUDENT_DETAIL_FIELDS,
      });

      if (!parent || isDocDeleted(parent)) {
        return res.status(parent ? 403 : 404).json({
          success: false,
          message: parent ? "Parent account is deleted" : "Parent not found",
        });
      }

      const validChildIds = (parent.children || [])
        .filter((c) => !isDocDeleted(c))
        .map((c) => extractIdString(c))
        .filter((id) => isValidObjectId(id));

      const subscribedChildren = await Student.find({
        $and: [
          { _id: { $in: validChildIds } },
          { isSubscribed: true },
          notDeletedFilter(),
        ],
      })
        .select(STUDENT_DETAIL_FIELDS)
        .populate({
          path: "subjects",
          populate: fullPopulate,
        });

      const parentResult =
        await buildParentSubjectsResponse(subscribedChildren);

      return res.status(200).json({
        success: true,
        data: parentResult.subjects,
        students: parentResult.students,
      });
    }

    // 3️⃣ STUDENT
    if (decoded.userType === "student") {
      const student = await Student.findOne({
        $and: [{ _id: decoded.id }, notDeletedFilter()],
      })
        .select(STUDENT_DETAIL_FIELDS)
        .populate({
          path: "subjects",
          populate: fullPopulate,
        });

      if (!student) {
        return res.status(404).json({
          success: false,
          message: "Student not found or deleted",
        });
      }

      if (!student.isSubscribed) {
        return res.status(404).json({
          success: false,
          message: "Student not found or not subscribed",
        });
      }

      const studentIdStr = extractIdString(student._id);
      const [formattedStudent] = await formatStudentDetails([student]);

      const filteredSubjects = (student.subjects || []).filter((subj) => {
        if (!subj) return false;
        const enrolledInSubject =
          Array.isArray(student.subjects) &&
          student.subjects.some(
            (s) => extractIdString(s) === extractIdString(subj),
          );
        const listedInChildren =
          !Array.isArray(subj.children) ||
          subj.children.length === 0 ||
          subj.children.some((ch) => extractIdString(ch) === studentIdStr);
        return enrolledInSubject && listedInChildren;
      });

      subjects = await Promise.all(
        filteredSubjects.map(async (subj) => {
          const obj =
            typeof subj.toObject === "function" ? subj.toObject() : { ...subj };
          const rawClasses = await getClassesForSubject(
            subj._id,
            obj.classes || [],
          );
          const studentClasses = [];
          for (const cls of rawClasses) {
            if (
              (await hasActiveStudentsInClass(cls)) &&
              (await isStudentInClass(cls, student))
            ) {
              studentClasses.push(cls);
            }
          }

          const enrichedClasses = await enrichClassesWithStudentDetails(
            studentClasses,
            [formattedStudent],
          );

          return {
            ...obj,
            children: [formattedStudent],
            students: [formattedStudent],
            classes: enrichedClasses,
          };
        }),
      );

      return res.status(200).json({
        success: true,
        data: mapGrades(subjects),
        students: [formattedStudent],
      });
    }

    // 4️⃣ TEACHER
    if (decoded.userType === "teacher") {
      const teacherId = decoded.id;

      const teacherDoc = await Teacher.findById(teacherId).lean();
      if (!teacherDoc || isDocDeleted(teacherDoc)) {
        return res.status(teacherDoc ? 403 : 404).json({
          success: false,
          message: teacherDoc
            ? "Teacher account is deleted"
            : "Teacher not found",
        });
      }

      const teacherSubjects = await Subject.find({
        teachers: teacherId,
      }).populate(fullPopulate);

      if (!teacherSubjects.length) {
        return res.status(200).json({
          success: true,
          data: [],
          students: [],
          message: "No subjects assigned to this teacher",
        });
      }

      students = [];
      subjects = await Promise.all(
        teacherSubjects.map(async (subj) => {
          const obj = subj.toObject();
          const subjectStudents = await getAssignedStudentsForSubject(
            subj._id,
            obj.children || [],
            { onlySubscribed: true },
          );
          const rawClasses = await getClassesForSubject(
            subj._id,
            obj.classes || [],
          );
          const enrichedClasses = await enrichClassesWithStudentDetails(
            rawClasses,
            subjectStudents,
          );
          students.push(...subjectStudents);

          return {
            ...obj,
            children: subjectStudents,
            students: subjectStudents,
            classes: enrichedClasses,
          };
        }),
      );

      return res.status(200).json({
        success: true,
        data: mapGrades(subjects),
        students,
      });
    }

    return res.status(400).json({
      success: false,
      message: "Unknown userType",
    });
  } catch (err) {
    console.error("❌ Error:", err);

    if (["JsonWebTokenError", "TokenExpiredError"].includes(err.name)) {
      return res.status(401).json({
        success: false,
        message: "Invalid or expired token",
        error: err.message,
      });
    }

    return res.status(500).json({
      success: false,
      message: "Failed to fetch subjects",
      error: err.message,
    });
  }
});

// -------------------- GET SINGLE SUBJECT --------------------
router.get("/:id", authMiddleware, async (req, res) => {
  try {
    const subjectId = extractIdString(req.params.id);
    if (!isValidObjectId(subjectId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid subject ID",
      });
    }

    const formatted = await buildSubjectResponse(subjectId);

    if (!formatted) {
      return res.status(404).json({
        success: false,
        message: "Subject not found",
      });
    }

    return res.status(200).json({
      success: true,
      data: formatted,
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: "Failed to fetch subject",
      error: err.message,
    });
  }
});

// -------------------- UPDATE SUBJECT --------------------
router.put("/:id", ...authMiddleware.adminOnly, async (req, res) => {
  try {
    const subjectId = extractIdString(req.params.id);
    if (!isValidObjectId(subjectId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid subject ID",
      });
    }

    const { teachers } = req.body;
    const existingSubject = await Subject.findById(subjectId)
      .select("teachers")
      .lean();

    if (!existingSubject) {
      return res.status(404).json({
        success: false,
        message: "Subject not found",
      });
    }

    let updateData = { ...req.body };
    delete updateData.gradeLevel;
    delete updateData.grades;
    if (typeof updateData.name === "string") {
      updateData.name = updateData.name.trim();
    }
    if (typeof updateData.code === "string") {
      updateData.code = updateData.code.trim().toUpperCase();
      const dup = await Subject.findOne({ code: updateData.code, _id: { $ne: subjectId } }).lean();
      if (dup) {
        return res.status(400).json({
          success: false,
          message: "Subject code already exists",
        });
      }
    }
    let removedTeacherIds = [];

    if (Array.isArray(teachers)) {
      const normalizedTeachers = normalizeIds(teachers);
      const nextTeacherSet = new Set(normalizedTeachers);
      removedTeacherIds = (existingSubject.teachers || [])
        .map((id) => extractIdString(id))
        .filter((id) => id && !nextTeacherSet.has(id));
      updateData.teachers = normalizedTeachers;
    }

    await Subject.findByIdAndUpdate(subjectId, updateData, {
      new: true,
      runValidators: true,
    });

    publicCache = { at: 0, data: null };

    if (
      removedTeacherIds.length > 0 &&
      typeof classesRouter.removeUsersFromSubjectClasses === "function"
    ) {
      await classesRouter.removeUsersFromSubjectClasses(subjectId, {
        teacherIds: removedTeacherIds,
      });
    }

    const updatedFormatted = await buildSubjectResponse(subjectId);

    return res.status(200).json({
      success: true,
      message: "Subject updated",
      data: updatedFormatted,
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: "Failed to update subject",
      error: err.message,
    });
  }
});

// -------------------- DELETE SUBJECT --------------------
router.delete("/:id", ...authMiddleware.adminOnly, async (req, res) => {
  try {
    const subjectId = extractIdString(req.params.id);
    if (!isValidObjectId(subjectId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid subject ID",
      });
    }

    const deleted = await Subject.findByIdAndDelete(subjectId);

    if (!deleted) {
      return res.status(404).json({
        success: false,
        message: "Subject not found",
      });
    }

    publicCache = { at: 0, data: null };

    return res.status(200).json({
      success: true,
      message: "Subject deleted",
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: "Failed to delete subject",
      error: err.message,
    });
  }
});

// -------------------- FILTER SUBJECTS BY USER ROLE --------------------
router.post("/filter-by-user", authMiddleware, async (req, res) => {
  try {
    const { userType, id } = req.body;
    const cleanId = extractIdString(id);

    if (!userType || !cleanId) {
      return res.status(400).json({
        success: false,
        message: "userType and id are required",
      });
    }

    const statusCheck = await checkRequestingUserStatus(cleanId, userType);
    if (!statusCheck.ok) {
      return res.status(statusCheck.status).json({
        success: false,
        message: statusCheck.message,
      });
    }

    const fullPopulate = [
      { path: "teachers", select: TEACHER_DETAIL_FIELDS },
      { path: "children", select: STUDENT_DETAIL_FIELDS },
      {
        path: "classes",
        select:
          "title name gradeId gradeLevel audience groupIds studentIds isGeneral type student students status schedules recordings",
      },
      { path: "gradeLevel", select: "title description" },
    ];

    if (userType === "parent") {
      const parent = await Parent.findById(cleanId).populate({
        path: "children",
        select: STUDENT_DETAIL_FIELDS,
      });

      if (!parent || isDocDeleted(parent)) {
        return res.status(parent ? 403 : 404).json({
          success: false,
          message: parent ? "Parent account is deleted" : "Parent not found",
        });
      }

      const validChildIds = (parent.children || [])
        .filter((c) => !isDocDeleted(c))
        .map((c) => extractIdString(c))
        .filter((cId) => isValidObjectId(cId));

      const subscribedChildren = await Student.find({
        $and: [
          { _id: { $in: validChildIds } },
          { isSubscribed: true },
          notDeletedFilter(),
        ],
      })
        .select(STUDENT_DETAIL_FIELDS)
        .populate({
          path: "subjects",
          populate: fullPopulate,
        });

      const parentResult =
        await buildParentSubjectsResponse(subscribedChildren);

      return res.status(200).json({
        success: true,
        data: parentResult.subjects,
        students: parentResult.students,
      });
    }

    let subjects = [];

    if (userType === "admin") {
      subjects = await Subject.find()
        .populate("teachers", TEACHER_DETAIL_FIELDS)
        .populate("children", STUDENT_DETAIL_FIELDS)
        .populate("gradeLevel", "title description");
    } else if (userType === "teacher") {
      subjects = await Subject.find({ teachers: cleanId })
        .populate("teachers", TEACHER_DETAIL_FIELDS)
        .populate("children", STUDENT_DETAIL_FIELDS)
        .populate("gradeLevel", "title description");
    } else if (userType === "student") {
      const student = await Student.findOne({
        $and: [{ _id: cleanId }, notDeletedFilter()],
      });
      if (!student) {
        return res.status(404).json({
          success: false,
          message: "Student not found or deleted",
        });
      }

      const validStudentSubjectIds = (student.subjects || [])
        .map((s) => extractIdString(s))
        .filter((sId) => isValidObjectId(sId));

      subjects = await Subject.find({ _id: { $in: validStudentSubjectIds } })
        .populate("teachers", TEACHER_DETAIL_FIELDS)
        .populate("children", STUDENT_DETAIL_FIELDS)
        .populate("gradeLevel", "title description");
    } else {
      return res.status(400).json({
        success: false,
        message: "Invalid userType",
      });
    }

    const enriched = await Promise.all(
      subjects.map(async (sub) => {
        const obj = sub.toObject();
        const detailedStudents = await getAssignedStudentsForSubject(
          sub._id,
          obj.children || [],
        );
        const rawClasses = await getClassesForSubject(
          sub._id,
          obj.classes || [],
        );
        const enrichedClasses = await enrichClassesWithStudentDetails(
          rawClasses,
          detailedStudents,
        );

        return {
          ...obj,
          children: detailedStudents,
          students: detailedStudents,
          classes: enrichedClasses,
        };
      }),
    );

    return res.status(200).json({
      success: true,
      data: mapGrades(enriched),
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: "Failed to filter subjects",
      error: err.message,
    });
  }
});

module.exports = router;
