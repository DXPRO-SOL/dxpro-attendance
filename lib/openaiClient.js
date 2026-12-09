"use strict";

const DEFAULT_SETTINGS = {
  dailyUserRequestLimit: 100,
  dailyFeatureRequestLimit: 1000,
  monthlyCostLimitUsd: 100,
  anomalyMultiplier: 3,
};

const MODEL_PRICES_PER_MILLION_TOKENS = {
  "gpt-4o-mini": { input: 0.15, output: 0.6 },
  "gpt-4o": { input: 2.5, output: 10 },
};

class OpenAIUsageLimitError extends Error {
  constructor(message) {
    super(message);
    this.name = "OpenAIUsageLimitError";
    this.code = "OPENAI_USAGE_LIMIT";
  }
}

function estimateCostUsd(
  model,
  inputTokens = 0,
  outputTokens = 0,
  audioDurationSeconds = null,
) {
  const normalizedModel = String(model || "")
    .split("/")
    .pop();
  if (normalizedModel === "whisper-1") {
    const duration = Number(audioDurationSeconds);
    return Number.isFinite(duration) && duration > 0
      ? (duration / 60) * 0.006
      : null;
  }
  const prices = MODEL_PRICES_PER_MILLION_TOKENS[normalizedModel];
  if (!prices) return null;
  return (
    (Number(inputTokens || 0) * prices.input +
      Number(outputTokens || 0) * prices.output) /
    1_000_000
  );
}

function startOfJstDay(date) {
  const jst = new Date(date.getTime() + 9 * 60 * 60 * 1000);
  return new Date(
    Date.UTC(jst.getUTCFullYear(), jst.getUTCMonth(), jst.getUTCDate()) -
      9 * 60 * 60 * 1000,
  );
}

function startOfJstMonth(date) {
  const jst = new Date(date.getTime() + 9 * 60 * 60 * 1000);
  return new Date(
    Date.UTC(jst.getUTCFullYear(), jst.getUTCMonth(), 1) - 9 * 60 * 60 * 1000,
  );
}

function isUsageSpike(todayRequests, averagePerDay, multiplier) {
  return todayRequests > Math.max(10, averagePerDay * multiplier);
}

function getUsageStore() {
  const {
    OpenAIUsage,
    OpenAIUsageCounter,
    OpenAIUsageSettings,
    OpenAIUsageAlert,
    User,
  } = require("../models");
  const { sendMail } = require("../config/mailer");

  return {
    async getSettings() {
      const settings = await OpenAIUsageSettings.findOne({
        key: "global",
      }).lean();
      return { ...DEFAULT_SETTINGS, ...(settings || {}) };
    },
    async getCounts({ userId, feature, dayStart, monthStart }) {
      const dayQuery = { createdAt: { $gte: dayStart } };
      const [userRequests, featureRequests, month] = await Promise.all([
        userId
          ? OpenAIUsage.countDocuments({ ...dayQuery, userId })
          : Promise.resolve(0),
        OpenAIUsage.countDocuments({ ...dayQuery, feature }),
        OpenAIUsage.aggregate([
          { $match: { createdAt: { $gte: monthStart } } },
          {
            $group: {
              _id: null,
              cost: { $sum: { $ifNull: ["$estimatedCostUsd", 0] } },
            },
          },
        ]),
      ]);
      return {
        userRequests,
        featureRequests,
        monthlyCostUsd: month[0]?.cost || 0,
      };
    },
    async reserveRequest({ userId, feature, dayStart, settings }) {
      const dateKey = dayStart.toISOString().slice(0, 10);
      const scopes = [];
      if (userId && settings.dailyUserRequestLimit > 0) {
        scopes.push({
          key: `${dateKey}:user:${userId}`,
          limit: settings.dailyUserRequestLimit,
          query: { userId, createdAt: { $gte: dayStart } },
          message: "本日のAI利用上限に達しました。",
        });
      }
      if (settings.dailyFeatureRequestLimit > 0) {
        scopes.push({
          key: `${dateKey}:feature:${feature}`,
          limit: settings.dailyFeatureRequestLimit,
          query: { feature, createdAt: { $gte: dayStart } },
          message: "このAI機能は本日の利用上限に達しました。",
        });
      }

      const reserved = [];
      try {
        for (const scope of scopes) {
          const baseline = await OpenAIUsage.countDocuments(scope.query);
          try {
            await OpenAIUsageCounter.updateOne(
              { scopeKey: scope.key },
              {
                $setOnInsert: {
                  requestCount: baseline,
                  expiresAt: new Date(dayStart.getTime() + 90 * 86400000),
                },
              },
              { upsert: true },
            );
          } catch (error) {
            if (error.code !== 11000) throw error;
          }
          const counter = await OpenAIUsageCounter.findOneAndUpdate(
            { scopeKey: scope.key, requestCount: { $lt: scope.limit } },
            { $inc: { requestCount: 1 } },
            { new: true },
          );
          if (!counter) throw new OpenAIUsageLimitError(scope.message);
          reserved.push(scope.key);
        }
      } catch (error) {
        await Promise.all(
          reserved.map((scopeKey) =>
            OpenAIUsageCounter.updateOne(
              { scopeKey },
              { $inc: { requestCount: -1 } },
            ),
          ),
        );
        throw error;
      }
    },
    async recordUsage(record) {
      return OpenAIUsage.create(record);
    },
    async checkAnomaly({ feature, settings, createdAt }) {
      const dayStart = startOfJstDay(createdAt);
      const previousWeekStart = new Date(dayStart.getTime() - 7 * 86400000);
      const [todayRequests, previousWeek] = await Promise.all([
        OpenAIUsage.countDocuments({ feature, createdAt: { $gte: dayStart } }),
        OpenAIUsage.countDocuments({
          feature,
          createdAt: { $gte: previousWeekStart, $lt: dayStart },
        }),
      ]);
      const averagePerDay = previousWeek / 7;
      if (
        !isUsageSpike(
          todayRequests,
          averagePerDay,
          settings.anomalyMultiplier || DEFAULT_SETTINGS.anomalyMultiplier,
        )
      ) {
        return;
      }

      const alertKey = `${dayStart.toISOString()}:${feature}`;
      try {
        await OpenAIUsageAlert.create({
          alertKey,
          feature,
          requestCount: todayRequests,
          baselinePerDay: averagePerDay,
        });
      } catch (error) {
        if (error.code === 11000) return;
        throw error;
      }

      const admins = await User.find({ isAdmin: true, email: { $ne: "" } })
        .select("email")
        .lean();
      await Promise.all(
        admins.map(({ email }) =>
          sendMail({
            to: email,
            subject: "OpenAI API利用の急増を検知しました",
            text:
              `機能: ${feature}\n` +
              `本日のリクエスト数: ${todayRequests}\n` +
              `過去7日間の日平均: ${averagePerDay.toFixed(1)}\n` +
              "管理画面で利用状況をご確認ください。",
          }).catch((error) =>
            console.error("[OpenAIUsage] Alert email failed:", error.message),
          ),
        ),
      );
    },
  };
}

function wrapOpenAIClient(
  client,
  { userId = null, feature, store, now = () => new Date() } = {},
) {
  if (!feature) throw new TypeError("OpenAI feature is required");
  const usageStore = store || getUsageStore();

  async function checkLimits() {
    const time = now();
    const settings = {
      ...DEFAULT_SETTINGS,
      ...(await usageStore.getSettings()),
    };
    const counts = await usageStore.getCounts({
      userId,
      feature,
      dayStart: startOfJstDay(time),
      monthStart: startOfJstMonth(time),
    });

    if (
      settings.dailyUserRequestLimit > 0 &&
      counts.userRequests >= settings.dailyUserRequestLimit
    ) {
      throw new OpenAIUsageLimitError("本日のAI利用上限に達しました。");
    }
    if (
      settings.dailyFeatureRequestLimit > 0 &&
      counts.featureRequests >= settings.dailyFeatureRequestLimit
    ) {
      throw new OpenAIUsageLimitError(
        "このAI機能は本日の利用上限に達しました。",
      );
    }
    if (
      settings.monthlyCostLimitUsd > 0 &&
      counts.monthlyCostUsd >= settings.monthlyCostLimitUsd
    ) {
      throw new OpenAIUsageLimitError("今月のAI利用予算に達しました。");
    }
    if (usageStore.reserveRequest) {
      await usageStore.reserveRequest({
        userId,
        feature,
        dayStart: startOfJstDay(time),
        settings,
      });
    }
    return settings;
  }

  async function saveUsage({
    model,
    usage,
    status,
    error,
    settings,
    audioDurationSeconds,
  }) {
    const inputTokens = Number(
      usage?.prompt_tokens ?? usage?.input_tokens ?? 0,
    );
    const outputTokens = Number(
      usage?.completion_tokens ?? usage?.output_tokens ?? 0,
    );
    try {
      const createdAt = now();
      await usageStore.recordUsage({
        userId,
        feature,
        model: model || "unknown",
        inputTokens,
        outputTokens,
        estimatedCostUsd: estimateCostUsd(
          model,
          inputTokens,
          outputTokens,
          audioDurationSeconds,
        ),
        audioDurationSeconds: audioDurationSeconds || null,
        status,
        errorCode: error?.code || "",
        createdAt,
      });
      if (usageStore.checkAnomaly) {
        await usageStore.checkAnomaly({ feature, settings, createdAt });
      }
    } catch (recordError) {
      console.error(
        "[OpenAIUsage] Failed to record usage:",
        recordError.message,
      );
    }
  }

  async function createCompletion(params) {
    const settings = await checkLimits();
    const model = params.model;
    const requestParams =
      params.stream && params.stream_options?.include_usage !== true
        ? {
            ...params,
            stream_options: { ...params.stream_options, include_usage: true },
          }
        : params;
    if (!params.stream) {
      try {
        const response = await client.chat.completions.create(requestParams);
        await saveUsage({
          model,
          usage: response.usage,
          status: "succeeded",
          settings,
        });
        return response;
      } catch (error) {
        await saveUsage({ model, status: "failed", error, settings });
        throw error;
      }
    }

    let stream;
    try {
      stream = await client.chat.completions.create(requestParams);
    } catch (error) {
      await saveUsage({ model, status: "failed", error, settings });
      throw error;
    }

    return (async function* trackStream() {
      let usage;
      let error;
      try {
        for await (const chunk of stream) {
          if (chunk.usage) usage = chunk.usage;
          yield chunk;
        }
      } catch (streamError) {
        error = streamError;
        throw streamError;
      } finally {
        await saveUsage({
          model,
          usage,
          status: error ? "failed" : "succeeded",
          error,
          settings,
        });
      }
    })();
  }

  const wrapped = Object.create(client);
  wrapped.chat = Object.create(client.chat);
  wrapped.chat.completions = Object.create(client.chat.completions);
  wrapped.chat.completions.create = createCompletion;
  if (client.audio?.transcriptions) {
    wrapped.audio = Object.create(client.audio);
    wrapped.audio.transcriptions = Object.create(client.audio.transcriptions);
    wrapped.audio.transcriptions.create = async (params) => {
      const settings = await checkLimits();
      const { estimatedDurationSeconds, ...requestParams } = params;
      try {
        const result = await client.audio.transcriptions.create(requestParams);
        await saveUsage({
          model: params.model,
          status: "succeeded",
          settings,
          audioDurationSeconds: estimatedDurationSeconds,
        });
        return result;
      } catch (error) {
        await saveUsage({
          model: params.model,
          status: "failed",
          error,
          settings,
          audioDurationSeconds: estimatedDurationSeconds,
        });
        throw error;
      }
    };
  }
  return wrapped;
}

function createOpenAIClient(options = {}) {
  const { default: OpenAI } = require("openai");
  const { userId, feature, store, now, ...clientOptions } = options;
  return wrapOpenAIClient(new OpenAI(clientOptions), {
    userId,
    feature,
    store,
    now,
  });
}

module.exports = {
  DEFAULT_SETTINGS,
  OpenAIUsageLimitError,
  createOpenAIClient,
  estimateCostUsd,
  isUsageSpike,
  startOfJstDay,
  startOfJstMonth,
  wrapOpenAIClient,
};
