const test = require("node:test");
const assert = require("node:assert/strict");

const {
  OpenAIUsageLimitError,
  estimateCostUsd,
  isUsageSpike,
  wrapOpenAIClient,
} = require("../lib/openaiClient");

function fakeStore({
  userRequests = 0,
  featureRequests = 0,
  monthlyCostUsd = 0,
} = {}) {
  const records = [];
  return {
    records,
    async getSettings() {
      return {
        dailyUserRequestLimit: 1,
        dailyFeatureRequestLimit: 10,
        monthlyCostLimitUsd: 5,
      };
    },
    async getCounts() {
      return { userRequests, featureRequests, monthlyCostUsd };
    },
    async recordUsage(record) {
      records.push(record);
    },
  };
}

test("usage limits stop requests before they reach OpenAI", async () => {
  let upstreamCalls = 0;
  const store = fakeStore({ userRequests: 1 });
  const client = wrapOpenAIClient(
    {
      chat: {
        completions: {
          async create() {
            upstreamCalls++;
          },
        },
      },
    },
    { userId: "user-1", feature: "chatbot", store },
  );

  await assert.rejects(
    client.chat.completions.create({ model: "gpt-4o-mini" }),
    OpenAIUsageLimitError,
  );
  assert.equal(upstreamCalls, 0);
  assert.equal(store.records.length, 0);
});

test("atomic quota reservation can reject a concurrent request before OpenAI", async () => {
  let upstreamCalls = 0;
  const store = fakeStore();
  store.reserveRequest = async () => {
    throw new OpenAIUsageLimitError("本日のAI利用上限に達しました。");
  };
  const client = wrapOpenAIClient(
    {
      chat: {
        completions: {
          async create() {
            upstreamCalls++;
          },
        },
      },
    },
    { userId: "user-1", feature: "chatbot", store },
  );

  await assert.rejects(
    client.chat.completions.create({ model: "gpt-4o-mini" }),
    OpenAIUsageLimitError,
  );
  assert.equal(upstreamCalls, 0);
});

test("successful completions record token counts and estimated cost without prompts", async () => {
  const store = fakeStore();
  const client = wrapOpenAIClient(
    {
      chat: {
        completions: {
          async create() {
            return { usage: { prompt_tokens: 1000, completion_tokens: 500 } };
          },
        },
      },
    },
    { userId: "user-1", feature: "chatbot", store },
  );

  await client.chat.completions.create({
    model: "gpt-4o-mini",
    messages: [{ role: "user", content: "private prompt" }],
  });

  assert.equal(store.records.length, 1);
  assert.equal(store.records[0].inputTokens, 1000);
  assert.equal(store.records[0].outputTokens, 500);
  assert.equal(store.records[0].estimatedCostUsd, 0.00045);
  assert.equal("messages" in store.records[0], false);
});

test("unknown model pricing stays unestimated instead of reporting a false cost", () => {
  assert.equal(estimateCostUsd("vendor/model-x", 1000, 1000), null);
});

test("streamed completions request and record final token usage", async () => {
  const store = fakeStore();
  let requestOptions;
  const client = wrapOpenAIClient(
    {
      chat: {
        completions: {
          async create(params) {
            requestOptions = params;
            return (async function* () {
              yield { choices: [{ delta: { content: "ok" } }] };
              yield {
                choices: [{ delta: {} }],
                usage: { prompt_tokens: 200, completion_tokens: 40 },
              };
            })();
          },
        },
      },
    },
    { userId: "user-1", feature: "daily_report_chat", store },
  );

  const chunks = [];
  for await (const chunk of await client.chat.completions.create({
    model: "gpt-4o-mini",
    stream: true,
  })) {
    chunks.push(chunk);
  }

  assert.equal(requestOptions.stream_options.include_usage, true);
  assert.equal(chunks.length, 2);
  assert.equal(store.records[0].inputTokens, 200);
  assert.equal(store.records[0].outputTokens, 40);
});

test("Whisper cost uses supplied duration and spikes require a meaningful baseline", () => {
  assert.equal(estimateCostUsd("whisper-1", 0, 0, 120), 0.012);
  assert.equal(estimateCostUsd("whisper-1", 0, 0), null);
  assert.equal(isUsageSpike(10, 0, 3), false);
  assert.equal(isUsageSpike(11, 0, 3), true);
  assert.equal(isUsageSpike(31, 10, 3), true);
});
