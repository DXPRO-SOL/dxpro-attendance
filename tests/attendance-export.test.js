"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const ExcelJS = require("exceljs");
const {
  buildAttendanceExportRow,
  buildEmployeeQuery,
  buildCsv,
  buildXlsx,
  parseDateRange,
} = require("../lib/attendanceExport");
const {
  filterEmployeeOptions,
} = require("../public/attendance-employee-filter");
const adminRouter = require("../routes/admin");

test("attendance export validates date ranges in Tokyo time", () => {
  const range = parseDateRange("2026-12-01", "2026-12-02");
  assert.equal(range.start.toISOString(), "2026-11-30T15:00:00.000Z");
  assert.equal(range.end.toISOString(), "2026-12-02T14:59:59.999Z");
  assert.throws(() => parseDateRange("2026-02-30", "2026-03-01"));
  assert.throws(() => parseDateRange("2026-12-02", "2026-12-01"));
});

test("attendance export employee query combines department and employee filters", () => {
  assert.deepEqual(buildEmployeeQuery("", ""), {});
  assert.deepEqual(buildEmployeeQuery(" Sales ", ""), {
    department: "Sales",
  });
  assert.deepEqual(buildEmployeeQuery("", " E001 "), {
    employeeId: "E001",
  });
  assert.deepEqual(buildEmployeeQuery(" Sales ", " E001 "), {
    department: "Sales",
    employeeId: "E001",
  });
});

test("department selection limits employee options and clears an incompatible selection", () => {
  const employees = [
    { value: "E001", department: "Sales" },
    { value: "E002", department: "Sales" },
    { value: "E003", department: "Engineering" },
  ];

  const sales = filterEmployeeOptions(employees, "Sales", "E002");
  assert.deepEqual(
    sales.options.map((employee) => employee.value),
    ["E001", "E002"],
  );
  assert.equal(sales.selectedValue, "E002");

  const engineering = filterEmployeeOptions(employees, "Engineering", "E002");
  assert.deepEqual(
    engineering.options.map((employee) => employee.value),
    ["E003"],
  );
  assert.equal(engineering.selectedValue, "");
});

test("admin attendance export route requires login and admin middleware", () => {
  const route = adminRouter.stack.find(
    (layer) => layer.route?.path === "/admin/monthly-attendance/export",
  )?.route;
  assert.ok(route);
  assert.deepEqual(
    route.stack.slice(0, 2).map((layer) => layer.handle.name),
    ["requireLogin", "isAdmin"],
  );
});

test("admin attendance export guards reject anonymous and non-admin sessions", () => {
  const route = adminRouter.stack.find(
    (layer) => layer.route?.path === "/admin/monthly-attendance/export",
  ).route;
  const guards = route.stack.slice(0, 2).map((layer) => layer.handle);

  function runGuards(session) {
    const response = {
      statusCode: null,
      body: null,
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(body) {
        this.body = body;
        return this;
      },
    };
    let reachedHandler = false;
    const request = {
      session,
      xhr: true,
      path: "/admin/monthly-attendance/export",
      headers: {},
    };

    guards[0](request, response, () =>
      guards[1](request, response, () => {
        reachedHandler = true;
      }),
    );
    return { response, reachedHandler };
  }

  const anonymous = runGuards({});
  assert.equal(anonymous.response.statusCode, 401);
  assert.equal(anonymous.reachedHandler, false);

  const employee = runGuards({ userId: "employee-id", isAdmin: false });
  assert.equal(employee.response.statusCode, 403);
  assert.equal(employee.reachedHandler, false);

  const admin = runGuards({ userId: "admin-id", isAdmin: true });
  assert.equal(admin.reachedHandler, true);
});

test("attendance export row calculates weekday overtime by payroll rules", () => {
  const row = buildAttendanceExportRow(
    { employeeId: "E001", name: "Example", department: "Sales" },
    {
      date: new Date("2026-12-02T00:00:00.000Z"),
      checkIn: new Date("2026-12-02T00:00:00.000Z"),
      checkOut: new Date("2026-12-02T10:00:00.000Z"),
      lunchStart: new Date("2026-12-02T03:00:00.000Z"),
      lunchEnd: new Date("2026-12-02T04:00:00.000Z"),
      totalHours: 10,
      workingHours: 9,
      status: "正常",
    },
  );

  assert.equal(row.date, "2026-12-02");
  assert.equal(row.checkIn, "09:00");
  assert.equal(row.breakHours, 1);
  assert.equal(row.workingHours, 9);
  assert.equal(row.overtimeHours, 1);
  assert.equal(row.holidayHours, 0);
  assert.equal(row.totalHours, 10);
});

test("attendance export classifies weekend work as holiday hours", () => {
  const row = buildAttendanceExportRow(
    {},
    {
      date: new Date("2026-12-05T00:00:00.000Z"),
      checkIn: new Date("2026-12-05T00:00:00.000Z"),
      checkOut: new Date("2026-12-05T09:00:00.000Z"),
      workingHours: 8,
    },
  );

  assert.equal(row.overtimeHours, 0);
  assert.equal(row.holidayHours, 8);
});

test("attendance export does not calculate overtime for incomplete punches", () => {
  const row = buildAttendanceExportRow(
    {},
    {
      date: new Date("2026-12-02T00:00:00.000Z"),
      checkIn: new Date("2026-12-02T00:00:00.000Z"),
      workingHours: 9,
    },
  );

  assert.equal(row.overtimeHours, 0);
  assert.equal(row.holidayHours, 0);
});

test("CSV export uses UTF-8 BOM, quotes cells, and neutralizes formulas", () => {
  const csv = buildCsv([
    { ...buildAttendanceExportRow({}, {}), notes: '=1+"x"' },
  ]);
  assert.ok(csv.startsWith("\uFEFF"));
  assert.match(csv, /"'=1\+""x"""/);
});

test("XLSX export contains headers and numeric attendance values", async () => {
  const row = buildAttendanceExportRow(
    { employeeId: "E001", name: "Example" },
    {
      date: new Date("2026-12-02T00:00:00.000Z"),
      workingHours: 8.5,
    },
  );
  const buffer = await buildXlsx([row]);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer);

  const worksheet = workbook.getWorksheet("勤怠データ");
  assert.equal(worksheet.getCell("A1").value, "社員番号");
  assert.equal(worksheet.getCell("J2").value, 8.5);
});
