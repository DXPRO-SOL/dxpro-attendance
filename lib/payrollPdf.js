"use strict";

const moment = require("moment-timezone");
const pdf = require("html-pdf");

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeFilePart(value) {
  return (
    String(value || "")
      .normalize("NFKC")
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_")
      .replace(/_+/g, "_")
      .replace(/^_+|_+$/g, "")
      .replace(/^\.+/, "")
      .replace(/[. ]+$/, "") || "unknown"
  );
}

function getPayrollMonth(run) {
  return run?.periodFrom
    ? moment(run.periodFrom).tz("Asia/Tokyo").format("YYYY-MM")
    : "unknown-period";
}

function buildPayrollPdfFilename(slip) {
  const employee = slip.employeeId || {};
  const identifier = employee.employeeId || employee._id || "employee";
  const name = employee.name || "employee";
  return `payslip_${safeFilePart(identifier)}_${safeFilePart(name)}_${getPayrollMonth(slip.runId)}.pdf`;
}

function buildPayrollPdfDownloadFilename(slip) {
  const employee = slip.employeeId || {};
  const name = employee.name || "—";
  const month = slip.runId?.periodFrom
    ? moment(slip.runId.periodFrom).tz("Asia/Tokyo").format("YYYY年M月分")
    : "—";
  return `payslip_${safeFilePart(name)}_${safeFilePart(month)}.pdf`;
}

function buildPayrollZipFilename(periodFrom, department) {
  const month = getPayrollMonth({ periodFrom });
  const departmentPart = department
    ? safeFilePart(department)
    : "all-departments";
  return `payroll-payslips_${month}_${departmentPart}.zip`;
}

function buildPayrollPdfHtml(slip) {
  const details = slip.details || {};
  const employee = slip.employeeId || {};
  const month = slip.runId?.periodFrom
    ? moment(slip.runId.periodFrom).tz("Asia/Tokyo").format("YYYY年M月分")
    : "—";
  const name = escapeHtml(employee.name || "—");
  const money = (value) => (Number(value) || 0).toLocaleString();
  const hours = (value) => (Number(value) || 0).toFixed(1);
  const rows = (label, value) =>
    `<tr><td>${label}</td><td style="text-align:right">¥${money(value)}</td></tr>`;

  return `<!DOCTYPE html><html><head>
<meta charset="UTF-8">
<style>
body{font-family:'Hiragino Sans','Arial',sans-serif;font-size:13px;color:#333;margin:32px}
h1{font-size:18px;text-align:center;margin-bottom:4px}
.sub{text-align:center;color:#666;margin-bottom:20px;font-size:12px}
table{width:100%;border-collapse:collapse}
th{background:#1e3a5f;color:#fff;padding:7px 12px;text-align:left;font-size:12px}
td{padding:7px 12px;border-bottom:1px solid #e2e8f0;font-size:12px}
.total-row td{font-weight:700;font-size:14px;border-top:2px solid #1e3a5f}
.net-row td{font-weight:800;font-size:15px;color:#1e3a5f;border-top:2px solid #1e3a5f}
</style>
</head><body>
<h1>給与明細書</h1>
<div class="sub">${escapeHtml(month)} | ${name} 様</div>
<table>
  <tr><th colspan="2">【支給】</th></tr>
  ${rows("基本給", details.baseSalary)}
  ${rows("役職手当", details.positionAllowance)}
  ${rows("住宅手当", details.housingAllowance)}
  ${rows("家族手当", details.familyAllowance)}
  ${rows("通勤手当（非課税）", details.commuteAllowance)}
  ${rows("残業手当", details.overtimePay)}
  ${rows("深夜手当", details.nightPay)}
  ${rows("休日手当", details.holidayPay)}
  ${rows("その他手当計", details.otherAllowancesTotal)}
  <tr class="total-row"><td>課税支給額</td><td style="text-align:right">¥${money(details.taxableGross)}</td></tr>
  <tr class="total-row"><td><strong>総支給額</strong></td><td style="text-align:right"><strong>¥${money(slip.gross)}</strong></td></tr>
  <tr><th colspan="2">【控除】</th></tr>
  ${rows("健康保険料", details.healthInsurance)}
  ${rows("介護保険料", details.nursingInsurance)}
  ${rows("厚生年金", details.pensionInsurance)}
  ${rows("雇用保険料", details.employmentInsurance)}
  ${rows("源泉所得税", details.incomeTax)}
  ${rows("欠勤控除", details.absentDeduction)}
  <tr class="total-row"><td><strong>控除合計</strong></td><td style="text-align:right"><strong>¥${money(slip.deductions)}</strong></td></tr>
  <tr class="net-row"><td>💰 差引支給額</td><td style="text-align:right">¥${money(slip.net)}</td></tr>
  <tr><th colspan="2">【勤怠】</th></tr>
  <tr><td>出勤日数</td><td style="text-align:right">${Number(details.workDays) || 0} 日</td></tr>
  <tr><td>欠勤日数</td><td style="text-align:right">${Number(details.absentDays) || 0} 日</td></tr>
  <tr><td>残業時間</td><td style="text-align:right">${hours(details.overtimeHours)} 時間</td></tr>
  <tr><td>深夜時間</td><td style="text-align:right">${hours(details.nightHours)} 時間</td></tr>
  <tr><td>休日労働時間</td><td style="text-align:right">${hours(details.holidayHours)} 時間</td></tr>
</table>
</body></html>`;
}

function createPayrollPdfBuffer(slip) {
  return new Promise((resolve, reject) => {
    pdf
      .create(buildPayrollPdfHtml(slip), {
        format: "A4",
        border: "10mm",
        timeout: 60000,
      })
      .toBuffer((error, buffer) => {
        if (error) reject(error);
        else resolve(buffer);
      });
  });
}

module.exports = {
  buildPayrollPdfHtml,
  buildPayrollPdfFilename,
  buildPayrollPdfDownloadFilename,
  buildPayrollZipFilename,
  createPayrollPdfBuffer,
};
