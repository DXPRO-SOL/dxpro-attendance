"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  checkDailyReportMissing,
  findMissingDailyReportEmployees,
  getJstDayRange,
} = require("../lib/notificationScheduler");

function queryResult(value) {
  return {
    select() {
      return this;
    },
    lean: async () => value,
  };
}

test("daily report reminder uses the JST calendar day", () => {
  const { start, end } = getJstDayRange(new Date("2026-12-04T02:00:00.000Z"));
  assert.equal(start.toISOString(), "2026-12-03T15:00:00.000Z");
  assert.equal(end.toISOString(), "2026-12-04T15:00:00.000Z");
});

test("missing daily report employees exclude users who submitted", () => {
  const missing = findMissingDailyReportEmployees(
    [{ userId: "user-1" }, { userId: "user-2" }, { userId: null }],
    ["user-1"],
  );
  assert.deepEqual(
    missing.map((employee) => employee.userId),
    ["user-2"],
  );
});

test("daily report reminder notifies and emails only employees without a report", async () => {
  const notifications = [];
  const emails = [];
  const employees = [
    { userId: "submitted-user", name: "Submitted", department: "Sales" },
    { userId: "missing-user", name: "Missing", department: "Sales" },
  ];
  const reports = [{ userId: "submitted-user" }];

  const result = await checkDailyReportMissing({
    employeeModel: {
      find(filter) {
        assert.deepEqual(filter, {
          isActive: { $ne: false },
          userId: { $exists: true, $ne: null },
        });
        return queryResult(employees);
      },
    },
    reportModel: {
      find(filter) {
        assert.equal(
          filter.reportDate.$gte.toISOString(),
          "2026-12-03T15:00:00.000Z",
        );
        assert.equal(
          filter.reportDate.$lt.toISOString(),
          "2026-12-04T15:00:00.000Z",
        );
        return queryResult(reports);
      },
    },
    notify: async (notification) => notifications.push(notification),
    sendEmail: async (userId, email) => emails.push({ userId, email }),
    now: new Date("2026-12-04T02:00:00.000Z"),
  });

  assert.deepEqual(result, { date: "2026-12-04", missingCount: 1 });
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].userId, "missing-user");
  assert.equal(notifications[0].type, "daily_report_reminder");
  assert.equal(notifications[0].link, "/hr/daily-report/new");
  assert.equal(emails.length, 1);
  assert.equal(emails[0].userId, "missing-user");
  assert.match(emails[0].email.subject, /2026-12-04/);
});
