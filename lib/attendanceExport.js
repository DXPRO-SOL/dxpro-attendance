"use strict";

const ExcelJS = require("exceljs");
const moment = require("moment-timezone");

const TIME_ZONE = "Asia/Tokyo";
const COLUMNS = [
  { header: "社員番号", key: "employeeId", width: 14 },
  { header: "氏名", key: "employeeName", width: 20 },
  { header: "部署", key: "department", width: 18 },
  { header: "日付", key: "date", width: 14 },
  { header: "出勤時刻", key: "checkIn", width: 12 },
  { header: "退勤時刻", key: "checkOut", width: 12 },
  { header: "休憩開始", key: "lunchStart", width: 12 },
  { header: "休憩終了", key: "lunchEnd", width: 12 },
  { header: "休憩時間(h)", key: "breakHours", width: 14 },
  { header: "実労働時間(h)", key: "workingHours", width: 16 },
  { header: "時間外労働(h)", key: "overtimeHours", width: 16 },
  { header: "休日労働(h)", key: "holidayHours", width: 14 },
  { header: "総拘束時間(h)", key: "totalHours", width: 16 },
  { header: "勤怠状態", key: "status", width: 14 },
  { header: "備考", key: "notes", width: 32 },
];

function parseDateRange(startDate, endDate) {
  const isValidDate = (value) =>
    typeof value === "string" && moment(value, "YYYY-MM-DD", true).isValid();

  if (!isValidDate(startDate) || !isValidDate(endDate)) {
    throw new Error("開始日と終了日を正しく指定してください");
  }

  const start = moment.tz(startDate, "YYYY-MM-DD", TIME_ZONE).startOf("day");
  const end = moment.tz(endDate, "YYYY-MM-DD", TIME_ZONE).endOf("day");
  if (start.isAfter(end)) {
    throw new Error("開始日は終了日以前の日付にしてください");
  }

  return {
    start: start.toDate(),
    end: end.toDate(),
    startText: startDate,
    endText: endDate,
  };
}

function buildEmployeeQuery(department, employeeId) {
  const query = {};
  const normalizedDepartment =
    typeof department === "string" ? department.trim() : "";
  const normalizedEmployeeId =
    typeof employeeId === "string" ? employeeId.trim() : "";

  if (normalizedDepartment) query.department = normalizedDepartment;
  if (normalizedEmployeeId) query.employeeId = normalizedEmployeeId;
  return query;
}

function formatTime(value) {
  return value ? moment(value).tz(TIME_ZONE).format("HH:mm") : "";
}

function roundHours(value) {
  return Math.round(value * 10) / 10;
}

function buildAttendanceExportRow(employee, attendance) {
  const hasClockTimes = attendance.checkIn && attendance.checkOut;
  const elapsedHours = hasClockTimes
    ? Math.max(
        0,
        (new Date(attendance.checkOut) - new Date(attendance.checkIn)) /
          3600000,
      )
    : Number(attendance.totalHours) || 0;
  const breakHours =
    attendance.lunchStart && attendance.lunchEnd
      ? Math.max(
          0,
          (new Date(attendance.lunchEnd) - new Date(attendance.lunchStart)) /
            3600000,
        )
      : 0;
  const workingHours =
    attendance.workingHours != null
      ? Number(attendance.workingHours) || 0
      : Math.max(0, elapsedHours - breakHours);

  // Match payrollEngine's current 1-hour break and 8-hour weekday standard.
  const payrollHours = hasClockTimes
    ? Math.max(0, elapsedHours - 1)
    : workingHours;
  const isWeekend =
    moment(attendance.date).tz(TIME_ZONE).day() === 0 ||
    moment(attendance.date).tz(TIME_ZONE).day() === 6;

  return {
    employeeId: employee.employeeId || "",
    employeeName: employee.name || "",
    department: employee.department || "",
    date: moment(attendance.date).tz(TIME_ZONE).format("YYYY-MM-DD"),
    checkIn: formatTime(attendance.checkIn),
    checkOut: formatTime(attendance.checkOut),
    lunchStart: formatTime(attendance.lunchStart),
    lunchEnd: formatTime(attendance.lunchEnd),
    breakHours: roundHours(breakHours),
    workingHours: roundHours(workingHours),
    overtimeHours: roundHours(
      hasClockTimes && !isWeekend ? Math.max(0, payrollHours - 8) : 0,
    ),
    holidayHours: roundHours(hasClockTimes && isWeekend ? payrollHours : 0),
    totalHours: roundHours(elapsedHours),
    status: attendance.status || "",
    notes: attendance.notes || "",
  };
}

function csvCell(value) {
  let text = value == null ? "" : String(value);
  if (/^[\s\uFEFF]*[=+\-@]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

function buildCsv(rows) {
  const values = (row) => COLUMNS.map(({ key }) => csvCell(row[key]));
  const header = Object.fromEntries(
    COLUMNS.map(({ key, header }) => [key, header]),
  );
  return `\uFEFF${[values(header), ...rows.map(values)]
    .map((row) => row.join(","))
    .join("\r\n")}`;
}

async function buildXlsx(rows) {
  const workbook = new ExcelJS.Workbook();
  const worksheet = workbook.addWorksheet("勤怠データ");
  worksheet.columns = COLUMNS;
  worksheet.addRows(rows);
  worksheet.views = [{ state: "frozen", ySplit: 1 }];
  worksheet.autoFilter = {
    from: { row: 1, column: 1 },
    to: { row: 1, column: COLUMNS.length },
  };
  worksheet.getRow(1).font = { bold: true, color: { argb: "FFFFFFFF" } };
  worksheet.getRow(1).fill = {
    type: "pattern",
    pattern: "solid",
    fgColor: { argb: "FF0B2540" },
  };
  for (const key of [
    "breakHours",
    "workingHours",
    "overtimeHours",
    "holidayHours",
    "totalHours",
  ]) {
    worksheet.getColumn(key).numFmt = "0.0";
  }
  return workbook.xlsx.writeBuffer();
}

module.exports = {
  buildAttendanceExportRow,
  buildEmployeeQuery,
  buildCsv,
  buildXlsx,
  parseDateRange,
};
