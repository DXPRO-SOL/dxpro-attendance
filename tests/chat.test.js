const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const { linkifyUrls } = require("../public/chat-text");
const { canReadChatFile, filterRoomReaders } = require("../lib/chatHelpers");
const chatRouter = require("../routes/chat");
const { ChatMessage, ChatRoom } = require("../models");

const fileDownloadHandler = chatRouter.stack
  .find((layer) => layer.route?.path === "/api/chat/files/:fileId")
  .route.stack.at(-1).handle;

async function requestFileDownload(message, userId, isRoomMember) {
  const originalFindOne = ChatMessage.findOne;
  const originalRoomExists = ChatRoom.exists;
  const response = {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    send(body) {
      this.body = body;
      return this;
    },
  };

  ChatMessage.findOne = () => ({
    select() {
      return this;
    },
    lean: async () => message,
  });
  ChatRoom.exists = async () => (isRoomMember ? { _id: message.roomId } : null);
  try {
    await fileDownloadHandler(
      {
        params: { fileId: "64b64c64e2b9c821c6f3a5b1" },
        session: { userId },
        headers: {},
      },
      response,
    );
    return response;
  } finally {
    ChatMessage.findOne = originalFindOne;
    ChatRoom.exists = originalRoomExists;
  }
}

test("linkifyUrls links HTTP(S) URLs and leaves trailing punctuation outside", () => {
  const html = linkifyUrls(
    "See https://example.com/a?x=1&amp;y=2, and http://example.jp.",
  );

  assert.equal(
    html,
    'See <a href="https://example.com/a?x=1&amp;y=2" target="_blank" rel="noopener noreferrer">https://example.com/a?x=1&amp;y=2</a>, and <a href="http://example.jp" target="_blank" rel="noopener noreferrer">http://example.jp</a>.',
  );
});

test("linkifyUrls preserves escaped markup and does not link unsafe schemes", () => {
  const html = linkifyUrls(
    '<span class="sc-mention">@山田</span> javascript:alert(1) &lt;script&gt; https://safe.example',
  );

  assert.ok(html.includes('<span class="sc-mention">@山田</span>'));
  assert.ok(html.includes("javascript:alert(1)"));
  assert.ok(!html.includes('href="javascript:'));
  assert.ok(html.includes("&lt;script&gt;"));
  assert.ok(html.includes('href="https://safe.example"'));
});

test("chat text helper exposes linkifyUrls to browser scripts", () => {
  const source = fs.readFileSync(
    require.resolve("../public/chat-text"),
    "utf8",
  );
  const browserContext = {};

  vm.runInNewContext(source, browserContext);

  assert.equal(typeof browserContext.ChatText.linkifyUrls, "function");
  assert.ok(
    browserContext.ChatText.linkifyUrls("https://example.com").includes(
      'href="https://example.com"',
    ),
  );
});

test("canReadChatFile allows only DM participants", () => {
  const message = { fromUserId: "sender", toUserId: "recipient" };

  assert.equal(canReadChatFile(message, "sender", false), true);
  assert.equal(canReadChatFile(message, "recipient", false), true);
  assert.equal(canReadChatFile(message, "stranger", false), false);
});

test("canReadChatFile requires room membership for group attachments", () => {
  const message = {
    fromUserId: "sender",
    toUserId: "recipient",
    roomId: "room-1",
  };

  assert.equal(canReadChatFile(message, "member", true), true);
  assert.equal(canReadChatFile(message, "stranger", false), false);
});

test("file download route rejects users outside a DM", async () => {
  const response = await requestFileDownload(
    { fromUserId: "sender", toUserId: "recipient", roomId: null },
    "stranger",
    false,
  );

  assert.equal(response.statusCode, 403);
  assert.equal(response.body, "Forbidden");
});

test("file download route rejects users outside a group", async () => {
  const response = await requestFileDownload(
    { fromUserId: "sender", roomId: "room-1" },
    "stranger",
    false,
  );

  assert.equal(response.statusCode, 403);
  assert.equal(response.body, "Forbidden");
});

test("filterRoomReaders excludes the sender and users outside the room", () => {
  const senderRead = { userId: "sender", readAt: new Date("2026-01-01") };
  const memberRead = { userId: "member", readAt: new Date("2026-01-02") };
  const outsiderRead = { userId: "outsider", readAt: new Date("2026-01-03") };

  assert.deepEqual(
    filterRoomReaders(
      [senderRead, memberRead, outsiderRead],
      ["sender", "member"],
      "sender",
    ),
    [memberRead],
  );
});
