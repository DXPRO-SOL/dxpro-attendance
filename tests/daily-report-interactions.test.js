"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const router = require("../routes/hr");
const { EMOJI_CATEGORIES } = require("../lib/chatEmojiCategories");
const {
  DailyReport,
  DailyReportComment,
  Employee,
  Stamp,
  User,
} = require("../models");

test("daily reports no longer embed comments", () => {
  assert.equal(DailyReport.schema.path("comments"), undefined);
  assert.equal(
    DailyReportComment.schema.path("reportId").options.required,
    true,
  );
  assert.equal(
    DailyReport.schema.path("reactions").schema.path("stampUrl").instance,
    "String",
  );
  assert.equal(
    DailyReportComment.schema.path("reactions").schema.path("stampId").instance,
    "ObjectId",
  );
});

function getRouteHandler(path) {
  const layer = router.stack.find((entry) => entry.route?.path === path);
  assert.ok(layer, `route not found: ${path}`);
  return layer.route.stack.at(-1).handle;
}

async function withModelStubs(stubs, run) {
  const originals = stubs.map(([model, method]) => [
    model,
    method,
    model[method],
  ]);
  stubs.forEach(([model, method, implementation]) => {
    model[method] = implementation;
  });
  try {
    await run();
  } finally {
    originals.forEach(([model, method, original]) => {
      model[method] = original;
    });
  }
}

function makeJsonResponse() {
  return {
    body: null,
    json(body) {
      this.body = body;
      return this;
    },
  };
}

function makeReactionStubs(report) {
  return [
    [User, "findById", async () => ({ _id: "user-1", username: "tester" })],
    [Employee, "findOne", async () => null],
    [DailyReport, "findById", async () => report],
    [
      DailyReport,
      "findByIdAndUpdate",
      async (_id, update) => {
        if (update.$push?.reactions)
          report.reactions.push(update.$push.reactions);
        if (update.$pull?.reactions) {
          const target = update.$pull.reactions;
          report.reactions = report.reactions.filter(
            (reaction) =>
              (target.stampId
                ? String(reaction.stampId) !== String(target.stampId)
                : reaction.emoji !== target.emoji) ||
              String(reaction.userId) !== String(target.userId),
          );
        }
        return report;
      },
    ],
  ];
}

test("daily report like can be added and toggled off", async () => {
  const report = { _id: "report-1", userId: "user-1", reactions: [] };
  const handler = getRouteHandler("/hr/daily-report/:id/reaction");

  await withModelStubs(makeReactionStubs(report), async () => {
    const request = {
      params: { id: report._id },
      body: { emoji: "like" },
      session: { userId: "user-1" },
    };
    const added = makeJsonResponse();
    await handler(request, added);

    assert.deepEqual(added.body, {
      ok: true,
      reacted: true,
      count: 1,
      names: "tester",
    });

    const removed = makeJsonResponse();
    await handler(request, removed);

    assert.deepEqual(removed.body, {
      ok: true,
      reacted: false,
      count: 0,
      names: "",
    });
  });
});

test("comment like can be added and toggled off", async () => {
  const comment = {
    _id: "comment-1",
    authorId: "user-1",
    reactions: [],
    async save() {},
  };
  const report = { _id: "report-1" };
  const handler = getRouteHandler(
    "/hr/daily-report/:reportId/comment/:commentId/reaction",
  );

  await withModelStubs(
    [
      [User, "findById", async () => ({ _id: "user-1", username: "tester" })],
      [Employee, "findOne", async () => null],
      [DailyReport, "findById", async () => report],
      [DailyReportComment, "findOne", async () => comment],
    ],
    async () => {
      const request = {
        params: { reportId: report._id, commentId: comment._id },
        body: { emoji: "like" },
        session: { userId: "user-1" },
      };
      const added = makeJsonResponse();
      await handler(request, added);

      assert.deepEqual(added.body, {
        ok: true,
        reacted: true,
        count: 1,
        names: "tester",
      });

      const removed = makeJsonResponse();
      await handler(request, removed);

      assert.deepEqual(removed.body, {
        ok: true,
        reacted: false,
        count: 0,
        names: "",
      });
    },
  );
});

test("daily report accepts and toggles chat emoji reactions", async () => {
  const report = { _id: "report-1", userId: "user-1", reactions: [] };
  const handler = getRouteHandler("/hr/daily-report/:id/reaction");
  const emoji = EMOJI_CATEGORIES[0].items.at(-1);

  await withModelStubs(makeReactionStubs(report), async () => {
    const request = {
      params: { id: report._id },
      body: { emoji },
      session: { userId: "user-1" },
    };
    const added = makeJsonResponse();
    await handler(request, added);
    assert.equal(added.body.ok, true);
    assert.equal(added.body.reacted, true);
    assert.equal(added.body.count, 1);
    assert.equal(report.reactions[0].emoji, emoji);

    const removed = makeJsonResponse();
    await handler(request, removed);
    assert.equal(removed.body.reacted, false);
    assert.equal(removed.body.count, 0);
  });
});

test("comment accepts chat emoji reactions and rejects unknown emoji", async () => {
  const comment = {
    _id: "comment-1",
    authorId: "user-1",
    reactions: [],
    async save() {},
  };
  const handler = getRouteHandler(
    "/hr/daily-report/:reportId/comment/:commentId/reaction",
  );
  const emoji = EMOJI_CATEGORIES[0].items[0];

  await withModelStubs(
    [
      [User, "findById", async () => ({ _id: "user-1", username: "tester" })],
      [Employee, "findOne", async () => null],
      [DailyReport, "findById", async () => ({ _id: "report-1" })],
      [DailyReportComment, "findOne", async () => comment],
    ],
    async () => {
      const request = {
        params: { reportId: "report-1", commentId: comment._id },
        body: { emoji },
        session: { userId: "user-1" },
      };
      const added = makeJsonResponse();
      await handler(request, added);
      assert.equal(added.body.ok, true);
      assert.equal(added.body.count, 1);

      const rejected = makeJsonResponse();
      await handler({ ...request, body: { emoji: "🎈" } }, rejected);
      assert.deepEqual(rejected.body, { ok: false });
      assert.equal(comment.reactions.length, 1);
    },
  );
});

test("daily report chat stamp can be added and toggled off", async () => {
  const report = { _id: "report-1", userId: "user-1", reactions: [] };
  const stamp = {
    _id: "stamp-1",
    gridfsId: "file-1",
    name: "Good job",
  };
  const handler = getRouteHandler("/hr/daily-report/:id/reaction");

  await withModelStubs(
    [...makeReactionStubs(report), [Stamp, "findOne", async () => stamp]],
    async () => {
      const request = {
        params: { id: report._id },
        body: { stampId: stamp._id },
        session: { userId: "user-1" },
      };
      const added = makeJsonResponse();
      await handler(request, added);

      assert.equal(added.body.ok, true);
      assert.equal(added.body.stampId, stamp._id);
      assert.equal(added.body.stampUrl, "/api/chat/stamps/file/file-1");
      assert.equal(added.body.stampName, stamp.name);
      assert.equal(added.body.count, 1);
      assert.equal(report.reactions[0].userId, "user-1");

      const removed = makeJsonResponse();
      await handler(request, removed);
      assert.equal(removed.body.reacted, false);
      assert.equal(removed.body.count, 0);
      assert.equal(report.reactions.length, 0);
    },
  );
});

test("daily report rejects another user's personal chat stamp", async () => {
  const report = { _id: "report-1", userId: "user-2", reactions: [] };
  const handler = getRouteHandler("/hr/daily-report/:id/reaction");

  await withModelStubs(
    [
      ...makeReactionStubs(report),
      [
        Stamp,
        "findOne",
        async (filter) => {
          assert.deepEqual(filter.$or, [
            { scope: "team" },
            { scope: "personal", createdBy: "user-1" },
          ]);
          return null;
        },
      ],
    ],
    async () => {
      const response = makeJsonResponse();
      await handler(
        {
          params: { id: report._id },
          body: { stampId: "private-stamp" },
          session: { userId: "user-1" },
        },
        response,
      );

      assert.equal(response.body.ok, false);
      assert.equal(report.reactions.length, 0);
    },
  );
});

test("comment chat stamp can be added and toggled off", async () => {
  const comment = {
    _id: "comment-1",
    authorId: "user-1",
    reactions: [],
    async save() {},
  };
  const stamp = {
    _id: "stamp-1",
    gridfsId: "file-1",
    name: "Good job",
  };
  const handler = getRouteHandler(
    "/hr/daily-report/:reportId/comment/:commentId/reaction",
  );

  await withModelStubs(
    [
      [User, "findById", async () => ({ _id: "user-1", username: "tester" })],
      [Employee, "findOne", async () => null],
      [DailyReport, "findById", async () => ({ _id: "report-1" })],
      [DailyReportComment, "findOne", async () => comment],
      [Stamp, "findOne", async () => stamp],
    ],
    async () => {
      const request = {
        params: { reportId: "report-1", commentId: comment._id },
        body: { stampId: stamp._id },
        session: { userId: "user-1" },
      };
      const added = makeJsonResponse();
      await handler(request, added);
      assert.equal(added.body.ok, true);
      assert.equal(added.body.stampUrl, "/api/chat/stamps/file/file-1");
      assert.equal(added.body.count, 1);

      const removed = makeJsonResponse();
      await handler(request, removed);
      assert.equal(removed.body.reacted, false);
      assert.equal(removed.body.count, 0);
      assert.equal(comment.reactions.length, 0);
    },
  );
});

test("daily report comment stores trimmed text and redirects to the report", async () => {
  const report = { _id: "report-1", userId: "user-1" };
  let createdComment;
  const handler = getRouteHandler("/hr/daily-report/:id/comment");

  await withModelStubs(
    [
      [User, "findById", async () => ({ _id: "user-1", username: "tester" })],
      [Employee, "findOne", async () => null],
      [
        DailyReport,
        "findById",
        () => ({
          select() {
            return this;
          },
          lean: async () => report,
        }),
      ],
      [
        DailyReportComment,
        "create",
        async (comment) => {
          createdComment = comment;
          return comment;
        },
      ],
    ],
    async () => {
      const response = {
        redirectUrl: null,
        redirect(url) {
          this.redirectUrl = url;
        },
      };
      await handler(
        {
          params: { id: report._id },
          body: { text: "  Looks good  " },
          files: [],
          session: { userId: "user-1" },
        },
        response,
      );

      assert.equal(createdComment.reportId, report._id);
      assert.equal(createdComment.text, "Looks good");
      assert.equal(createdComment.authorName, "tester");
      assert.equal(response.redirectUrl, `/hr/daily-report/${report._id}`);
    },
  );
});

test("comment edit updates its independent document", async () => {
  const comment = {
    _id: "comment-1",
    authorId: "user-1",
    attachments: [],
    async save() {},
  };
  const handler = getRouteHandler(
    "/hr/daily-report/:reportId/comment/:commentId/edit",
  );

  await withModelStubs(
    [[DailyReportComment, "findOne", async () => comment]],
    async () => {
      const response = makeJsonResponse();
      await handler(
        {
          params: { reportId: "report-1", commentId: comment._id },
          body: { text: "  Updated  " },
          files: [],
          session: { userId: "user-1" },
        },
        response,
      );

      assert.equal(comment.text, "Updated");
      assert.ok(comment.editedAt instanceof Date);
      assert.equal(response.body.ok, true);
    },
  );
});

test("comment delete removes its independent document", async () => {
  const comment = {
    _id: "comment-1",
    authorId: "user-1",
    async deleteOne() {
      this.deleted = true;
    },
  };
  const handler = getRouteHandler(
    "/hr/daily-report/:reportId/comment/:commentId/delete",
  );

  await withModelStubs(
    [[DailyReportComment, "findOne", async () => comment]],
    async () => {
      const response = {
        redirectUrl: null,
        redirect(url) {
          this.redirectUrl = url;
        },
      };
      await handler(
        {
          params: { reportId: "report-1", commentId: comment._id },
          session: { userId: "user-1" },
        },
        response,
      );

      assert.equal(comment.deleted, true);
      assert.equal(response.redirectUrl, "/hr/daily-report/report-1");
    },
  );
});
