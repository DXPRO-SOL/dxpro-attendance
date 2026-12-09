"use strict";

const router = require("express").Router();
const {
  OpenAIUsage,
  OpenAIUsageAlert,
  OpenAIUsageSettings,
  User,
} = require("../models");
const { requireLogin, isAdmin } = require("../middleware/auth");
const { renderPage } = require("../lib/renderPage");
const { escapeHtml } = require("../lib/helpers");
const {
  DEFAULT_SETTINGS,
  startOfJstDay,
  startOfJstMonth,
} = require("../lib/openaiClient");

const money = (value) => `$${Number(value || 0).toFixed(4)}`;
const jstDate = (date) =>
  new Date(date).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" });

router.get("/admin/openai-usage", requireLogin, isAdmin, async (req, res) => {
  const now = new Date();
  const todayStart = startOfJstDay(now);
  const monthStart = startOfJstMonth(now);
  const [settingsDoc, today, month, featureRows, userRows, alerts] =
    await Promise.all([
      OpenAIUsageSettings.findOne({ key: "global" }).lean(),
      OpenAIUsage.aggregate([
        { $match: { createdAt: { $gte: todayStart } } },
        {
          $group: {
            _id: null,
            requests: { $sum: 1 },
            tokens: { $sum: { $add: ["$inputTokens", "$outputTokens"] } },
            cost: { $sum: { $ifNull: ["$estimatedCostUsd", 0] } },
          },
        },
      ]),
      OpenAIUsage.aggregate([
        { $match: { createdAt: { $gte: monthStart } } },
        {
          $group: {
            _id: null,
            requests: { $sum: 1 },
            tokens: { $sum: { $add: ["$inputTokens", "$outputTokens"] } },
            cost: { $sum: { $ifNull: ["$estimatedCostUsd", 0] } },
          },
        },
      ]),
      OpenAIUsage.aggregate([
        { $match: { createdAt: { $gte: todayStart } } },
        {
          $group: {
            _id: "$feature",
            requests: { $sum: 1 },
            tokens: { $sum: { $add: ["$inputTokens", "$outputTokens"] } },
            cost: { $sum: { $ifNull: ["$estimatedCostUsd", 0] } },
          },
        },
        { $sort: { requests: -1 } },
      ]),
      OpenAIUsage.aggregate([
        { $match: { createdAt: { $gte: todayStart }, userId: { $ne: null } } },
        {
          $group: {
            _id: "$userId",
            requests: { $sum: 1 },
            cost: { $sum: { $ifNull: ["$estimatedCostUsd", 0] } },
          },
        },
        { $sort: { requests: -1 } },
        { $limit: 20 },
      ]),
      OpenAIUsageAlert.find().sort({ createdAt: -1 }).limit(20).lean(),
    ]);
  const settings = { ...DEFAULT_SETTINGS, ...(settingsDoc || {}) };
  const users = await User.find({
    _id: { $in: userRows.map((row) => row._id) },
  })
    .select("username")
    .lean();
  const usernames = new Map(
    users.map((user) => [String(user._id), user.username]),
  );
  const totalsToday = today[0] || { requests: 0, tokens: 0, cost: 0 };
  const totalsMonth = month[0] || { requests: 0, tokens: 0, cost: 0 };

  const featureHtml = featureRows
    .map(
      (row) =>
        `<tr><td>${escapeHtml(row._id)}</td><td>${row.requests}</td><td>${row.tokens.toLocaleString("ja-JP")}</td><td>${money(row.cost)}</td></tr>`,
    )
    .join("");
  const userHtml = userRows
    .map(
      (row) =>
        `<tr><td>${escapeHtml(usernames.get(String(row._id)) || "退職・削除済みユーザー")}</td><td>${row.requests}</td><td>${money(row.cost)}</td></tr>`,
    )
    .join("");
  const alertHtml = alerts
    .map(
      (alert) =>
        `<tr><td>${escapeHtml(alert.feature)}</td><td>${alert.requestCount}</td><td>${alert.baselinePerDay.toFixed(1)}</td><td>${escapeHtml(jstDate(alert.createdAt))}</td></tr>`,
    )
    .join("");

  renderPage(
    req,
    res,
    "OpenAI利用状況",
    "OpenAI利用状況",
    `<style>
      .usage-wrap{max-width:1100px;margin:24px auto;padding:0 16px 48px;color:#17212b}
      .usage-wrap h2{font-size:22px;margin:0 0 18px}
      .usage-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:12px;margin:16px 0 24px}
      .usage-stat,.usage-section{background:#fff;border:1px solid #dfe5e8;border-radius:6px;padding:16px}
      .usage-stat span{display:block;color:#59656e;font-size:12px}.usage-stat strong{display:block;font-size:22px;margin-top:6px}
      .usage-section{margin:14px 0}.usage-section h3{font-size:16px;margin:0 0 12px}
      .usage-table{width:100%;border-collapse:collapse;font-size:13px}.usage-table th,.usage-table td{text-align:left;padding:9px;border-bottom:1px solid #e8edef}
      .usage-table th{color:#53616a;font-weight:600}.usage-form{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:12px;align-items:end}
      .usage-form label{font-size:12px;color:#53616a}.usage-form input{display:block;width:100%;box-sizing:border-box;padding:9px;border:1px solid #aeb9bf;border-radius:4px;margin-top:5px}
      .usage-form button{padding:10px 14px;border:0;border-radius:4px;background:#156a5c;color:#fff;font-weight:700;cursor:pointer}
      .usage-note{font-size:12px;color:#59656e;margin-top:10px}
      @media(max-width:600px){.usage-table{font-size:12px}.usage-table th,.usage-table td{padding:7px 4px;overflow-wrap:anywhere}}
    </style>
    <main class="usage-wrap">
      <h2>OpenAI API 利用状況</h2>
      <div class="usage-grid">
        <div class="usage-stat"><span>本日の利用料（概算）</span><strong>${money(totalsToday.cost)}</strong></div>
        <div class="usage-stat"><span>本日のリクエスト</span><strong>${totalsToday.requests.toLocaleString("ja-JP")}</strong></div>
        <div class="usage-stat"><span>本日のトークン</span><strong>${totalsToday.tokens.toLocaleString("ja-JP")}</strong></div>
        <div class="usage-stat"><span>今月の利用料（概算）</span><strong>${money(totalsMonth.cost)}</strong></div>
        <div class="usage-stat"><span>今月のリクエスト</span><strong>${totalsMonth.requests.toLocaleString("ja-JP")}</strong></div>
      </div>
      <section class="usage-section">
        <h3>利用上限</h3>
        <form class="usage-form" method="post" action="/admin/openai-usage/settings">
          <label>社員ごとの日次リクエスト上限（0で無制限）<input type="number" min="0" max="1000000" name="dailyUserRequestLimit" value="${settings.dailyUserRequestLimit}" required></label>
          <label>機能ごとの日次リクエスト上限（0で無制限）<input type="number" min="0" max="1000000" name="dailyFeatureRequestLimit" value="${settings.dailyFeatureRequestLimit}" required></label>
          <label>月間予算 USD（0で無制限）<input type="number" min="0" max="100000000" step="0.01" name="monthlyCostLimitUsd" value="${settings.monthlyCostLimitUsd}" required></label>
          <label>急増判定倍率（過去7日平均）<input type="number" min="1" max="100" step="0.5" name="anomalyMultiplier" value="${settings.anomalyMultiplier}" required></label>
          <button type="submit">設定を保存</button>
        </form>
        <p class="usage-note">単価が未登録のモデルは利用回数・トークン数のみ記録し、費用に加算しません。費用は登録済み単価による概算です。</p>
      </section>
      <section class="usage-section"><h3>本日の機能別利用</h3><table class="usage-table"><thead><tr><th>機能</th><th>回数</th><th>トークン</th><th>費用</th></tr></thead><tbody>${featureHtml || '<tr><td colspan="4">利用記録はありません</td></tr>'}</tbody></table></section>
      <section class="usage-section"><h3>本日の社員別利用</h3><table class="usage-table"><thead><tr><th>社員</th><th>回数</th><th>費用</th></tr></thead><tbody>${userHtml || '<tr><td colspan="3">利用記録はありません</td></tr>'}</tbody></table></section>
      <section class="usage-section"><h3>利用急増アラート</h3><table class="usage-table"><thead><tr><th>機能</th><th>本日</th><th>7日平均</th><th>検知日時</th></tr></thead><tbody>${alertHtml || '<tr><td colspan="4">アラートはありません</td></tr>'}</tbody></table></section>
    </main>`,
  );
});

router.post(
  "/admin/openai-usage/settings",
  requireLogin,
  isAdmin,
  async (req, res) => {
    const fields = [
      "dailyUserRequestLimit",
      "dailyFeatureRequestLimit",
      "monthlyCostLimitUsd",
      "anomalyMultiplier",
    ];
    const values = Object.fromEntries(
      fields.map((field) => [field, Number(req.body[field])]),
    );
    if (
      fields.some(
        (field) => !Number.isFinite(values[field]) || values[field] < 0,
      ) ||
      !Number.isInteger(values.dailyUserRequestLimit) ||
      !Number.isInteger(values.dailyFeatureRequestLimit) ||
      values.dailyUserRequestLimit > 1000000 ||
      values.dailyFeatureRequestLimit > 1000000 ||
      values.monthlyCostLimitUsd > 100000000 ||
      values.anomalyMultiplier < 1 ||
      values.anomalyMultiplier > 100
    ) {
      return res.status(400).send("設定値が範囲外です");
    }
    await OpenAIUsageSettings.findOneAndUpdate(
      { key: "global" },
      {
        $set: {
          ...values,
          updatedBy: req.session.userId,
          updatedAt: new Date(),
        },
      },
      {
        upsert: true,
        new: true,
        runValidators: true,
        setDefaultsOnInsert: true,
      },
    );
    return res.redirect("/admin/openai-usage");
  },
);

module.exports = router;
