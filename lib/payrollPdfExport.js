"use strict";

const archiver = require("archiver");
const { randomUUID } = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const models = require("../models");
const { createNotification } = require("../routes/notifications");
const { getContextModels, runWithDemoModels } = require("./asyncModels");
const {
  buildPayrollPdfFilename,
  buildPayrollZipFilename,
  createPayrollPdfBuffer,
} = require("./payrollPdf");

const JOB_TTL_MS = 60 * 60 * 1000;

function createPayrollPdfExportService({
  modelSet = models,
  createPdfBuffer = createPayrollPdfBuffer,
  notify = createNotification,
  createArchive = archiver,
  tempDirectory = os.tmpdir(),
} = {}) {
  const jobs = new Map();
  const queue = [];
  let isProcessing = false;

  function removeJobFiles(job) {
    if (job.filePath) {
      fs.promises.unlink(job.filePath).catch(() => {});
      job.filePath = null;
    }
  }

  function expireJob(job) {
    const timer = setTimeout(() => {
      removeJobFiles(job);
      jobs.delete(job.id);
    }, JOB_TTL_MS);
    timer.unref?.();
  }

  function getJob(jobId, userId) {
    const job = jobs.get(String(jobId));
    if (!job || job.ownerId !== String(userId)) return null;
    return job;
  }

  function getStatus(jobId, userId) {
    const job = getJob(jobId, userId);
    if (!job) return null;
    return {
      jobId: job.id,
      status: job.status,
      progress: job.progress,
      processed: job.processed,
      total: job.total,
      error: job.error,
      downloadUrl:
        job.status === "completed"
          ? `/admin/payroll/pdf-export/${job.id}/download`
          : null,
    };
  }

  function getDownload(jobId, userId) {
    const job = getJob(jobId, userId);
    if (!job || job.status !== "completed" || !job.filePath) return null;
    return { filePath: job.filePath, filename: job.filename };
  }

  async function processJob(job) {
    let archive;
    let output;
    try {
      job.status = "processing";
      const employeeFilter = job.department
        ? { department: job.department }
        : {};
      const employees = await modelSet.Employee.find(employeeFilter)
        .select("_id")
        .lean();
      const employeeIds = employees.map((employee) => employee._id);
      if (!employeeIds.length) throw new Error("指定部署の社員がありません");

      const slips = await modelSet.PayrollSlip.find({
        runId: job.runId,
        employeeId: { $in: employeeIds },
      })
        .populate("employeeId")
        .populate("runId")
        .sort({ createdAt: 1 })
        .lean();
      job.total = slips.length;
      if (!slips.length) throw new Error("対象の給与明細がありません");

      job.filePath = path.join(tempDirectory, `payroll-export-${job.id}.zip`);
      archive = createArchive("zip", { zlib: { level: 6 } });
      output = fs.createWriteStream(job.filePath);
      const archiveClosed = new Promise((resolve, reject) => {
        output.once("close", resolve);
        output.once("error", reject);
        archive.once("error", reject);
      });
      archiveClosed.catch(() => {});
      archive.pipe(output);

      for (let index = 0; index < slips.length; index += 1) {
        const slip = slips[index];
        const buffer = await createPdfBuffer(slip);
        archive.append(buffer, { name: buildPayrollPdfFilename(slip) });
        job.processed = index + 1;
        job.progress = Math.floor((job.processed / job.total) * 100);
      }

      await archive.finalize();
      await archiveClosed;
      job.status = "completed";
      job.progress = 100;
      try {
        await notify({
          userId: job.ownerId,
          type: "system",
          title: "給与明細ZIPの準備ができました",
          body: `${job.monthLabel}の給与明細をダウンロードできます。`,
          link: `/admin/payroll/pdf-export/${job.id}/download`,
          meta: { jobId: job.id, runId: job.runId },
        });
      } catch (error) {
        console.error("[PayrollPdfExport] 完了通知エラー:", error.message);
      }
    } catch (error) {
      console.error("[PayrollPdfExport] ZIP生成エラー:", error.message);
      job.status = "failed";
      job.error =
        error.message.includes("給与明細") || error.message.includes("社員")
          ? error.message
          : "給与明細ZIPの作成に失敗しました";
      try {
        archive?.abort();
        if (output && !output.closed) {
          await new Promise((resolve) => {
            output.once("close", resolve);
            output.destroy();
          });
        }
      } catch {}
      removeJobFiles(job);
    }
    expireJob(job);
  }

  function processQueue() {
    if (isProcessing || queue.length === 0) return;
    isProcessing = true;
    const { job, contextModels } = queue.shift();
    const task = () => processJob(job);
    const execution = contextModels
      ? runWithDemoModels(contextModels, task)
      : task();
    Promise.resolve(execution).finally(() => {
      isProcessing = false;
      processQueue();
    });
  }

  function start({ runId, periodFrom, department = "", userId }) {
    const id = randomUUID();
    const job = {
      id,
      ownerId: String(userId),
      runId: String(runId),
      periodFrom,
      monthLabel: new Date(periodFrom).toLocaleDateString("ja-JP", {
        timeZone: "Asia/Tokyo",
        year: "numeric",
        month: "long",
      }),
      department: String(department || ""),
      filename: buildPayrollZipFilename(periodFrom, department),
      status: "queued",
      progress: 0,
      processed: 0,
      total: 0,
      error: null,
      filePath: null,
    };
    jobs.set(id, job);
    queue.push({ job, contextModels: getContextModels() });
    processQueue();
    return id;
  }

  return { start, getStatus, getDownload };
}

const defaultService = createPayrollPdfExportService();

module.exports = {
  createPayrollPdfExportService,
  startPayrollPdfExport: defaultService.start,
  getPayrollPdfExportStatus: defaultService.getStatus,
  getPayrollPdfExportDownload: defaultService.getDownload,
};
