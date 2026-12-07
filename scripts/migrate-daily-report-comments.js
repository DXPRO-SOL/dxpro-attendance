"use strict";

require("dotenv").config();

const mongoose = require("../config/db");
const { DailyReport, DailyReportComment } = require("../models");
const {
  migrateDailyReportComments,
} = require("../lib/dailyReportCommentMigration");

async function main() {
  const dryRun = !process.argv.includes("--apply");
  await mongoose.connection.asPromise();
  if (!dryRun) await DailyReportComment.createIndexes();

  const result = await migrateDailyReportComments({
    dailyReportCollection: DailyReport.collection,
    commentCollection: DailyReportComment.collection,
    dryRun,
  });

  console.log(
    `${dryRun ? "DRY RUN" : "MIGRATED"}: ${result.commentsScanned} comments in ${result.reportsScanned} reports; ${result.reportsCleared} reports cleared.`,
  );
  if (dryRun) {
    console.log("No data was changed. Rerun with --apply to migrate comments.");
  }
}

main()
  .catch((error) => {
    console.error("Daily report comment migration failed:", error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await mongoose.disconnect();
  });
