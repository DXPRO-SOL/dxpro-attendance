"use strict";

const mongoose = require("mongoose");

function toCommentDocument(report, comment) {
  return {
    _id: comment._id || new mongoose.Types.ObjectId(),
    reportId: report._id,
    authorId: comment.authorId || null,
    authorName: comment.authorName || "",
    text: comment.text || "",
    mentions: comment.mentions || [],
    attachments: comment.attachments || [],
    editedAt: comment.editedAt,
    at: comment.at || report.createdAt || new Date(),
    reactions: comment.reactions || [],
    createdAt: comment.at || report.createdAt || new Date(),
    updatedAt: comment.editedAt || comment.at || report.createdAt || new Date(),
  };
}

async function migrateDailyReportComments({
  dailyReportCollection,
  commentCollection,
  dryRun = true,
}) {
  const cursor = dailyReportCollection.find(
    { comments: { $exists: true, $ne: [] } },
    { projection: { _id: 1, createdAt: 1, comments: 1 } },
  );
  let reportsScanned = 0;
  let commentsScanned = 0;
  let reportsCleared = 0;

  for await (const report of cursor) {
    const comments = report.comments || [];
    if (!comments.length) continue;

    const operations = comments.map((comment) => {
      const document = toCommentDocument(report, comment);
      return {
        updateOne: {
          filter: { _id: document._id },
          update: { $setOnInsert: document },
          upsert: true,
        },
      };
    });

    reportsScanned += 1;
    commentsScanned += comments.length;

    if (dryRun) continue;

    await commentCollection.bulkWrite(operations, { ordered: true });
    const result = await dailyReportCollection.updateOne(
      { _id: report._id, comments },
      { $set: { comments: [] } },
    );
    reportsCleared += result.modifiedCount || 0;
  }

  return { reportsScanned, commentsScanned, reportsCleared, dryRun };
}

module.exports = { migrateDailyReportComments, toCommentDocument };
