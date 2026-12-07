"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  migrateDailyReportComments,
} = require("../lib/dailyReportCommentMigration");

function makeDailyReportCollection(reports) {
  return {
    find() {
      return {
        async *[Symbol.asyncIterator]() {
          for (const report of reports) {
            if (report.comments?.length) yield report;
          }
        },
      };
    },
    async updateOne(filter, update) {
      const report = reports.find((entry) => entry._id === filter._id);
      if (!report || report.comments !== filter.comments) {
        return { modifiedCount: 0 };
      }
      report.comments = update.$set.comments;
      return { modifiedCount: 1 };
    },
  };
}

test("migration dry-run reports legacy comments without writing", async () => {
  const report = { _id: "report-1", comments: [{ _id: "comment-1" }] };
  let bulkWriteCount = 0;
  let updateCount = 0;

  const result = await migrateDailyReportComments({
    dailyReportCollection: {
      ...makeDailyReportCollection([report]),
      async updateOne() {
        updateCount += 1;
      },
    },
    commentCollection: {
      async bulkWrite() {
        bulkWriteCount += 1;
      },
    },
  });

  assert.deepEqual(result, {
    reportsScanned: 1,
    commentsScanned: 1,
    reportsCleared: 0,
    dryRun: true,
  });
  assert.equal(bulkWriteCount, 0);
  assert.equal(updateCount, 0);
  assert.equal(report.comments.length, 1);
});

test("migration preserves comment data and is safe to rerun", async () => {
  const originalComment = {
    _id: "comment-1",
    authorId: "user-1",
    authorName: "投稿者",
    text: "確認しました",
    mentions: ["user-2"],
    attachments: [{ filename: "proof.pdf", originalName: "証跡.pdf" }],
    editedAt: new Date("2026-01-02T03:04:05Z"),
    at: new Date("2026-01-01T03:04:05Z"),
    reactions: [{ emoji: "like", userId: "user-2", userName: "確認者" }],
  };
  const report = {
    _id: "report-1",
    createdAt: new Date("2026-01-01T00:00:00Z"),
    comments: [originalComment],
  };
  const reports = [report];
  const migrated = new Map();
  const dailyReportCollection = makeDailyReportCollection(reports);
  const commentCollection = {
    async bulkWrite(operations) {
      for (const operation of operations) {
        const { filter, update } = operation.updateOne;
        if (!migrated.has(filter._id)) {
          migrated.set(filter._id, update.$setOnInsert);
        }
      }
    },
  };

  const firstRun = await migrateDailyReportComments({
    dailyReportCollection,
    commentCollection,
    dryRun: false,
  });
  const secondRun = await migrateDailyReportComments({
    dailyReportCollection,
    commentCollection,
    dryRun: false,
  });

  assert.equal(firstRun.reportsCleared, 1);
  assert.equal(firstRun.commentsScanned, 1);
  assert.equal(secondRun.commentsScanned, 0);
  assert.equal(migrated.size, 1);
  assert.deepEqual(migrated.get("comment-1"), {
    _id: "comment-1",
    reportId: "report-1",
    authorId: "user-1",
    authorName: "投稿者",
    text: "確認しました",
    mentions: ["user-2"],
    attachments: [{ filename: "proof.pdf", originalName: "証跡.pdf" }],
    editedAt: originalComment.editedAt,
    at: originalComment.at,
    reactions: originalComment.reactions,
    createdAt: originalComment.at,
    updatedAt: originalComment.editedAt,
  });
  assert.deepEqual(report.comments, []);
});
