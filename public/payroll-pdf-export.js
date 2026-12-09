"use strict";

document.addEventListener("DOMContentLoaded", () => {
  const form = document.getElementById("pm-export-form");
  if (!form) return;

  const button = document.getElementById("pm-export-submit");
  const status = document.getElementById("pm-export-status");
  const message = document.getElementById("pm-export-message");
  const progress = document.getElementById("pm-export-progress");
  const download = document.getElementById("pm-export-download");
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    button.disabled = true;
    download.hidden = true;
    status.hidden = false;
    message.textContent = "ZIP生成を開始しています…";
    progress.value = 0;

    try {
      const response = await fetch(form.action, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(Object.fromEntries(new FormData(form))),
      });
      const started = await response.json();
      if (!response.ok)
        throw new Error(started.error || "ZIP生成を開始できませんでした");

      while (true) {
        await sleep(1000);
        const statusResponse = await fetch(
          `/admin/payroll/pdf-export/${encodeURIComponent(started.jobId)}`,
        );
        const job = await statusResponse.json();
        if (!statusResponse.ok)
          throw new Error(job.error || "進捗を取得できませんでした");

        progress.value = job.progress;
        message.textContent =
          job.status === "queued"
            ? "順番待ち中…"
            : `PDF生成中 ${job.processed} / ${job.total} 件 (${job.progress}%)`;

        if (job.status === "completed") {
          message.textContent = "ZIPの準備ができました";
          download.href = job.downloadUrl;
          download.hidden = false;
          button.disabled = false;
          break;
        }
        if (job.status === "failed")
          throw new Error(job.error || "ZIP生成に失敗しました");
      }
    } catch (error) {
      message.textContent = error.message;
      button.disabled = false;
    }
  });
});
