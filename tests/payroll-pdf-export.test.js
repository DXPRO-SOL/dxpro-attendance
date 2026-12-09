"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  buildPayrollPdfHtml,
  buildPayrollPdfFilename,
  buildPayrollPdfDownloadFilename,
  buildPayrollZipFilename,
} = require("../lib/payrollPdf");
const { createPayrollPdfExportService } = require("../lib/payrollPdfExport");
const { requireLogin, isAdmin } = require("../middleware/auth");
const payrollAdminRouter = require("../routes/payroll_admin");

function queryResult(value) {
  return {
    select() {
      return this;
    },
    populate() {
      return this;
    },
    sort() {
      return this;
    },
    lean: async () => value,
  };
}

async function waitForStatus(service, jobId, userId) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const status = service.getStatus(jobId, userId);
    if (status.status === "completed" || status.status === "failed")
      return status;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Payroll PDF export job did not finish in time");
}

test("payroll PDF output escapes employee names and builds safe archive names", () => {
  const slip = {
    employeeId: { _id: "employee-id", employeeId: "EMP-1", name: "<script>" },
    runId: { periodFrom: new Date("2026-11-30T15:00:00.000Z") },
    details: { baseSalary: 300000, overtimeHours: 1.5 },
    gross: 300000,
    deductions: 50000,
    net: 250000,
  };

  const html = buildPayrollPdfHtml(slip);
  assert.match(html, /2026年12月分/);
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /<script>/);
  assert.equal(
    buildPayrollPdfFilename(slip),
    "payslip_EMP-1_script_2026-12.pdf",
  );
  assert.equal(
    buildPayrollPdfDownloadFilename(slip),
    "payslip_script_2026年12月分.pdf",
  );
  assert.equal(
    buildPayrollZipFilename(
      new Date("2026-11-30T15:00:00.000Z"),
      "Finance/Payroll",
    ),
    "payroll-payslips_2026-12_Finance_Payroll.zip",
  );
});

test("payroll PDF export queues a department-filtered ZIP and restricts job access", async (t) => {
  const tempDirectory = fs.mkdtempSync(
    path.join(os.tmpdir(), "payroll-export-test-"),
  );
  t.after(() => fs.rmSync(tempDirectory, { recursive: true, force: true }));

  const employees = [
    {
      _id: "employee-1",
      department: "Sales",
      employeeId: "S-1",
      name: "Sales One",
    },
    {
      _id: "employee-2",
      department: "Engineering",
      employeeId: "E-1",
      name: "Engineer One",
    },
  ];
  const slips = employees.map((employee) => ({
    _id: `slip-${employee._id}`,
    runId: { _id: "run-1", periodFrom: new Date("2026-11-30T15:00:00.000Z") },
    employeeId: employee,
    details: { baseSalary: 100000 },
    gross: 100000,
    deductions: 10000,
    net: 90000,
  }));
  const queries = [];
  const notifications = [];
  const service = createPayrollPdfExportService({
    tempDirectory,
    createPdfBuffer: async (slip) =>
      Buffer.from(`pdf:${slip.employeeId.employeeId}`),
    notify: async (notification) => notifications.push(notification),
    modelSet: {
      Employee: {
        find(filter) {
          queries.push(filter);
          return queryResult(
            employees
              .filter(
                (employee) =>
                  !filter.department ||
                  employee.department === filter.department,
              )
              .map(({ _id }) => ({ _id })),
          );
        },
      },
      PayrollSlip: {
        find(filter) {
          const ids = new Set(filter.employeeId.$in);
          return queryResult(
            slips.filter(
              (slip) =>
                String(slip.runId._id) === String(filter.runId) &&
                ids.has(slip.employeeId._id),
            ),
          );
        },
      },
    },
  });

  const jobId = service.start({
    runId: "run-1",
    periodFrom: new Date("2026-11-30T15:00:00.000Z"),
    department: "Sales",
    userId: "admin-1",
  });
  const status = await waitForStatus(service, jobId, "admin-1");

  assert.equal(status.status, "completed");
  assert.equal(status.progress, 100);
  assert.equal(status.processed, 1);
  assert.equal(status.total, 1);
  assert.deepEqual(queries, [{ department: "Sales" }]);
  assert.equal(service.getStatus(jobId, "admin-2"), null);
  assert.equal(service.getDownload(jobId, "admin-2"), null);
  assert.match(status.downloadUrl, new RegExp(jobId));
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].userId, "admin-1");
  assert.ok(
    fs.statSync(service.getDownload(jobId, "admin-1").filePath).size > 0,
  );
});

test("bulk PDF export endpoints require login and administrator access", () => {
  const expectedRoutes = [
    ["post", "/admin/payroll/pdf-export"],
    ["get", "/admin/payroll/pdf-export/:jobId"],
    ["get", "/admin/payroll/pdf-export/:jobId/download"],
  ];

  for (const [method, routePath] of expectedRoutes) {
    const layer = payrollAdminRouter.stack.find(
      (entry) => entry.route?.path === routePath && entry.route.methods[method],
    );
    assert.ok(layer, `${method.toUpperCase()} ${routePath} is registered`);
    assert.equal(layer.route.stack[0].handle, requireLogin);
    assert.equal(layer.route.stack[1].handle, isAdmin);
  }
});

test("payroll PDF renderer produces a PDF buffer", async () => {
  const { createPayrollPdfBuffer } = require("../lib/payrollPdf");
  const buffer = await createPayrollPdfBuffer({
    employeeId: { name: "PDF Test" },
    runId: { periodFrom: new Date("2026-11-30T15:00:00.000Z") },
    details: {},
  });
  assert.equal(buffer.subarray(0, 4).toString(), "%PDF");
});
