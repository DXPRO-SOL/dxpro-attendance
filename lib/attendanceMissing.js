const moment = require("moment-timezone");
const { Employee, Attendance } = require("../models");

const EXCLUDED_STATUSES = new Set(["欠勤", "有休", "午前休", "午後休", "休暇"]);

function getAttendanceMissingType(attendance) {
  if (attendance && EXCLUDED_STATUSES.has(attendance.status)) return null;
  if (!attendance) return "missing_record";
  if (attendance.checkIn && !attendance.checkOut) return "missing_checkout";
  if (!attendance.checkIn && !attendance.checkOut) return "missing_record";
  return null;
}

function getTokyoDateRange(dateStr) {
  const dayStart = moment.tz(dateStr, "YYYY-MM-DD", "Asia/Tokyo");
  if (!dayStart.isValid() || dayStart.format("YYYY-MM-DD") !== dateStr) {
    throw new Error("Invalid attendance date");
  }
  return {
    start: dayStart.startOf("day").toDate(),
    end: dayStart.endOf("day").toDate(),
  };
}

function getPreviousBusinessDate(now = new Date()) {
  const target = moment(now).tz("Asia/Tokyo").startOf("day").subtract(1, "day");
  while (target.day() === 0 || target.day() === 6) {
    target.subtract(1, "day");
  }
  return target.format("YYYY-MM-DD");
}

function getTokyoDate(now = new Date()) {
  return moment(now).tz("Asia/Tokyo").format("YYYY-MM-DD");
}

function getAttendanceMissingTypeForDate(
  attendance,
  dateStr,
  today = getTokyoDate(),
  previousBusinessDate = getPreviousBusinessDate(),
) {
  const missingType = getAttendanceMissingType(attendance);
  if (dateStr === today) {
    return missingType === "missing_record" ? missingType : null;
  }
  if (dateStr === previousBusinessDate) {
    return missingType === "missing_checkout" ? missingType : null;
  }
  return null;
}

function getManagerEmployeeFilter(isAdmin, employee) {
  if (isAdmin) return {};
  const scopes = [];
  if (employee?._id) scopes.push({ reportsTo: employee._id });
  if (employee?.departmentId)
    scopes.push({ departmentId: employee.departmentId });
  return scopes.length ? { $or: scopes } : { _id: null };
}

function buildMissingAttendanceEmail(
  employeeName,
  dateStr,
  missingType,
  appUrl = "",
) {
  const isMissingCheckout = missingType === "missing_checkout";
  const notice = isMissingCheckout ? "退勤打刻漏れ" : "打刻忘れ";
  const body = isMissingCheckout
    ? "退勤打刻を入力してください"
    : "出勤打刻を入力してください";
  return {
    subject: `【NOKORI勤怠】${notice}のお知らせ（${dateStr}）`,
    text: `${employeeName}さん\n${body}。\n\n${appUrl}/attendance-main`,
  };
}

async function getAttendanceMissingForDate(dateStr, employeeFilter = {}) {
  const { start, end } = getTokyoDateRange(dateStr);
  const employeeQuery = {
    isActive: { $ne: false },
    ...employeeFilter,
  };
  const [employees, attendances] = await Promise.all([
    Employee.find(employeeQuery).sort({ department: 1, name: 1 }).lean(),
    Attendance.find({ date: { $gte: start, $lte: end } }).lean(),
  ]);
  const attendanceByUserId = new Map(
    attendances.map((attendance) => [String(attendance.userId), attendance]),
  );

  return employees.flatMap((employee) => {
    const attendance = attendanceByUserId.get(String(employee.userId));
    const missingType = getAttendanceMissingTypeForDate(attendance, dateStr);
    return missingType ? [{ employee, attendance, missingType }] : [];
  });
}

module.exports = {
  getAttendanceMissingType,
  getAttendanceMissingTypeForDate,
  getTokyoDateRange,
  getTokyoDate,
  getPreviousBusinessDate,
  getManagerEmployeeFilter,
  buildMissingAttendanceEmail,
  getAttendanceMissingForDate,
};
