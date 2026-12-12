const express = require("express");
const router = express.Router();
const mongoose = require("mongoose");
const Class = require("../models/Class");
const Teacher = require("../models/Teacher");
const Subject = require("../models/Subject");
const Parent = require("../models/Parent");
const Student = require("../models/Student");
const LessonFee = require("../models/LessonFee");
const { verifyToken } = require("../services/token.service");
const authMiddleware = require("../middlewares/auth.middleware");
const adminOnly = [authMiddleware, authMiddleware.requireRoles("admin")];
const staffOnly = authMiddleware.staffOnly;
const Grade = require("../models/Grade");
const createAndSendNotification = require("../services/notification.service");

const StudentGroup = mongoose.models.StudentGroup || null;
const Admin = mongoose.models.Admin || null;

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

const normalizeIds = (input) => {
  const arr = Array.isArray(input) ? input : input ? [input] : [];
  return [
    ...new Set(
      arr.map((id) => extractIdString(id)).filter((id) => isValidObjectId(id)),
    ),
  ];
};

const extractTeacherIds = (body = {}) => {
  const rawList = Array.isArray(body.teacherIds)
    ? body.teacherIds
    : Array.isArray(body.teachers)
      ? body.teachers
      : body.teacherId
        ? [body.teacherId]
        : [];

  return normalizeIds(rawList.filter((item) => !isDocDeleted(item)));
};

const resolveAssignedTeachers = async (
  body = {},
  { activeSubjectTeachers = [], existingClass = null } = {},
) => {
  const hasExplicitTeacherInput =
    body.teacherIds !== undefined ||
    body.teachers !== undefined ||
    body.teacherId !== undefined;

  const requestedIds = extractTeacherIds(body);

  if (requestedIds.length > 0) {
    const validTeachers = await Teacher.find({
      $and: [{ _id: { $in: requestedIds } }, notDeletedFilter()],
    })
      .select("_id firstName lastName email isDeleted deleted deletedAt")
      .lean();

    const validIds = validTeachers.map((t) => extractIdString(t._id));
    return {
      teacherIds: validIds,
      primaryTeacherId: validIds[0] || null,
      teachers: validTeachers,
    };
  }

  // If caller explicitly sent an empty array/null on create or update, clear teachers
  if (hasExplicitTeacherInput) {
    return {
      teacherIds: [],
      primaryTeacherId: null,
      teachers: [],
    };
  }

  // On update, preserve existing assigned teachers unless explicitly changed
  if (existingClass) {
    const existingIds = extractTeacherIds(existingClass);
    if (existingIds.length > 0) {
      const existingTeachers = await Teacher.find({
        $and: [{ _id: { $in: existingIds } }, notDeletedFilter()],
      })
        .select("_id firstName lastName email isDeleted deleted deletedAt")
        .lean();

      const validIds = existingTeachers.map((t) => extractIdString(t._id));
      return {
        teacherIds: validIds,
        primaryTeacherId: validIds[0] || null,
        teachers: existingTeachers,
      };
    }

    const fallbackExistingTeacherId = extractIdString(existingClass.teacherId);
    if (isValidObjectId(fallbackExistingTeacherId)) {
      const singleTeacher = await Teacher.findOne({
        $and: [{ _id: fallbackExistingTeacherId }, notDeletedFilter()],
      })
        .select("_id firstName lastName email isDeleted deleted deletedAt")
        .lean();

      if (singleTeacher) {
        const idStr = extractIdString(singleTeacher._id);
        return {
          teacherIds: [idStr],
          primaryTeacherId: idStr,
          teachers: [singleTeacher],
        };
      }
    }

    return {
      teacherIds: [],
      primaryTeacherId: null,
      teachers: [],
    };
  }

  // Default fallback on create: active teachers on the subject
  const fallbackTeachers = (activeSubjectTeachers || []).filter(
    (t) => !isDocDeleted(t),
  );
  const fallbackIds = fallbackTeachers.map((t) => extractIdString(t._id));

  return {
    teacherIds: fallbackIds,
    primaryTeacherId: fallbackIds[0] || null,
    teachers: fallbackTeachers,
  };
};

const getUniqueActiveTeachers = (classData = {}) => {
  const candidates = [
    ...(Array.isArray(classData.teacherIds) ? classData.teacherIds : []),
    ...(classData.teacherId ? [classData.teacherId] : []),
  ];

  const seen = new Set();
  const result = [];

  for (const teacher of candidates) {
    if (!teacher || isDocDeleted(teacher)) continue;
    const id = extractIdString(teacher._id || teacher);
    if (!isValidObjectId(id) || seen.has(id)) continue;
    seen.add(id);
    result.push(teacher);
  }

  return result;
};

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

// Ensures the requesting user (student, parent, teacher, or admin) exists and is not deleted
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
    return { ok: false, status: 400, message: "Invalid userType" };
  }

  const doc = await Model.findById(cleanId).lean();
  if (!doc) {
    return {
      ok: false,
      status: 404,
      message: `${userType || "User"} not found`,
    };
  }

  if (isDocDeleted(doc)) {
    return {
      ok: false,
      status: 403,
      message: "This account has been deleted",
    };
  }

  return { ok: true, user: doc };
};

// Checks a list of {startTime, endTime} slots against the current clock time.
const checkTimeSlots = (timeSlots, currentTimeString) => {
  if (!timeSlots || timeSlots.length === 0) {
    return { ongoing: false, upcoming: true };
  }
  let ongoing = false;
  let upcoming = false;
  for (const slot of timeSlots) {
    if (
      currentTimeString >= slot.startTime &&
      currentTimeString <= slot.endTime
    ) {
      ongoing = true;
      break;
    } else if (currentTimeString < slot.startTime) {
      upcoming = true;
    }
  }
  return { ongoing, upcoming };
};

// Helper function to evaluate class status across all schedules.
const evaluateClassStatus = (schedules) => {
  if (!schedules || schedules.length === 0) {
    return "upcoming";
  }
  const now = new Date();
  const currentDayOfWeek = now.getDay();
  const currentDayOfMonth = now.getDate();
  const currentTimeString = now.toTimeString().slice(0, 5);

  let isAnySlotOngoing = false;
  let hasUpcoming = false;

  for (const schedule of schedules) {
    const {
      frequency,
      timeSlots,
      daysOfWeek,
      daysOfMonth,
      specificDates,
      startDate,
      endDate,
    } = schedule;

    if (startDate && new Date(startDate) > now) {
      hasUpcoming = true;
      continue;
    }
    if (endDate && new Date(endDate) < now) {
      continue;
    }

    if (frequency === "daily") {
      const { ongoing, upcoming } = checkTimeSlots(
        timeSlots,
        currentTimeString,
      );
      if (ongoing) isAnySlotOngoing = true;
      if (upcoming) hasUpcoming = true;
    } else if (frequency === "weekly") {
      const todayEntry = (daysOfWeek || []).find(
        (d) => d.day === currentDayOfWeek,
      );
      if (todayEntry) {
        const { ongoing, upcoming } = checkTimeSlots(
          todayEntry.timeSlots,
          currentTimeString,
        );
        if (ongoing) isAnySlotOngoing = true;
        if (upcoming) hasUpcoming = true;
      } else {
        hasUpcoming = true;
      }
    } else if (frequency === "monthly") {
      const todayEntry = (daysOfMonth || []).find(
        (d) => d.day === currentDayOfMonth,
      );
      if (todayEntry) {
        const { ongoing, upcoming } = checkTimeSlots(
          todayEntry.timeSlots,
          currentTimeString,
        );
        if (ongoing) isAnySlotOngoing = true;
        if (upcoming) hasUpcoming = true;
      } else {
        hasUpcoming = true;
      }
    } else if (frequency === "none") {
      const todayEntry = (specificDates || []).find((d) => {
        const specDate = new Date(d.date);
        return (
          specDate.getFullYear() === now.getFullYear() &&
          specDate.getMonth() === now.getMonth() &&
          specDate.getDate() === now.getDate()
        );
      });
      if (todayEntry) {
        const { ongoing, upcoming } = checkTimeSlots(
          todayEntry.timeSlots,
          currentTimeString,
        );
        if (ongoing) isAnySlotOngoing = true;
        if (upcoming) hasUpcoming = true;
      } else {
        hasUpcoming = true;
      }
    }

    if (isAnySlotOngoing) break;
  }

  if (isAnySlotOngoing) return "ongoing";
  if (hasUpcoming) return "upcoming";
  return "finished";
};

const DAY_NAMES = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];

const formatTimeSlots = (slots) => {
  if (!slots || slots.length === 0) return "";
  return slots.map((s) => `${s.startTime} - ${s.endTime}`).join(", ");
};

const formatSchedules = (schedules) => {
  if (!schedules || schedules.length === 0) {
    return "No specific schedule provided.";
  }

  return schedules
    .map((sch) => {
      const {
        frequency,
        timeSlots,
        daysOfWeek,
        daysOfMonth,
        specificDates,
        startDate,
        endDate,
      } = sch;

      let dateRange = "";
      if (startDate || endDate) {
        const start = startDate
          ? new Date(startDate).toLocaleDateString()
          : "…";
        const end = endDate ? new Date(endDate).toLocaleDateString() : "…";
        dateRange = ` (${start} → ${end})`;
      }

      if (frequency === "daily") {
        const times = formatTimeSlots(timeSlots);
        return `Daily${times ? `: ${times}` : ""}${dateRange}`;
      }

      if (frequency === "weekly") {
        if (!daysOfWeek || daysOfWeek.length === 0) {
          return `Weekly (no days set)${dateRange}`;
        }
        const parts = daysOfWeek.map((entry) => {
          const dayName = DAY_NAMES[entry.day] ?? `Day ${entry.day}`;
          const times = formatTimeSlots(entry.timeSlots);
          return `${dayName}${times ? ` (${times})` : ""}`;
        });
        return `Weekly: ${parts.join(", ")}${dateRange}`;
      }

      if (frequency === "monthly") {
        if (!daysOfMonth || daysOfMonth.length === 0) {
          return `Monthly (no days set)${dateRange}`;
        }
        const parts = daysOfMonth.map((entry) => {
          const times = formatTimeSlots(entry.timeSlots);
          return `Day ${entry.day}${times ? ` (${times})` : ""}`;
        });
        return `Monthly: ${parts.join(", ")}${dateRange}`;
      }

      if (frequency === "none") {
        if (!specificDates || specificDates.length === 0) {
          return `One-time (no dates set)${dateRange}`;
        }
        const parts = specificDates.map((entry) => {
          const d = new Date(entry.date);
          const dateStr = d.toLocaleDateString(undefined, {
            weekday: "short",
            year: "numeric",
            month: "short",
            day: "numeric",
          });
          const times = formatTimeSlots(entry.timeSlots);
          return `${dateStr}${times ? ` (${times})` : ""}`;
        });
        return `One-time: ${parts.join(", ")}${dateRange}`;
      }

      return `Unknown frequency${dateRange}`;
    })
    .join(" | ");
};

const extractStudentIds = (body = {}) => {
  const rawList = Array.isArray(body.studentIds)
    ? body.studentIds
    : Array.isArray(body.students)
      ? body.students
      : body.studentId
        ? [body.studentId]
        : [];

  return normalizeIds(rawList.filter((item) => !isDocDeleted(item)));
};

const extractGroupIds = (body = {}) => {
  const rawList = Array.isArray(body.groupIds) ? body.groupIds : [];
  return normalizeIds(rawList);
};

const resolveStudentIdsFromGroups = async (groupIds = []) => {
  const validGroupIds = normalizeIds(groupIds);
  if (!StudentGroup || validGroupIds.length === 0) {
    return [];
  }
  const groups = await StudentGroup.find({ _id: { $in: validGroupIds } })
    .select("studentIds students children members")
    .lean();

  const ids = [];
  for (const g of groups) {
    const bucket = g.studentIds || g.students || g.children || g.members || [];
    for (const item of bucket) {
      if (isDocDeleted(item)) continue;
      const id = extractIdString(item);
      if (isValidObjectId(id)) ids.push(id);
    }
  }
  return [...new Set(ids)];
};

// Derived strictly from fields that exist in ClassSchema:
// audience === "general" or legacy "grade" => "general"
// audience === "students" or "groups" (or non-empty studentIds/groupIds) => "specific"
const getEffectiveScope = (cls) => {
  if (cls?.audience === "general" || cls?.audience === "grade") {
    return "general";
  }
  const hasStudents =
    Array.isArray(cls?.studentIds) && cls.studentIds.length > 0;
  const hasGroups = Array.isArray(cls?.groupIds) && cls.groupIds.length > 0;
  if (
    cls?.audience === "students" ||
    cls?.audience === "groups" ||
    hasStudents ||
    hasGroups
  ) {
    return "specific";
  }
  return "general";
};

const resolveAudience = (
  body = {},
  targetStudentIds = [],
  groupIds = [],
  existing = null,
) => {
  if (
    body.scope === "general" ||
    body.isGeneral === true ||
    body.audience === "general" ||
    body.audience === "grade"
  ) {
    return "general";
  }
  if (body.scope === "specific" || body.isGeneral === false) {
    return groupIds.length > 0 && targetStudentIds.length === 0
      ? "groups"
      : "students";
  }
  if (body.audience === "groups" || body.audience === "students") {
    return body.audience;
  }
  if (groupIds.length > 0) {
    return "groups";
  }
  if (targetStudentIds.length > 0) {
    return "students";
  }
  if (existing?.audience) {
    return existing.audience === "grade" ? "general" : existing.audience;
  }
  return "general";
};

// Returns true only if a class has at least one active, non-deleted student
const hasActiveStudentsInClass = async (cls = {}) => {
  if (!cls) return false;

  const explicitIds = extractStudentIds(cls);
  const groupIds = extractGroupIds(cls);
  const audience = resolveAudience(cls, explicitIds, groupIds, cls);

  if (audience === "students") {
    if (explicitIds.length === 0) return false;
    const activeCount = await Student.countDocuments({
      _id: { $in: explicitIds },
      ...notDeletedFilter(),
    });
    return activeCount > 0;
  }

  if (audience === "groups") {
    const groupStudentIds = await resolveStudentIdsFromGroups(groupIds);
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
  if (!isValidObjectId(clsSubjectId)) return false;

  const subjectDoc = await Subject.findById(clsSubjectId)
    .select("children")
    .lean();
  const subjectChildIds = normalizeIds(subjectDoc?.children || []);
  const subjectStudentCount = await Student.countDocuments({
    $and: [
      {
        $or: [
          { subjects: clsSubjectId },
          ...(subjectChildIds.length > 0
            ? [{ _id: { $in: subjectChildIds } }]
            : []),
        ],
      },
      notDeletedFilter(),
    ],
  });
  return subjectStudentCount > 0;
};

// Check whether a specific student is actually in `cls`
const isStudentInClass = async (cls = {}, student = {}) => {
  if (!cls || !student || isDocDeleted(student)) return false;
  const studentId = extractIdString(student._id || student);
  if (!isValidObjectId(studentId)) return false;

  const explicitIds = extractStudentIds(cls);
  const groupIds = extractGroupIds(cls);
  const audience = resolveAudience(cls, explicitIds, groupIds, cls);

  if (audience === "students") {
    return explicitIds.includes(studentId);
  }

  if (audience === "groups") {
    if (explicitIds.includes(studentId)) return true;
    const groupStudentIds = await resolveStudentIdsFromGroups(groupIds);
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

  const subjectDoc = await Subject.findById(clsSubjectId)
    .select("children")
    .lean();
  const subjectChildIds = normalizeIds(subjectDoc?.children || []);
  return subjectChildIds.includes(studentId);
};

const decodeOptionalAuthUser = (req) => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return null;
  }
  try {
    return verifyToken(authHeader.split(" ")[1]);
  } catch (_) {
    return null;
  }
};

// Adds students and/or teachers to classes linked to a given subjectId (optionally scoped by classId).
const addUsersToSubjectClasses = async (
  subjectId,
  { studentIds = [], teacherIds = [], classId = null } = {},
) => {
  const cleanSubjectId = extractIdString(subjectId);
  if (!isValidObjectId(cleanSubjectId)) {
    return { matchedCount: 0, modifiedCount: 0 };
  }

  const normalizedStudents = normalizeIds(studentIds);
  const normalizedTeachers = normalizeIds(teacherIds);
  const cleanClassId = classId ? extractIdString(classId) : null;

  if (normalizedStudents.length === 0 && normalizedTeachers.length === 0) {
    return { matchedCount: 0, modifiedCount: 0 };
  }

  const query =
    cleanClassId && isValidObjectId(cleanClassId)
      ? { _id: cleanClassId, subjectId: cleanSubjectId }
      : { subjectId: cleanSubjectId };

  const classesToUpdate = await Class.find(query)
    .select("_id teacherId teacherIds")
    .lean();
  let modifiedCount = 0;

  for (const cls of classesToUpdate) {
    const updateDoc = {};
    const addToSetOps = {};

    if (normalizedStudents.length > 0) {
      addToSetOps.studentIds = { $each: normalizedStudents };
    }

    if (normalizedTeachers.length > 0) {
      addToSetOps.teacherIds = { $each: normalizedTeachers };
      if (!cls.teacherId) {
        updateDoc.$set = {
          ...(updateDoc.$set || {}),
          teacherId: normalizedTeachers[0],
        };
      }
    }

    if (Object.keys(addToSetOps).length > 0) {
      updateDoc.$addToSet = addToSetOps;
    }

    if (Object.keys(updateDoc).length > 0) {
      const result = await Class.updateOne({ _id: cls._id }, updateDoc);
      if (result.modifiedCount > 0) {
        modifiedCount += 1;
      }
    }
  }

  return {
    matchedCount: classesToUpdate.length,
    modifiedCount,
  };
};

// Removes students and/or teachers from classes linked to a given subjectId (optionally scoped by classId).
const removeUsersFromSubjectClasses = async (
  subjectId,
  { studentIds = [], teacherIds = [], classId = null } = {},
) => {
  const cleanSubjectId = extractIdString(subjectId);
  if (!isValidObjectId(cleanSubjectId)) {
    return { matchedCount: 0, modifiedCount: 0 };
  }

  const normalizedStudents = normalizeIds(studentIds);
  const normalizedTeachers = normalizeIds(teacherIds);
  const cleanClassId = classId ? extractIdString(classId) : null;

  if (normalizedStudents.length === 0 && normalizedTeachers.length === 0) {
    return { matchedCount: 0, modifiedCount: 0 };
  }

  const pullOperations = {};
  const orConditions = [];

  if (normalizedStudents.length > 0) {
    pullOperations.studentIds = { $in: normalizedStudents };
    orConditions.push({ studentIds: { $in: normalizedStudents } });
    orConditions.push({ studentId: { $in: normalizedStudents } });
  }

  if (normalizedTeachers.length > 0) {
    pullOperations.teacherIds = { $in: normalizedTeachers };
    orConditions.push({ teacherIds: { $in: normalizedTeachers } });
    orConditions.push({ teacherId: { $in: normalizedTeachers } });
  }

  const baseFilter =
    cleanClassId && isValidObjectId(cleanClassId)
      ? { _id: cleanClassId, subjectId: cleanSubjectId }
      : { subjectId: cleanSubjectId };

  const classesToUpdate = await Class.find({
    ...baseFilter,
    $or: orConditions,
  })
    .select("_id studentId teacherId teacherIds")
    .lean();

  let modifiedCount = 0;

  for (const cls of classesToUpdate) {
    const updateDoc = {};

    if (Object.keys(pullOperations).length > 0) {
      updateDoc.$pull = pullOperations;
    }

    const unsetFields = {};
    if (
      normalizedStudents.length > 0 &&
      cls.studentId &&
      normalizedStudents.includes(extractIdString(cls.studentId))
    ) {
      unsetFields.studentId = "";
    }

    if (
      normalizedTeachers.length > 0 &&
      cls.teacherId &&
      normalizedTeachers.includes(extractIdString(cls.teacherId))
    ) {
      const remainingTeacherIds = (cls.teacherIds || [])
        .map((id) => extractIdString(id))
        .filter((id) => !normalizedTeachers.includes(id));

      if (remainingTeacherIds.length > 0) {
        updateDoc.$set = {
          ...(updateDoc.$set || {}),
          teacherId: remainingTeacherIds[0],
        };
      } else {
        unsetFields.teacherId = "";
      }
    }

    if (Object.keys(unsetFields).length > 0) {
      updateDoc.$unset = unsetFields;
    }

    if (Object.keys(updateDoc).length > 0) {
      const result = await Class.updateOne({ _id: cls._id }, updateDoc);
      if (result.modifiedCount > 0) {
        modifiedCount += 1;
      }
    }
  }

  return {
    matchedCount: classesToUpdate.length,
    modifiedCount,
  };
};

// Fetch all non-deleted students enrolled in a subject (via Student.subjects or Subject.children)
const getStudentsForSubject = async (subjectId) => {
  const cleanSubjectId = extractIdString(subjectId);
  if (!isValidObjectId(cleanSubjectId)) return [];

  const subject = await Subject.findById(cleanSubjectId)
    .select("children name code")
    .lean();

  const subjectChildIds = normalizeIds(subject?.children || []);

  const students = await Student.find({
    $and: [
      {
        $or: [
          { subjects: cleanSubjectId },
          ...(subjectChildIds.length > 0
            ? [{ _id: { $in: subjectChildIds } }]
            : []),
        ],
      },
      notDeletedFilter(),
    ],
  })
    .select(
      "_id firstName lastName email parentId gradeId gradeLevel isSubscribed subjects isDeleted deleted deletedAt",
    )
    .lean();

  const studentIds = students.map((s) => s._id);
  const parents = await Parent.find({
    $and: [
      {
        $or: [
          { children: { $in: studentIds } },
          { _id: { $in: students.map((s) => s.parentId).filter(Boolean) } },
        ],
      },
      notDeletedFilter(),
    ],
  })
    .select("_id firstName lastName email children isDeleted deleted deletedAt")
    .lean();

  return students.map((st) => {
    const stIdStr = extractIdString(st._id);
    const linkedParents = parents.filter(
      (p) =>
        (Array.isArray(p.children) &&
          p.children.some((c) => extractIdString(c) === stIdStr)) ||
        (st.parentId &&
          extractIdString(p._id) === extractIdString(st.parentId)),
    );
    return {
      ...st,
      parents: linkedParents,
    };
  });
};

// Resolve the exact list of non-deleted students for a class:
// - If scope === "specific", ONLY the selected studentIds (and group studentIds if any)
// - If scope === "general", all non-deleted students in the subject
const resolveStudentsForClass = async (classData) => {
  const scope = getEffectiveScope(classData);
  const explicitIds = extractStudentIds(classData);
  const groupIds = extractGroupIds(classData);
  const groupStudentIds =
    groupIds.length > 0 ? await resolveStudentIdsFromGroups(groupIds) : [];
  const combinedSpecificIds = [
    ...new Set([...explicitIds, ...groupStudentIds]),
  ];

  if (scope === "specific") {
    if (combinedSpecificIds.length === 0) return [];
    return Student.find({
      $and: [{ _id: { $in: combinedSpecificIds } }, notDeletedFilter()],
    })
      .select(
        "_id firstName lastName email parentId gradeId gradeLevel isDeleted deleted deletedAt",
      )
      .lean();
  }

  const subjectId = extractIdString(classData.subjectId);
  if (!isValidObjectId(subjectId)) return [];
  return getStudentsForSubject(subjectId);
};

// Notify ONLY the resolved non-deleted students and their linked non-deleted parents
const notifyStudentsAndParents = async ({
  students,
  classData,
  mode = "create",
}) => {
  if (!students || students.length === 0) return;

  const subjectName = classData.subjectId?.name || "Subject";
  const scheduleDetails = formatSchedules(classData.schedules);
  const isSpecific = getEffectiveScope(classData) === "specific";
  const sentEmails = new Set();

  const sendUniqueNotification = async (payload) => {
    const emailKey = (payload.email || "").trim().toLowerCase();
    if (emailKey) {
      if (sentEmails.has(emailKey)) return;
      sentEmails.add(emailKey);
    }
    await createAndSendNotification(payload);
  };

  const studentTitle =
    mode === "update"
      ? `Class Updated: ${classData.title}`
      : isSpecific
        ? `Specific Class Booked: ${classData.title}`
        : `New Class Scheduled: ${classData.title}`;

  const studentDescription =
    mode === "update"
      ? `The schedule or details for your ${
          isSpecific ? "specific " : ""
        }class "${classData.title}" (${subjectName}) have been updated.\nNew Schedule: ${scheduleDetails}`
      : isSpecific
        ? `A specific class has been booked for you in ${subjectName}: "${classData.title}".\nSchedule: ${scheduleDetails}`
        : `A new class for ${subjectName} ("${classData.title}") has been scheduled.\nSchedule: ${scheduleDetails}`;

  for (const student of students) {
    if (isDocDeleted(student)) continue;

    await sendUniqueNotification({
      title: studentTitle,
      description: studentDescription,
      recipientId: student._id,
      recipientModel: "Student",
      email: student.email,
      type: "class_schedule",
      relatedId: classData._id,
    });

    const parents = await Parent.find({
      $and: [
        { $or: [{ children: student._id }, { _id: student.parentId }] },
        notDeletedFilter(),
      ],
    }).select("_id email firstName lastName");

    for (const parent of parents) {
      const childLabel = student.firstName || "your child";
      const parentTitle =
        mode === "update"
          ? `Class Updated for ${childLabel}`
          : isSpecific
            ? `Specific Class Booked for ${childLabel}`
            : `Class Scheduled for ${childLabel}`;

      const parentDescription =
        mode === "update"
          ? `The ${
              isSpecific ? "specific " : ""
            }class schedule for ${childLabel} ("${
              classData.title
            }") has been updated.\nNew Schedule: ${scheduleDetails}`
          : `${childLabel} has been booked for ${
              isSpecific ? "a specific class" : "a class"
            }: ${classData.title} (${subjectName}).\nSchedule: ${scheduleDetails}`;

      await sendUniqueNotification({
        title: parentTitle,
        description: parentDescription,
        recipientId: parent._id,
        recipientModel: "Parent",
        email: parent.email,
        type: "class_schedule",
        relatedId: classData._id,
      });
    }
  }
};

// Dispatch notifications on create
const notifyClassParticipantsOnCreate = async (classData) => {
  try {
    const subjectName = classData.subjectId?.name || "Subject";
    const scheduleDetails = formatSchedules(classData.schedules);
    const isSpecific = getEffectiveScope(classData) === "specific";

    const assignedTeachers = getUniqueActiveTeachers(classData);
    for (const teacher of assignedTeachers) {
      await createAndSendNotification({
        title: `New Class Scheduled: ${classData.title}`,
        description: `A new ${
          isSpecific ? "specific " : ""
        }class for ${subjectName} ("${
          classData.title
        }") has been added.\nSchedule: ${scheduleDetails}`,
        recipientId: teacher._id,
        recipientModel: "Teacher",
        email: teacher.email,
        type: "class_schedule",
        relatedId: classData._id,
      });
    }

    const studentsToNotify = await resolveStudentsForClass(classData);

    await notifyStudentsAndParents({
      students: studentsToNotify,
      classData,
      mode: "create",
    });
  } catch (error) {
    console.error("⚠️ Failed to dispatch creation notifications:", error);
  }
};

// Dispatch notifications on update
const notifyClassParticipantsOnUpdate = async (classData) => {
  try {
    const subjectName = classData.subjectId?.name || "Subject";
    const scheduleDetails = formatSchedules(classData.schedules);

    const assignedTeachers = getUniqueActiveTeachers(classData);
    for (const teacher of assignedTeachers) {
      await createAndSendNotification({
        title: `Class Updated: ${classData.title}`,
        description: `The schedule or details for your class "${classData.title}" (${subjectName}) have been updated.\nNew Schedule: ${scheduleDetails}`,
        recipientId: teacher._id,
        recipientModel: "Teacher",
        email: teacher.email,
        type: "class_schedule",
        relatedId: classData._id,
      });
    }

    const studentsToNotify = await resolveStudentsForClass(classData);

    await notifyStudentsAndParents({
      students: studentsToNotify,
      classData,
      mode: "update",
    });
  } catch (error) {
    console.error("⚠️ Failed to dispatch update notifications:", error);
  }
};

// Filter classes so only classes with active students that match the student docs appear
const filterClassesForStudents = async (classes, studentDocs = []) => {
  if (
    !Array.isArray(classes) ||
    !Array.isArray(studentDocs) ||
    studentDocs.length === 0
  ) {
    return [];
  }

  const activeStudents = studentDocs.filter(
    (st) =>
      st && !isDocDeleted(st) && isValidObjectId(extractIdString(st._id || st)),
  );
  if (activeStudents.length === 0) return [];

  const results = await Promise.all(
    classes.map(async (cls) => {
      if (!cls) return null;
      const hasStudents = await hasActiveStudentsInClass(cls);
      if (!hasStudents) return null;

      for (const student of activeStudents) {
        if (await isStudentInClass(cls, student)) {
          return cls;
        }
      }
      return null;
    }),
  );

  return results.filter(Boolean);
};

const formatClassResponse = (cls) => {
  const classObj = cls.toObject ? cls.toObject() : cls;
  const scope = getEffectiveScope(classObj);
  const activeStudents = Array.isArray(classObj.studentIds)
    ? classObj.studentIds.filter((s) => !isDocDeleted(s))
    : [];
  const activeTeachers = getUniqueActiveTeachers(classObj);
  const activeTeacher =
    classObj.teacherId && !isDocDeleted(classObj.teacherId)
      ? classObj.teacherId
      : activeTeachers[0] || null;

  return {
    ...classObj,
    title: classObj.title || classObj.name || "Untitled Session",
    teacherId: activeTeacher,
    teacherIds: activeTeachers,
    studentIds: activeStudents,
    scope,
    isGeneral: scope === "general",
    studentCount: activeStudents.length,
    status: evaluateClassStatus(classObj.schedules),
    scheduleDisplay: formatSchedules(classObj.schedules),
  };
};

// -------------------- REMOVE SUBJECT MEMBERS FROM SUBJECT CLASSES --------------------
router.post("/remove-subject-members", ...adminOnly, async (req, res) => {
  try {
    const statusCheck = await checkRequestingUserStatus(
      req.user?.id,
      req.user?.userType,
    );
    if (!statusCheck.ok) {
      return res.status(statusCheck.status).json({
        success: false,
        message: statusCheck.message,
      });
    }

    const { subjectId, studentIds, teacherIds, classId } = req.body;
    if (!subjectId) {
      return res.status(400).json({
        success: false,
        message: "subjectId is required",
      });
    }

    const result = await removeUsersFromSubjectClasses(subjectId, {
      studentIds: extractStudentIds({ studentIds }),
      teacherIds: normalizeIds(teacherIds),
      classId,
    });

    return res.status(200).json({
      success: true,
      message: "Removed users from subject classes",
      ...result,
    });
  } catch (err) {
    console.error("❌ Failed to remove users from subject classes:", err);
    return res.status(500).json({
      success: false,
      message: "Failed to remove users from subject classes",
      error: err.message,
    });
  }
});

// -------------------- GET ALL STUDENTS FOR A SUBJECT --------------------
router.get("/students/:subjectId", authMiddleware, async (req, res) => {
  try {
    const cleanSubjectId = extractIdString(req.params.subjectId);
    if (!isValidObjectId(cleanSubjectId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid subject ID",
      });
    }

    const subject = await Subject.findById(cleanSubjectId)
      .select("name code")
      .lean();

    if (!subject) {
      return res.status(404).json({
        success: false,
        message: "Subject not found",
      });
    }

    const students = await getStudentsForSubject(cleanSubjectId);

    return res.status(200).json({
      success: true,
      subjectId: cleanSubjectId,
      subjectName: subject.name,
      count: students.length,
      data: students,
    });
  } catch (err) {
    console.error("❌ Failed to fetch students for subject:", err);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch students for subject",
      error: err.message,
    });
  }
});

// -------------------- SEND NOTIFICATION BY SUBJECT ID --------------------
router.post("/send-subject-notification/:subjectId", ...authMiddleware.staffOnly, async (req, res) => {
  try {
    const cleanSubjectId = extractIdString(req.params.subjectId);
    if (!isValidObjectId(cleanSubjectId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid subject ID",
      });
    }

    const { title, description, type } = req.body;

    const subject = await Subject.findById(cleanSubjectId)
      .populate(
        "teachers",
        "firstName lastName email isDeleted deleted deletedAt",
      )
      .lean();

    if (!subject) {
      return res.status(404).json({
        success: false,
        message: "Subject not found",
      });
    }

    const subjectName = subject.name || "Subject";
    const notifTitle = title || `Update for ${subjectName}`;
    const notifDescription =
      description ||
      `There is a new update related to the subject "${subjectName}".`;
    const notifType = type || "subject_notification";

    const activeTeachers = (subject.teachers || []).filter(
      (t) => !isDocDeleted(t),
    );

    for (const teacher of activeTeachers) {
      await createAndSendNotification({
        title: notifTitle,
        description: notifDescription,
        recipientId: teacher._id,
        recipientModel: "Teacher",
        email: teacher.email,
        type: notifType,
        relatedId: cleanSubjectId,
      });
    }

    const students = await getStudentsForSubject(cleanSubjectId);
    for (const student of students) {
      if (isDocDeleted(student)) continue;

      await createAndSendNotification({
        title: notifTitle,
        description: notifDescription,
        recipientId: student._id,
        recipientModel: "Student",
        email: student.email,
        type: notifType,
        relatedId: cleanSubjectId,
      });

      const parents = await Parent.find({
        $and: [
          { $or: [{ children: student._id }, { _id: student.parentId }] },
          notDeletedFilter(),
        ],
      }).select("_id email firstName lastName");

      for (const parent of parents) {
        await createAndSendNotification({
          title: `Update for ${student.firstName || "your child"}`,
          description: `${
            student.firstName || "Your child"
          } has an update regarding the subject "${subjectName}".\n${notifDescription}`,
          recipientId: parent._id,
          recipientModel: "Parent",
          email: parent.email,
          type: notifType,
          relatedId: cleanSubjectId,
        });
      }
    }

    return res.status(200).json({
      success: true,
      message:
        "Notification sent to subject teachers, students, and parents successfully.",
      teacherCount: activeTeachers.length,
      studentCount: students.length,
    });
  } catch (err) {
    console.error("❌ Failed to send subject notification:", err);
    return res.status(500).json({
      success: false,
      message: "Failed to send notification",
      error: err.message,
    });
  }
});

// -------------------- CREATE CLASS --------------------
router.post("/", ...staffOnly, async (req, res) => {
  try {
    const statusCheck = await checkRequestingUserStatus(
      req.user?.id,
      req.user?.userType,
    );
    if (!statusCheck.ok) {
      return res.status(statusCheck.status).json({
        success: false,
        message: statusCheck.message,
      });
    }

    const { title, subjectId, schedules } = req.body;
    const cleanTitle = typeof title === "string" ? title.trim() : "";
    const cleanSubjectId = extractIdString(subjectId);

    if (!cleanTitle || !isValidObjectId(cleanSubjectId)) {
      return res.status(400).json({
        success: false,
        message: "Valid title and subjectId are required",
      });
    }

    const groupIds = extractGroupIds(req.body);
    const explicitStudentIds = extractStudentIds(req.body);
    const groupStudentIds =
      groupIds.length > 0 ? await resolveStudentIdsFromGroups(groupIds) : [];
    const combinedTargetStudentIds = [
      ...new Set([...explicitStudentIds, ...groupStudentIds]),
    ];

    const audience = resolveAudience(
      req.body,
      combinedTargetStudentIds,
      groupIds,
    );

    if (audience === "groups" && groupIds.length === 0) {
      return res.status(400).json({
        success: false,
        message: "groupIds is required when audience is groups",
      });
    }

    const isSpecific = audience !== "general" && audience !== "grade";
    if (isSpecific && combinedTargetStudentIds.length === 0) {
      return res.status(400).json({
        success: false,
        message: "Select at least one student or group for a specific class",
      });
    }

    const subject = await Subject.findById(cleanSubjectId)
      .populate(
        "teachers",
        "firstName lastName email isDeleted deleted deletedAt",
      )
      .populate(
        "children",
        "firstName lastName email isDeleted deleted deletedAt",
      );

    if (!subject) {
      return res.status(404).json({
        success: false,
        message: "Subject not found",
      });
    }

    const activeSubjectTeachers = (subject.teachers || []).filter(
      (t) => !isDocDeleted(t),
    );

    if (req.user?.userType === "teacher") {
      const assignedIds = activeSubjectTeachers.map((t) => extractIdString(t._id));
      if (!assignedIds.includes(extractIdString(req.user.id))) {
        return res.status(403).json({
          success: false,
          message: "You can only schedule classes for subjects assigned to you",
        });
      }
    }

    const resolvedTeachers = await resolveAssignedTeachers(req.body, {
      activeSubjectTeachers,
    });
    if (
      req.user?.userType === "teacher" &&
      resolvedTeachers.teacherIds.length === 0
    ) {
      const selfId = extractIdString(req.user.id);
      resolvedTeachers.teacherIds = [selfId];
      resolvedTeachers.primaryTeacherId = selfId;
    }

    const finalStudentIds = isSpecific ? combinedTargetStudentIds : [];

    const newClass = await Class.create({
      title: cleanTitle,
      subjectId: cleanSubjectId,
      teacherId: resolvedTeachers.primaryTeacherId,
      teacherIds: resolvedTeachers.teacherIds,
      studentIds: finalStudentIds,
      audience,
      groupIds: audience === "groups" ? groupIds : [],
      schedules: schedules || [],
    });

    await Subject.findByIdAndUpdate(cleanSubjectId, {
      $addToSet: { classes: newClass._id },
    });

    const populatePaths = [
      { path: "subjectId", select: "name code description" },
      {
        path: "studentIds",
        select:
          "firstName lastName email parentId gradeId gradeLevel isDeleted deleted deletedAt",
      },
      {
        path: "teacherIds",
        select: "firstName lastName email isDeleted deleted deletedAt",
      },
    ];

    if (newClass.teacherId) {
      populatePaths.push({
        path: "teacherId",
        select: "firstName lastName email isDeleted deleted deletedAt",
      });
    }

    await newClass.populate(populatePaths);
    await notifyClassParticipantsOnCreate(newClass);

    return res.status(201).json({
      success: true,
      message: "Class created successfully",
      data: formatClassResponse(newClass),
    });
  } catch (err) {
    console.error("❌ Failed to create class:", err);
    if (err?.name === "ValidationError" || err?.name === "CastError") {
      return res.status(400).json({
        success: false,
        message: err.message,
      });
    }
    return res.status(500).json({
      success: false,
      message: "Failed to create class",
      error: err.message,
    });
  }
});

const isTeacherAssignedToClass = (cls = {}, teacherId) => {
  const cleanTeacherId = extractIdString(teacherId);
  if (!isValidObjectId(cleanTeacherId) || !cls) return false;

  const directTeacherId = extractIdString(cls.teacherId);
  if (directTeacherId && directTeacherId === cleanTeacherId) {
    return true;
  }

  const assignedTeacherIds = Array.isArray(cls.teacherIds)
    ? cls.teacherIds
        .filter((t) => !isDocDeleted(t))
        .map((t) => extractIdString(t))
        .filter(Boolean)
    : [];

  return assignedTeacherIds.includes(cleanTeacherId);
};

const filterClassesForTeacher = async (classes = [], teacherId) => {
  if (!Array.isArray(classes) || classes.length === 0) return [];
  return classes.filter((cls) => cls && isTeacherAssignedToClass(cls, teacherId));
};

// -------------------- FETCH CLASSES BY USER --------------------
router.get("/by-user", async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return res.status(401).json({
        success: false,
        message: "No token provided or malformed authorization header",
      });
    }

    const token = authHeader.split(" ")[1];
    const decoded = verifyToken(token);
    const userId = extractIdString(decoded.id);
    const userType = decoded.userType;

    const statusCheck = await checkRequestingUserStatus(userId, userType);
    if (!statusCheck.ok) {
      return res.status(statusCheck.status).json({
        success: false,
        message: statusCheck.message,
      });
    }

    let subjectIds = [];
    let classes = [];
    let extra = {};

    switch (userType) {
      case "admin":
      case "superadmin":
        classes = await Class.find()
          .populate("subjectId", "name code description")
          .populate(
            "teacherId",
            "firstName lastName email isDeleted deleted deletedAt",
          )
          .populate(
            "teacherIds",
            "firstName lastName email isDeleted deleted deletedAt",
          )
          .populate(
            "studentIds",
            "firstName lastName email parentId gradeId gradeLevel isDeleted deleted deletedAt",
          );
        break;

      case "teacher": {
        const teacherSubjects = await Subject.find({
          teachers: userId,
        }).select("_id name code description");

        subjectIds = teacherSubjects.map((subj) => subj._id);

        const rawClasses = await Class.find({
          $and: [
            { subjectId: { $in: subjectIds } },
            { $or: [{ teacherId: userId }, { teacherIds: userId }] },
          ],
        })
          .populate("subjectId", "name code description")
          .populate(
            "teacherId",
            "firstName lastName email isDeleted deleted deletedAt",
          )
          .populate(
            "teacherIds",
            "firstName lastName email isDeleted deleted deletedAt",
          )
          .populate(
            "studentIds",
            "firstName lastName email parentId gradeId gradeLevel isDeleted deleted deletedAt",
          );

        classes = await filterClassesForTeacher(rawClasses, userId);
        extra.subjects = teacherSubjects;
        break;
      }

      case "student": {
        const student = await Student.findOne({
          $and: [{ _id: userId }, notDeletedFilter()],
        })
          .select("_id gradeId gradeLevel isSubscribed subjects")
          .populate("subjects", "name code description");

        if (!student) {
          return res.status(404).json({
            success: false,
            message: "Student not found or deleted",
          });
        }

        if (!student.isSubscribed) {
          return res.status(200).json({
            success: true,
            userType: "student",
            message: "Student is not subscribed",
            subjectIds: [],
            count: 0,
            data: [],
          });
        }

        subjectIds = (student.subjects || []).map((s) => s._id);

        const rawClasses = await Class.find({ subjectId: { $in: subjectIds } })
          .populate("subjectId", "name code description")
          .populate(
            "teacherId",
            "firstName lastName email isDeleted deleted deletedAt",
          )
          .populate(
            "teacherIds",
            "firstName lastName email isDeleted deleted deletedAt",
          )
          .populate(
            "studentIds",
            "firstName lastName email parentId gradeId gradeLevel isDeleted deleted deletedAt",
          );

        classes = await filterClassesForStudents(rawClasses, [student]);
        extra.subjects = student.subjects;
        break;
      }

      case "parent": {
        const parent = await Parent.findOne({
          $and: [{ _id: userId }, notDeletedFilter()],
        }).populate({
          path: "children",
          select:
            "_id gradeId gradeLevel isSubscribed subjects isDeleted deleted deletedAt",
          populate: { path: "subjects", select: "name code description" },
        });

        if (!parent) {
          return res.status(404).json({
            success: false,
            message: "Parent not found or deleted",
          });
        }

        const subscribedChildren = (parent.children || []).filter(
          (c) => !isDocDeleted(c) && c.isSubscribed === true,
        );

        if (subscribedChildren.length === 0) {
          return res.status(200).json({
            success: true,
            userType: "parent",
            message: "No active subscribed children",
            subjectIds: [],
            count: 0,
            data: [],
          });
        }

        subjectIds = subscribedChildren.flatMap((c) =>
          (c.subjects || []).map((s) => s._id),
        );

        const rawClasses = await Class.find({ subjectId: { $in: subjectIds } })
          .populate("subjectId", "name code description")
          .populate(
            "teacherId",
            "firstName lastName email isDeleted deleted deletedAt",
          )
          .populate(
            "teacherIds",
            "firstName lastName email isDeleted deleted deletedAt",
          )
          .populate(
            "studentIds",
            "firstName lastName email parentId gradeId gradeLevel isDeleted deleted deletedAt",
          );

        classes = await filterClassesForStudents(
          rawClasses,
          subscribedChildren,
        );
        extra.children = subscribedChildren.map((c) => c._id);
        extra.subjects = subscribedChildren.map((c) => ({
          childId: c._id,
          subjects: c.subjects,
        }));
        break;
      }

      default:
        return res.status(400).json({
          success: false,
          message: "Invalid userType",
        });
    }

    const formattedClasses = classes.map(formatClassResponse);

    return res.status(200).json({
      success: true,
      userType,
      subjectIds,
      count: formattedClasses.length,
      ...extra,
      data: formattedClasses,
    });
  } catch (err) {
    console.error("❌ Error fetching classes:", err);
    if (err.name === "JsonWebTokenError" || err.name === "TokenExpiredError") {
      return res.status(401).json({
        success: false,
        message: "Invalid or expired token",
        error: err.message,
      });
    }
    return res.status(500).json({
      success: false,
      message: "Failed to fetch classes",
      error: err.message,
    });
  }
});

// -------------------- GET LESSON FEES --------------------
router.get("/lesson-fees/lesson-fees", async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return res.status(401).json({
        success: false,
        message: "No token provided or malformed authorization header",
      });
    }

    const token = authHeader.split(" ")[1];
    const decoded = verifyToken(token);
    const userId = extractIdString(decoded.id);
    const userType = decoded.userType;

    const statusCheck = await checkRequestingUserStatus(userId, userType);
    if (!statusCheck.ok) {
      return res.status(statusCheck.status).json({
        success: false,
        message: statusCheck.message,
      });
    }

    let lessonFees = [];

    switch (userType) {
      case "superadmin":
      case "admin":
        lessonFees = await LessonFee.find()
          .populate("studentId")
          .sort({ createdAt: -1 })
          .exec();
        lessonFees = lessonFees.filter(
          (fee) => !fee.studentId || !isDocDeleted(fee.studentId),
        );
        break;

      case "parent": {
        const parent = await Parent.findOne({
          $and: [{ _id: userId }, notDeletedFilter()],
        }).populate("children");
        if (!parent) {
          return res.status(404).json({
            success: false,
            message: "Parent not found or deleted",
          });
        }
        const childrenIds = (parent.children || [])
          .filter((c) => !isDocDeleted(c))
          .map((c) => c._id);
        lessonFees = await LessonFee.find({
          studentId: { $in: childrenIds },
        })
          .populate("studentId")
          .sort({ createdAt: -1 })
          .exec();
        lessonFees = lessonFees.filter(
          (fee) => !fee.studentId || !isDocDeleted(fee.studentId),
        );
        break;
      }

      case "student": {
        const student = await Student.findOne({
          $and: [{ _id: userId }, notDeletedFilter()],
        })
          .select("_id")
          .lean();
        if (!student) {
          return res.status(404).json({
            success: false,
            message: "Student not found or deleted",
          });
        }
        lessonFees = await LessonFee.find({ studentId: userId })
          .populate("studentId")
          .sort({ createdAt: -1 })
          .exec();
        break;
      }

      default:
        return res.status(400).json({
          success: false,
          message: "Invalid userType",
        });
    }

    return res.status(200).json({
      success: true,
      userType,
      count: lessonFees.length,
      data: lessonFees,
    });
  } catch (err) {
    console.error("❌ Error fetching lesson fees:", err);
    if (err.name === "JsonWebTokenError" || err.name === "TokenExpiredError") {
      return res.status(401).json({
        success: false,
        message: "Invalid or expired token",
        error: err.message,
      });
    }
    return res.status(500).json({
      success: false,
      message: "Failed to fetch lesson fees",
      error: err.message,
    });
  }
});

// -------------------- GET CLASSES BY SUBJECT --------------------
router.get("/:subjectId", authMiddleware, async (req, res) => {
  const cleanSubjectId = extractIdString(req.params.subjectId);
  const queryStudentId = extractIdString(req.query.studentId);

  if (!isValidObjectId(cleanSubjectId)) {
    return res.status(400).json({
      success: false,
      message: "Invalid subject ID",
    });
  }

  try {
    let classes = await Class.find({ subjectId: cleanSubjectId })
      .populate("subjectId", "name code description")
      .populate(
        "teacherId",
        "firstName lastName email isDeleted deleted deletedAt",
      )
      .populate(
        "teacherIds",
        "firstName lastName email isDeleted deleted deletedAt",
      )
      .populate(
        "studentIds",
        "firstName lastName email parentId gradeId gradeLevel isDeleted deleted deletedAt",
      );

    if (queryStudentId && isValidObjectId(queryStudentId)) {
      const targetStudent = await Student.findOne({
        $and: [{ _id: queryStudentId }, notDeletedFilter()],
      })
        .select("_id gradeId gradeLevel isDeleted deleted deletedAt")
        .lean();

      classes = await filterClassesForStudents(
        classes,
        targetStudent ? [targetStudent] : [],
      );
    } else {
      const decoded = decodeOptionalAuthUser(req);
      if (decoded?.id && decoded?.userType) {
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
      }

      if (decoded?.userType === "student") {
        const studentDoc = await Student.findOne({
          $and: [{ _id: extractIdString(decoded.id) }, notDeletedFilter()],
        })
          .select("_id gradeId gradeLevel isDeleted deleted deletedAt")
          .lean();

        classes = await filterClassesForStudents(
          classes,
          studentDoc ? [studentDoc] : [],
        );
      } else if (decoded?.userType === "parent") {
        const parent = await Parent.findOne({
          $and: [{ _id: extractIdString(decoded.id) }, notDeletedFilter()],
        })
          .select("children")
          .lean();

        const validChildIds = normalizeIds(parent?.children || []);
        const activeChildren = await Student.find({
          $and: [
            { _id: { $in: validChildIds } },
            { isSubscribed: true },
            notDeletedFilter(),
          ],
        })
          .select("_id gradeId gradeLevel isDeleted deleted deletedAt")
          .lean();

        classes = await filterClassesForStudents(classes, activeChildren);
      }
    }

    return res.status(200).json({
      success: true,
      data: classes.map(formatClassResponse),
    });
  } catch (err) {
    console.error("❌ Failed to fetch classes:", err);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch classes",
      error: err.message,
    });
  }
});

// -------------------- GET SINGLE CLASS --------------------
router.get("/:id", authMiddleware, async (req, res) => {
  const cleanClassId = extractIdString(req.params.id);
  if (!isValidObjectId(cleanClassId)) {
    return res.status(400).json({
      success: false,
      message: "Invalid class ID",
    });
  }

  try {
    const classItem = await Class.findById(cleanClassId)
      .populate("subjectId", "name code description")
      .populate(
        "teacherId",
        "firstName lastName email isDeleted deleted deletedAt",
      )
      .populate(
        "teacherIds",
        "firstName lastName email isDeleted deleted deletedAt",
      )
      .populate(
        "studentIds",
        "firstName lastName email parentId gradeId gradeLevel isDeleted deleted deletedAt",
      );

    if (!classItem) {
      return res.status(404).json({
        success: false,
        message: "Class not found",
      });
    }

    const decoded = decodeOptionalAuthUser(req);
    if (decoded?.id && decoded?.userType) {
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
    }

    if (decoded?.userType === "student") {
      const studentDoc = await Student.findOne({
        $and: [{ _id: extractIdString(decoded.id) }, notDeletedFilter()],
      })
        .select("_id gradeId gradeLevel isDeleted deleted deletedAt")
        .lean();

      const allowed = await filterClassesForStudents(
        [classItem],
        studentDoc ? [studentDoc] : [],
      );
      if (allowed.length === 0) {
        return res.status(403).json({
          success: false,
          message: "Not assigned to this class",
        });
      }
    } else if (decoded?.userType === "parent") {
      const parent = await Parent.findOne({
        $and: [{ _id: extractIdString(decoded.id) }, notDeletedFilter()],
      })
        .select("children")
        .lean();

      const validChildIds = normalizeIds(parent?.children || []);
      const activeChildren = await Student.find({
        $and: [
          { _id: { $in: validChildIds } },
          { isSubscribed: true },
          notDeletedFilter(),
        ],
      })
        .select("_id gradeId gradeLevel isDeleted deleted deletedAt")
        .lean();

      const allowed = await filterClassesForStudents(
        [classItem],
        activeChildren,
      );
      if (allowed.length === 0) {
        return res.status(403).json({
          success: false,
          message: "No active child assigned to this class",
        });
      }
    }

    return res.status(200).json({
      success: true,
      data: formatClassResponse(classItem),
    });
  } catch (err) {
    console.error("❌ Failed to fetch class:", err);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch class",
      error: err.message,
    });
  }
});

// -------------------- UPDATE CLASS --------------------
router.put("/:id", ...staffOnly, async (req, res) => {
  const cleanClassId = extractIdString(req.params.id);
  if (!isValidObjectId(cleanClassId)) {
    return res.status(400).json({
      success: false,
      message: "Invalid class ID",
    });
  }

  try {
    const statusCheck = await checkRequestingUserStatus(
      req.user?.id,
      req.user?.userType,
    );
    if (!statusCheck.ok) {
      return res.status(statusCheck.status).json({
        success: false,
        message: statusCheck.message,
      });
    }

    const { title, subjectId, schedules } = req.body;

    const existing = await Class.findById(cleanClassId);
    if (!existing) {
      return res.status(404).json({
        success: false,
        message: "Class not found",
      });
    }

    if (req.user?.userType === "teacher") {
      const assignedToClass = isTeacherAssignedToClass(existing, req.user.id);
      const subjectDoc = await Subject.findById(existing.subjectId).select("teachers").lean();
      const assignedToSubject = (subjectDoc?.teachers || []).some(
        (t) => extractIdString(t) === extractIdString(req.user.id),
      );
      if (!assignedToClass && !assignedToSubject) {
        return res.status(403).json({
          success: false,
          message: "You can only edit classes assigned to you",
        });
      }
    }

    const hasExplicitStudents =
      Array.isArray(req.body.studentIds) || Array.isArray(req.body.students);
    const extractedStudentIds = hasExplicitStudents
      ? extractStudentIds(req.body)
      : extractStudentIds(existing);

    const groupIds = Array.isArray(req.body.groupIds)
      ? extractGroupIds(req.body)
      : extractGroupIds(existing);
    const groupStudentIds =
      groupIds.length > 0 ? await resolveStudentIdsFromGroups(groupIds) : [];

    const combinedStudentIds = [
      ...new Set([...extractedStudentIds, ...groupStudentIds]),
    ];

    const nextAudience = resolveAudience(
      req.body,
      combinedStudentIds,
      groupIds,
      existing,
    );
    const isSpecific = nextAudience !== "general" && nextAudience !== "grade";

    if (isSpecific && combinedStudentIds.length === 0) {
      return res.status(400).json({
        success: false,
        message: "Select at least one student or group for a specific class",
      });
    }

    const cleanSubjectId = extractIdString(subjectId);
    const resolvedTeachers = await resolveAssignedTeachers(req.body, {
      existingClass: existing,
    });

    const updateFields = {
      ...(title && { title: String(title).trim() }),
      ...(isValidObjectId(cleanSubjectId) && { subjectId: cleanSubjectId }),
      teacherId: resolvedTeachers.primaryTeacherId,
      teacherIds: resolvedTeachers.teacherIds,
      ...(schedules && { schedules }),
      audience: nextAudience,
      groupIds: nextAudience === "groups" ? groupIds : [],
      studentIds: isSpecific ? combinedStudentIds : [],
    };

    const updatedClass = await Class.findByIdAndUpdate(
      cleanClassId,
      { $set: updateFields },
      { new: true, runValidators: true },
    )
      .populate("subjectId", "name code description")
      .populate(
        "teacherId",
        "firstName lastName email isDeleted deleted deletedAt",
      )
      .populate(
        "teacherIds",
        "firstName lastName email isDeleted deleted deletedAt",
      )
      .populate(
        "studentIds",
        "firstName lastName email parentId gradeId gradeLevel isDeleted deleted deletedAt",
      );

    await notifyClassParticipantsOnUpdate(updatedClass);

    return res.status(200).json({
      success: true,
      message: "Class updated successfully",
      data: formatClassResponse(updatedClass),
    });
  } catch (err) {
    console.error("❌ Failed to update class:", err);
    if (err?.name === "ValidationError" || err?.name === "CastError") {
      return res.status(400).json({
        success: false,
        message: err.message,
      });
    }
    return res.status(500).json({
      success: false,
      message: "Failed to update class",
      error: err.message,
    });
  }
});

// -------------------- DELETE CLASS --------------------
router.delete("/:id", ...staffOnly, async (req, res) => {
  const cleanClassId = extractIdString(req.params.id);
  if (!isValidObjectId(cleanClassId)) {
    return res.status(400).json({
      success: false,
      message: "Invalid class ID",
    });
  }

  try {
    const statusCheck = await checkRequestingUserStatus(
      req.user?.id,
      req.user?.userType,
    );
    if (!statusCheck.ok) {
      return res.status(statusCheck.status).json({
        success: false,
        message: statusCheck.message,
      });
    }

    const existing = await Class.findById(cleanClassId);
    if (!existing) {
      return res.status(404).json({
        success: false,
        message: "Class not found",
      });
    }

    if (req.user?.userType === "teacher") {
      const assignedToClass = isTeacherAssignedToClass(existing, req.user.id);
      const subjectDoc = await Subject.findById(existing.subjectId).select("teachers").lean();
      const assignedToSubject = (subjectDoc?.teachers || []).some(
        (t) => extractIdString(t) === extractIdString(req.user.id),
      );
      if (!assignedToClass && !assignedToSubject) {
        return res.status(403).json({
          success: false,
          message: "You can only delete classes assigned to you",
        });
      }
    }

    await Class.findByIdAndDelete(cleanClassId);
    if (existing.subjectId) {
      await Subject.findByIdAndUpdate(existing.subjectId, {
        $pull: { classes: existing._id },
      });
    }

    return res.status(200).json({
      success: true,
      message: "Class deleted successfully",
    });
  } catch (err) {
    console.error("❌ Failed to delete class:", err);
    return res.status(500).json({
      success: false,
      message: "Failed to delete class",
      error: err.message,
    });
  }
});

router.addUsersToSubjectClasses = addUsersToSubjectClasses;
router.removeUsersFromSubjectClasses = removeUsersFromSubjectClasses;
module.exports = router;
