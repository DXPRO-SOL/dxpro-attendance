"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const notifications = [];
const emails = [];
const employeeLookups = [];
const scopedChecks = [];
const scheduledJobs = [];
let existingNotification = null;

const missingEmployee = {
  _id: "employee-test-id",
  userId: "user-test-id",
  employeeId: "TEST001",
  name: "Test Employee",
  reportsTo: "manager-employee-id",
};
const managerEmployee = {
  _id: "manager-employee-id",
  userId: "manager-test-user-id",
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
      findOne(query) {
        employeeLookups.push(query);
        return queryResult(
          query._id === managerEmployee._id ? managerEmployee : null,
        );
      },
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
      return [{ employee: missingEmployee, missingType: "missing_checkout" }];
    },
    getPreviousBusinessDate: () => "2026-12-01",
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

test("attendance scheduler notifies the employee, managers, and sends the email", async () => {
  notifications.length = 0;
  emails.length = 0;
  employeeLookups.length = 0;
  scopedChecks.length = 0;
  existingNotification = null;

  await checkAttendanceMissing();

  assert.deepEqual(scopedChecks, [{ date: "2026-12-01", filter: undefined }]);
  assert.deepEqual(
    notifications.map(({ userId, type }) => ({ userId, type })),
    [
      { userId: "user-test-id", type: "attendance_missing" },
      { userId: "manager-test-user-id", type: "attendance_missing_manager" },
      { userId: "admin-user-id", type: "attendance_missing_manager" },
    ],
  );
  assert.equal(emails.length, 1);
  assert.equal(emails[0].userId, "user-test-id");
  assert.equal(
    emails[0].message.subject,
    "Test Employee:2026-12-01:missing_checkout",
  );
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

test("attendance scheduler runs on weekdays at 9 in Tokyo time", () => {
  scheduledJobs.length = 0;

  startScheduler();

  const attendanceJob = scheduledJobs.find(
    (job) => job.expression === "0 9 * * 1-5",
  );
  assert.ok(attendanceJob);
  assert.equal(attendanceJob.options.timezone, "Asia/Tokyo");
  assert.equal(
    scheduledJobs.some((job) => job.expression === "*/1 * * * *"),
    false,
  );
});
