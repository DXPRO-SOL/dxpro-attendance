"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const notifications = [];
const emails = [];
const scopedChecks = [];
const scheduledJobs = [];
let existingNotification = null;
let missingEmployees = [];

const missingEmployee = {
  _id: "employee-test-id",
  userId: "user-test-id",
  employeeId: "TEST001",
  name: "Test Employee",
};
const adminEmployee = {
  _id: "admin-employee-id",
  userId: "admin-user-id",
  employeeId: "ADMIN001",
  name: "Admin Employee",
};

function queryResult(value) {
  return {
    select() {
      return this;
    },
    lean: async () => value,
  };
}

const modelsPath = require.resolve("../models");
require.cache[modelsPath] = {
  id: modelsPath,
  filename: modelsPath,
  loaded: true,
  exports: {
    User: {
      find: () => queryResult([{ _id: "admin-user-id" }]),
    },
    Employee: {
      findOne: () => queryResult(null),
    },
    Goal: {},
    Schedule: {},
    Contract: {},
    Notification: {
      findOne: () => queryResult(existingNotification),
    },
    Department: {},
  },
};

const notificationRoutePath = require.resolve("../routes/notifications");
require.cache[notificationRoutePath] = {
  id: notificationRoutePath,
  filename: notificationRoutePath,
  loaded: true,
  exports: {
    createNotification: async (notification) =>
      notifications.push(notification),
  },
};

const emailHelperPath = require.resolve("../lib/emailHelper");
require.cache[emailHelperPath] = {
  id: emailHelperPath,
  filename: emailHelperPath,
  loaded: true,
  exports: {
    sendEmailToUser: async (userId, message) =>
      emails.push({ userId, message }),
  },
};

const attendanceMissingPath = require.resolve("../lib/attendanceMissing");
require.cache[attendanceMissingPath] = {
  id: attendanceMissingPath,
  filename: attendanceMissingPath,
  loaded: true,
  exports: {
    getAttendanceMissingForDate: async (date, filter) => {
      scopedChecks.push({ date, filter });
      return missingEmployees;
    },
    getPreviousBusinessDate: () => "2026-12-09",
    getTokyoDate: () => "2026-12-10",
    buildMissingAttendanceEmail: (name, date, missingType) => ({
      subject: `${name}:${date}:${missingType}`,
      text: "Missing attendance",
    }),
  },
};

const summaryPath = require.resolve("../lib/dailyReportSummary");
require.cache[summaryPath] = {
  id: summaryPath,
  filename: summaryPath,
  loaded: true,
  exports: {
    sendWeeklySummary: async () => {},
    sendMonthlySummary: async () => {},
  },
};

const cronPath = require.resolve("node-cron");
require.cache[cronPath] = {
  id: cronPath,
  filename: cronPath,
  loaded: true,
  exports: {
    schedule(expression, callback, options) {
      const task = { expression, callback, options };
      scheduledJobs.push(task);
      return task;
    },
  },
};

const {
  checkAttendanceMissing,
  startScheduler,
} = require("../lib/notificationScheduler");

test("attendance scheduler notifies the employee and admins, not managers", async () => {
  notifications.length = 0;
  emails.length = 0;
  scopedChecks.length = 0;
  existingNotification = null;
  missingEmployees = [
    { employee: missingEmployee, missingType: "missing_record" },
  ];

  await checkAttendanceMissing();

  assert.deepEqual(scopedChecks, [{ date: "2026-12-10", filter: undefined }]);
  assert.deepEqual(
    notifications.map(({ userId, type }) => ({ userId, type })),
    [
      { userId: "user-test-id", type: "attendance_missing" },
      { userId: "admin-user-id", type: "attendance_missing_admin_summary" },
    ],
  );
  assert.equal(emails.length, 1);
  assert.equal(emails[0].userId, "user-test-id");
  assert.equal(
    emails[0].message.subject,
    "Test Employee:2026-12-10:missing_record",
  );
});

test("admin receives their own attendance notice only once", async () => {
  notifications.length = 0;
  emails.length = 0;
  existingNotification = null;
  missingEmployees = [
    { employee: missingEmployee, missingType: "missing_record" },
    { employee: adminEmployee, missingType: "missing_record" },
  ];

  await checkAttendanceMissing();

  assert.deepEqual(
    notifications.map(({ userId, type, meta }) => ({
      userId,
      type,
      employeeId: meta.employeeId,
    })),
    [
      {
        userId: "user-test-id",
        type: "attendance_missing",
        employeeId: undefined,
      },
      {
        userId: "admin-user-id",
        type: "attendance_missing",
        employeeId: undefined,
      },
      {
        userId: "admin-user-id",
        type: "attendance_missing_admin_summary",
        employeeId: undefined,
      },
    ],
  );
  assert.equal(emails.length, 2);
  missingEmployees = [
    { employee: missingEmployee, missingType: "missing_record" },
  ];
});

test("manual verification can be scoped to one employee without email", async () => {
  notifications.length = 0;
  emails.length = 0;
  scopedChecks.length = 0;
  existingNotification = null;
  missingEmployees = [
    { employee: adminEmployee, missingType: "missing_record" },
  ];

  await checkAttendanceMissing("2026-12-10", {
    employeeUserId: "admin-user-id",
    sendEmail: false,
  });

  assert.deepEqual(scopedChecks, [
    { date: "2026-12-10", filter: { userId: "admin-user-id" } },
  ]);
  assert.deepEqual(
    notifications.map(({ userId, type }) => ({ userId, type })),
    [{ userId: "admin-user-id", type: "attendance_missing" }],
  );
  assert.equal(emails.length, 0);
  missingEmployees = [
    { employee: missingEmployee, missingType: "missing_record" },
  ];
});

test("admin-only verification aggregates other employees and keeps self separate", async () => {
  notifications.length = 0;
  emails.length = 0;
  existingNotification = null;
  missingEmployees = [
    { employee: missingEmployee, missingType: "missing_checkout" },
    { employee: adminEmployee, missingType: "missing_record" },
  ];

  await checkAttendanceMissing("2026-12-09", {
    adminUserId: "admin-user-id",
    notifyEmployees: false,
    sendEmail: false,
  });

  assert.deepEqual(
    notifications.map(({ userId, type, title, body, meta }) => ({
      userId,
      type,
      title,
      body,
      employeeCount: meta.employeeCount,
      clockInCount: meta.clockInCount,
      clockOutCount: meta.clockOutCount,
    })),
    [
      {
        userId: "admin-user-id",
        type: "attendance_missing",
        title: "⏰ 2026-12-09 の出勤打刻がありません",
        body: "出勤打刻を入力してください",
        employeeCount: undefined,
        clockInCount: undefined,
        clockOutCount: undefined,
      },
      {
        userId: "admin-user-id",
        type: "attendance_missing_admin_summary",
        title: "⚠️ 他の従業員1名に打刻漏れがあります（2026-12-09）",
        body: "出勤打刻漏れ: 0名 / 退勤打刻漏れ: 1名",
        employeeCount: 1,
        clockInCount: 0,
        clockOutCount: 1,
      },
    ],
  );
  assert.equal(emails.length, 0);
  missingEmployees = [
    { employee: missingEmployee, missingType: "missing_record" },
  ];
});

test("attendance scheduler skips an employee when the notification already exists", async () => {
  notifications.length = 0;
  emails.length = 0;
  existingNotification = { _id: "existing-notification" };

  await checkAttendanceMissing();

  assert.equal(notifications.length, 0);
  assert.equal(emails.length, 0);
  existingNotification = null;
});

test("attendance scheduler checks prior-day checkout and today's attendance at 9", async () => {
  scheduledJobs.length = 0;
  scopedChecks.length = 0;
  notifications.length = 0;
  emails.length = 0;

  startScheduler();

  const attendanceJob = scheduledJobs.find(
    (job) => job.expression === "0 9 * * 1-5",
  );
  assert.ok(attendanceJob);
  assert.equal(attendanceJob.options.timezone, "Asia/Tokyo");
  await attendanceJob.callback();
  assert.deepEqual(
    scopedChecks.map(({ date }) => date),
    ["2026-12-09", "2026-12-10"],
  );
  assert.equal(
    scheduledJobs.some((job) => job.expression === "*/1 * * * *"),
    false,
  );
});
