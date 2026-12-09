"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { AuditLog } = require("../models");
const auditLogModule = require("../lib/auditLog");
const renderPageModule = require("../lib/renderPage");

const originalRenderPage = renderPageModule.renderPage;
renderPageModule.renderPage = (_req, res, _title, _mainTitle, content) =>
  res.send(content);
const router = require("../routes/auditlog");
renderPageModule.renderPage = originalRenderPage;

function getRouteHandler(path) {
  const route = router.stack.find((layer) => layer.route?.path === path);
  assert.ok(route, `Route ${path} should exist`);
  return route.route.stack.at(-1).handle;
}

test("audit log schema accepts and labels two-factor authentication actions", () => {
  const actionValues = AuditLog.schema.path("action").enumValues;

  assert.ok(actionValues.includes("login_2fa_sent"));
  assert.ok(actionValues.includes("login_2fa_failed"));
});

test("audit log target-model filter is applied and preserved in export and pagination links", async (t) => {
  const originalFind = AuditLog.find;
  const originalCountDocuments = AuditLog.countDocuments;
  let appliedFilter;
  let html = "";

  AuditLog.find = (filter) => {
    appliedFilter = filter;
    return {
      sort() {
        return this;
      },
      skip() {
        return this;
      },
      limit() {
        return this;
      },
      lean: async () => [
        {
          createdAt: new Date("2026-12-01T00:00:00Z"),
          userId: null,
          action: "update",
          category: "admin",
          detail: "updated",
          ipAddress: "127.0.0.1",
          result: "success",
        },
      ],
    };
  };
  AuditLog.countDocuments = async () => 51;
  t.after(() => {
    AuditLog.find = originalFind;
    AuditLog.countDocuments = originalCountDocuments;
  });

  await getRouteHandler("/admin/audit-log")(
    {
      session: { lang: "ja", employee: null },
      query: { targetModel: "Employee.*", page: "2" },
      path: "/admin/audit-log",
    },
    {
      send(content) {
        html = content;
      },
    },
  );

  assert.equal(appliedFilter.targetModel.$regex, "Employee\\.\\*");
  assert.match(html, /name="targetModel" value="Employee\.\*"/);
  assert.match(html, /対象モデル/);
  assert.match(html, /option value="login_2fa_sent"/);
  assert.match(html, /option value="login_2fa_failed"/);
  assert.match(html, /export\.csv\?targetModel=Employee/);
  assert.match(html, /audit-log\?targetModel=Employee.*&page=1/);
});

test("audit log CSV export applies the target-model filter", async (t) => {
  const originalFind = AuditLog.find;
  const originalWriteAuditLog = auditLogModule.writeAuditLog;
  let appliedFilter;
  let exportEvent;
  let csv = "";

  AuditLog.find = (filter) => {
    appliedFilter = filter;
    return {
      sort() {
        return this;
      },
      limit() {
        return this;
      },
      lean: async () => [],
    };
  };
  auditLogModule.writeAuditLog = async (_req, event) => {
    exportEvent = event;
  };
  t.after(() => {
    AuditLog.find = originalFind;
    auditLogModule.writeAuditLog = originalWriteAuditLog;
  });

  await getRouteHandler("/admin/audit-log/export.csv")(
    {
      session: {},
      query: { targetModel: "Employee" },
      headers: {},
    },
    {
      setHeader() {},
      send(content) {
        csv = content;
      },
    },
  );

  assert.deepEqual(appliedFilter.targetModel, {
    $regex: "Employee",
    $options: "i",
  });
  assert.equal(exportEvent.targetModel, "AuditLog");
  assert.match(csv, /対象モデル/);
});

test("audit log writer assigns target models for auth and attendance categories", async (t) => {
  const originalCreate = AuditLog.create;
  const recordedLogs = [];
  AuditLog.create = async (entry) => recordedLogs.push(entry);
  t.after(() => {
    AuditLog.create = originalCreate;
  });

  await auditLogModule.writeAuditLog(
    { headers: {}, session: { userId: "user-1", username: "test-user" } },
    { action: "login", category: "auth" },
  );
  await auditLogModule.writeAuditLog(
    { headers: {}, session: { userId: "user-1", username: "test-user" } },
    { action: "checkin_failed", category: "attendance" },
  );

  assert.deepEqual(
    recordedLogs.map((entry) => entry.targetModel),
    ["User", "Attendance"],
  );
});
