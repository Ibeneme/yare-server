const Student = require("../models/Student");
const StudentGroup = require("../models/StudentGroup");
const Subject = require("../models/Subject");

/** Resolves who a class is for: all enrolled subject students ("general"/legacy "grade"), named groups, or picked students. */
const resolveStudentIds = async (cls) => {
  const ids = new Set((cls.studentIds || []).map(String));
  if (cls.audience === "general" || cls.audience === "grade") {
    const subjectId = cls.subjectId?._id || cls.subjectId;
    if (subjectId) {
      const [subject, enrolled] = await Promise.all([
        Subject.findById(subjectId).select("children").lean(),
        Student.find({ subjects: subjectId, isSuspended: { $ne: true } }).select("_id").lean(),
      ]);
      enrolled.forEach((s) => ids.add(String(s._id)));
      (subject?.children || []).forEach((id) => ids.add(String(id)));
    } else if (cls.gradeId) {
      const students = await Student.find({ gradeId: cls.gradeId, isSuspended: { $ne: true } }).select("_id").lean();
      students.forEach((s) => ids.add(String(s._id)));
    }
  }
  if (cls.audience === "groups" && cls.groupIds?.length) {
    const groups = await StudentGroup.find({ _id: { $in: cls.groupIds } }).select("studentIds").lean();
    groups.forEach((g) => g.studentIds.forEach((id) => ids.add(String(id))));
  }
  return [...ids];
};

module.exports = { resolveStudentIds };
