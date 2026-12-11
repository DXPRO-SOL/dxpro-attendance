"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  getAttendanceMissingType,
  getAttendanceMissingTypeForDate,
  getTokyoDateRange,
  getTokyoDate,
  getPreviousBusinessDate,
  getManagerEmployeeFilter,
  buildMissingAttendanceEmail,
} = require("../lib/attendanceMissing");
test("missing attendance classification detects absent records and missing checkout", () => {
  assert.equal(getAttendanceMissingType(null), "missing_record");
  assert.equal(
    getAttendanceMissingType({ checkIn: new Date(), checkOut: null }),
    "missing_checkout",
  );
  assert.equal(
    getAttendanceMissingType({ checkIn: new Date(), checkOut: new Date() }),
    null,
  );
});

test("attendance checks only flag the expected missing punch for each date", () => {
  const checkedInAttendance = { checkIn: new Date(), checkOut: null };
  assert.equal(
    getAttendanceMissingTypeForDate(
      checkedInAttendance,
      "2026-12-09",
      "2026-12-09",
      "2026-12-08",
    ),
    null,
  );
  assert.equal(
    getAttendanceMissingTypeForDate(
      checkedInAttendance,
      "2026-12-08",
      "2026-12-09",
      "2026-12-08",
    ),
    "missing_checkout",
  );
  assert.equal(
    getAttendanceMissingTypeForDate(
      null,
      "2026-12-09",
      "2026-12-09",
      "2026-12-08",
    ),
    "missing_record",
  );
  assert.equal(
    getAttendanceMissingTypeForDate(
      null,
      "2026-12-08",
      "2026-12-09",
      "2026-12-08",
    ),
    null,
  );
});

test("leave and absence statuses are excluded from missing attendance", () => {
  for (const status of ["欠勤", "有休", "午前休", "午後休", "休暇"]) {
    assert.equal(getAttendanceMissingType({ status }), null, status);
  }
});

test("previous business date uses Tokyo time and skips weekends", () => {
  assert.equal(
    getPreviousBusinessDate(new Date("2026-12-01T00:00:00.000Z")),
    "2026-11-30",
  );
  assert.equal(
    getPreviousBusinessDate(new Date("2026-11-29T03:00:00.000Z")),
    "2026-11-27",
  );
});

test("current attendance date uses the Tokyo calendar day", () => {
  assert.equal(
    getTokyoDate(new Date("2026-12-01T14:59:59.000Z")),
    "2026-12-01",
  );
  assert.equal(
    getTokyoDate(new Date("2026-12-01T15:00:00.000Z")),
    "2026-12-02",
  );
});

test("Tokyo attendance date range covers local midnight through end of day", () => {
  const { start, end } = getTokyoDateRange("2026-12-01");
  assert.equal(start.toISOString(), "2026-11-30T15:00:00.000Z");
  assert.equal(end.toISOString(), "2026-12-01T14:59:59.999Z");
  assert.throws(
    () => getTokyoDateRange("2026-02-30"),
    /Invalid attendance date/,
  );
});

test("attendance missing dashboard labels exist in all supported locales", () => {
  const { loadDict, SUPPORTED } = require("../lib/i18n");
  const requiredKeys = [
    "attendance_missing_title",
    "attendance_missing_date",
    "attendance_missing_count",
    "attendance_missing_employee",
    "attendance_missing_type",
    "attendance_missing_record",
    "attendance_missing_checkout",
    "attendance_missing_none",
  ];
  for (const lang of SUPPORTED) {
    for (const key of requiredKeys) {
      assert.ok(loadDict(lang).dashboard[key], `${lang}: ${key}`);
    }
  }
});

test("attendance missing notification messages exist in all supported locales", () => {
  const { loadDict, SUPPORTED } = require("../lib/i18n");
  const requiredKeys = [
    "attendance_missing_title",
    "attendance_missing_body",
    "attendance_missing_checkout_title",
    "attendance_missing_checkout_body",
    "attendance_missing_admin_title",
    "attendance_missing_admin_checkout_title",
    "attendance_missing_admin_summary_title",
    "attendance_missing_admin_summary_body",
    "attendance_missing_manager_title",
  ];
  for (const lang of SUPPORTED) {
    const notifications = loadDict(lang).notification;
    for (const key of requiredKeys) {
      assert.ok(notifications[key], `${lang}: notification.${key}`);
    }
  }
});

test("manager missing-attendance scope stays within direct reports and department", () => {
  const employee = { _id: "manager-id", departmentId: "department-id" };
  assert.deepEqual(getManagerEmployeeFilter(true, employee), {});
  assert.deepEqual(getManagerEmployeeFilter(false, employee), {
    $or: [{ reportsTo: "manager-id" }, { departmentId: "department-id" }],
  });
  assert.deepEqual(getManagerEmployeeFilter(false, null), { _id: null });
});

test("missing attendance email content varies by missing type", () => {
  assert.deepEqual(
    buildMissingAttendanceEmail(
      "テスト社員",
      "2026-12-01",
      "missing_checkout",
      "https://example.test",
    ),
    {
      subject: "【NOKORI勤怠】退勤打刻漏れのお知らせ（2026-12-01）",
      text: "テスト社員さん\n退勤打刻を入力してください。\n\nhttps://example.test/attendance-main",
    },
  );
  assert.match(
    buildMissingAttendanceEmail("Test User", "2026-12-01", "missing_record")
      .text,
    /出勤打刻を入力してください/,
  );
});
