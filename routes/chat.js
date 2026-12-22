// ==============================
// routes/chat.js - チャット機能 全面改版
// DM・グループチャット・ファイル添付・メッセージ編集・既読表示
// ==============================
"use strict";

const express = require("express");
const router = express.Router();
const multer = require("multer");
const path = require("path");
const fs = require("fs");
const mongoose = require("mongoose");
const { requireLogin } = require("../middleware/auth");
const {
  User,
  Employee,
  ChatMessage,
  ChatRoom,
  CallSummary,
  Stamp,
  Notification,
  GithubLink,
  UserTaskConfig,
} = require("../models");
const { GridFSBucket } = require("mongodb");
const { renderPage } = require("../lib/renderPage");
const { t } = require("../lib/i18n");
const { decrypt } = require("../lib/integrations");

// ─────────────────────────────────────────────────────────────
// GitHub連携ルーム用: 紐づくGitHubアカウントのアクセストークンを取得
// ─────────────────────────────────────────────────────────────
async function getGithubCfgForLink(link) {
  if (!link || !link.createdBy) return null;
  const cfg = await UserTaskConfig.findOne({
    service: "github",
    userId: link.createdBy,
  }).lean();
  if (!cfg) return null;
  return {
    accessToken: cfg.accessToken ? decrypt(cfg.accessToken) : "",
  };
}

const UPLOAD_DIR = path.join(__dirname, "../uploads/chat");
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const chatUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, UPLOAD_DIR),
    filename: (_req, file, cb) =>
      cb(
        null,
        `${Date.now()}-${Math.round(Math.random() * 1e9)}${path.extname(file.originalname)}`,
      ),
  }),
  limits: { fileSize: 20 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    cb(
      null,
      /\.(jpg|jpeg|png|gif|webp|pdf|doc|docx|xls|xlsx|txt|zip|csv|mp4|mov|mp3|webm)$/.test(
        ext,
      ),
    );
  },
});

// ── スタンプ GridFS バケット（遅延初期化）────────────────────────────
let _stampBucket = null;
function getStampBucket() {
  if (!_stampBucket) {
    _stampBucket = new GridFSBucket(mongoose.connection.db, {
      bucketName: "stamps",
    });
  }
  return _stampBucket;
}

const stampMemUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    cb(null, /\.(jpg|jpeg|png|gif|webp)$/.test(ext));
  },
});

const oid = (id) => {
  try {
    return new mongoose.Types.ObjectId(String(id));
  } catch (e) {
    return id;
  }
};

// アバター丸（登録写真があれば画像、なければイニシャル）
function avatarInner(name, photo) {
  if (photo) {
    const safeName = String(name || "").replace(/"/g, "&quot;");
    return `<img src="${photo}" alt="${safeName}">`;
  }
  return String(name || "?").charAt(0).toUpperCase();
}

// アバターをクリック可能にする属性（プロフィールポップオーバー表示用）
function avatarClickAttrs(userId) {
  if (!userId) return "";
  return ` data-uid="${userId}" onclick="chatApp.showProfilePopover(event,'${userId}')" style="cursor:pointer"`;
}

function escHtml(s) {
  return String(s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// [stamp:URL:NAME] をインライン <img> に変換（絵文字と同じインライン表示）
// mentionNames が渡された場合は @名前 をハイライト表示する
function renderWithStamps(text, mentionNames) {
  if (!text) return "";
  const names = (mentionNames || [])
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  const parts = text.split(/(\[stamp:[^\]]+\])/g);
  return parts
    .map(function (part) {
      const m = part.match(/^\[stamp:([^:\]]+):([^\]]*)\]$/);
      if (m) {
        const url = m[1];
        const name = m[2];
        return (
          '<img class="sc-inline-stamp" src="' +
          escHtml(url) +
          '" alt="' +
          escHtml(name || "スタンプ") +
          '" title="' +
          escHtml(name || "スタンプ") +
          '" loading="lazy">'
        );
      }
      return escAndMention(part, names);
    })
    .join("");
}

// テキストをエスケープしつつ @名前 のメンション部分をハイライト用<span>で囲む
function escAndMention(text, names) {
  const escaped = escHtml(text);
  if (!names || !names.length) return escaped;
  const pattern = names
    .map((n) => escHtml(n).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|");
  if (!pattern) return escaped;
  const re = new RegExp("@(" + pattern + ")(?![\\w])", "g");
  return escaped.replace(re, function (match, name) {
    return '<span class="sc-mention">@' + name + "</span>";
  });
}

// メンション候補（ユーザーID・表示名）を解決する
// 氏名にスペース（全角含む）が入っている場合、スペース無し表記（@ジョンヘソク等）でも
// マッチできるよう、スペース除去バージョンも候補名として追加する
function expandNameVariants(name) {
  const noSpace = name.replace(/[\s\u3000]/g, "");
  return noSpace && noSpace !== name ? [name, noSpace] : [name];
}

async function resolveMentionCandidates(roomId, toUserId, senderId) {
  if (roomId) {
    const room = await ChatRoom.findById(roomId).select("members").lean();
    if (!room) return [];
    const memberIds = (room.members || []).filter(
      (id) => String(id) !== String(senderId),
    );
    if (!memberIds.length) return [];
    const [employees, users] = await Promise.all([
      Employee.find({ userId: { $in: memberIds } })
        .select("userId name")
        .lean(),
      User.find({ _id: { $in: memberIds } })
        .select("username")
        .lean(),
    ]);
    const empMap = {};
    employees.forEach((e) => (empMap[String(e.userId)] = e.name));
    const userMap = {};
    users.forEach((u) => (userMap[String(u._id)] = u.username));
    const result = [];
    memberIds.forEach((id) => {
      const baseName = empMap[String(id)] || userMap[String(id)] || "";
      if (!baseName) return;
      expandNameVariants(baseName).forEach((n) =>
        result.push({ userId: String(id), name: n }),
      );
    });
    return result;
  }
  if (toUserId) {
    const [emp, user] = await Promise.all([
      Employee.findOne({ userId: toUserId }).select("name").lean(),
      User.findById(toUserId).select("username").lean(),
    ]);
    const baseName = (emp && emp.name) || (user && user.username) || "";
    if (!baseName) return [];
    return expandNameVariants(baseName).map((n) => ({
      userId: String(toUserId),
      name: n,
    }));
  }
  return [];
}

// リアクション／スタンプを押したユーザーIDの一覧から表示名を解決する
async function resolveUserNames(ids) {
  const uniq = [...new Set((ids || []).map((id) => String(id)))];
  if (!uniq.length) return {};
  const [employees, users] = await Promise.all([
    Employee.find({ userId: { $in: uniq } })
      .select("userId name")
      .lean(),
    User.find({ _id: { $in: uniq } })
      .select("username")
      .lean(),
  ]);
  const empMap = {};
  employees.forEach((e) => (empMap[String(e.userId)] = e.name));
  const userMap = {};
  users.forEach((u) => (userMap[String(u._id)] = u.username));
  const result = {};
  uniq.forEach((id) => {
    result[id] = empMap[id] || userMap[id] || "不明なユーザー";
  });
  return result;
}

// 本文から @名前（または @全員）を抽出し、該当ユーザーIDの配列を返す
function extractMentionedUserIds(content, candidates) {
  if (!content || !candidates || !candidates.length) return [];
  const sorted = [...candidates].sort((a, b) => b.name.length - a.name.length);
  const matched = new Set();
  for (const c of sorted) {
    const escapedName = c.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp("@" + escapedName + "(?![\\w])");
    if (re.test(content)) matched.add(c.userId);
  }
  if (/@全員(?![\w])/.test(content)) {
    candidates.forEach((c) => matched.add(c.userId));
  }
  return [...matched];
}

function mimeToType(mime) {
  mime = mime || "";
  if (/^image\//.test(mime)) return "image";
  if (mime === "application/pdf") return "pdf";
  if (/^video\//.test(mime)) return "video";
  return "file";
}

const STATUS_CLS = {
  online: "pip-online",
  break: "pip-break",
  offline: "pip-offline",
};
const STATUS_LABEL = {
  online: "オンライン",
  break: "休憩中",
  offline: "オフライン",
};

// サイドバーデータ構築
async function buildSidebarData(myId) {
  const myOid = oid(myId);
  const [users, employees, recentAgg, unreadDMAgg, rooms] = await Promise.all([
    User.find({ _id: { $ne: myId } })
      .select("username chatStatus lastSeenAt")
      .lean(),
    Employee.find({}).select("userId name department photo").lean(),
    ChatMessage.aggregate([
      {
        $match: {
          $or: [{ fromUserId: myOid }, { toUserId: myOid }],
          roomId: null,
        },
      },
      { $sort: { createdAt: -1 } },
      {
        $addFields: {
          otherId: {
            $cond: [
              { $eq: ["$fromUserId", myOid] },
              "$toUserId",
              "$fromUserId",
            ],
          },
        },
      },
      {
        $group: {
          _id: "$otherId",
          lastAt: { $first: "$createdAt" },
          lastMsg: { $first: "$content" },
        },
      },
      { $sort: { lastAt: -1 } },
      { $limit: 30 },
    ]),
    ChatMessage.aggregate([
      { $match: { toUserId: myOid, read: false, roomId: null } },
      { $group: { _id: "$fromUserId", count: { $sum: 1 } } },
    ]),
    ChatRoom.find({ members: myId }).sort({ lastMessageAt: -1 }).lean(),
  ]);

  const empMap = {};
  employees.forEach((e) => {
    empMap[String(e.userId)] = e;
  });
  const userMap = {};
  users.forEach((u) => {
    userMap[String(u._id)] = { ...u, emp: empMap[String(u._id)] || null };
  });

  const unreadDM = {};
  unreadDMAgg.forEach((u) => {
    unreadDM[String(u._id)] = u.count;
  });

  const recentDMs = recentAgg
    .map((r) => {
      const u = userMap[String(r._id)];
      if (!u) return null;
      return {
        ...u,
        lastAt: r.lastAt,
        lastMsg: r.lastMsg,
        unread: unreadDM[String(r._id)] || 0,
      };
    })
    .filter(Boolean);

  let unreadRoomMap = {};
  if (rooms.length) {
    const roomUnread = await ChatMessage.aggregate([
      {
        $match: {
          roomId: { $in: rooms.map((r) => oid(r._id)) },
          fromUserId: { $ne: myOid },
          deleted: { $ne: true },
        },
      },
      {
        $project: {
          roomId: 1,
          isRead: { $in: [myOid, { $ifNull: ["$readBy.userId", []] }] },
        },
      },
      { $match: { isRead: false } },
      { $group: { _id: "$roomId", count: { $sum: 1 } } },
    ]);
    roomUnread.forEach((r) => {
      unreadRoomMap[String(r._id)] = r.count;
    });
  }

  return {
    allUsers: Object.values(userMap),
    recentDMs,
    roomList: rooms.map((r) => ({
      ...r,
      unread: unreadRoomMap[String(r._id)] || 0,
    })),
  };
}

// ── ページルート ──────────────────────────────────────────────

// エージェントスクリプトのダウンロード
router.get("/chat/agent/download", requireLogin, (req, res) => {
  const fs = require("fs");
  const agentPath = path.join(__dirname, "..", "remote-agent.js");
  if (!fs.existsSync(agentPath)) return res.status(404).send("Not found");
  res.setHeader(
    "Content-Disposition",
    'attachment; filename="remote-agent.js"',
  );
  res.setHeader("Content-Type", "application/javascript");
  res.sendFile(agentPath);
});

// エージェント セットアップページ
router.get("/chat/agent/setup", requireLogin, async (req, res) => {
  const { renderPage } = require("../lib/renderPage");
  const lang = req.session && req.session.lang ? req.session.lang : "ja";
  const myId = req.session.userId;
  const myUser = await require("../models").User.findById(myId).lean();
  const SERVER_URL =
    process.env.RENDER_EXTERNAL_URL ||
    `http://localhost:${process.env.PORT || 10000}`;

  const html = `
<style>
.agent-wizard{max-width:720px;margin:32px auto;padding:0 16px}
.agent-wizard h1{font-size:1.4rem;font-weight:700;margin-bottom:6px}
.agent-wizard .sub{color:#78716c;font-size:.9rem;margin-bottom:28px}
.steps{display:flex;flex-direction:column;gap:20px}
.step{background:#fff;border:1.5px solid #e7e5e0;border-radius:12px;padding:20px 24px}
.step-num{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;background:#1c1917;color:#fff;border-radius:50%;font-weight:700;font-size:.85rem;margin-right:10px;vertical-align:middle}
.step-title{font-weight:700;font-size:1rem;display:inline;vertical-align:middle}
.step-body{margin-top:12px;font-size:.88rem;color:#44403c;line-height:1.7}
.os-tabs{display:flex;gap:8px;margin:12px 0 8px}
.os-tab{padding:5px 14px;border:1.5px solid #e7e5e0;border-radius:20px;cursor:pointer;font-size:.82rem;background:#fff;transition:.15s}
.os-tab.active,.os-tab:hover{background:#1c1917;color:#fff;border-color:#1c1917}
.os-block{display:none}.os-block.active{display:block}
.cmd-box{background:#0f0f0f;color:#fef3c7;border-radius:8px;padding:12px 16px;font-family:monospace;font-size:.83rem;line-height:1.7;position:relative;margin:8px 0}
.cmd-copy{position:absolute;top:8px;right:10px;background:#2a2724;border:none;color:#a8a29e;border-radius:5px;padding:3px 10px;cursor:pointer;font-size:.75rem}
.cmd-copy:hover{background:#44403c;color:#fff}
.note{background:#fefce8;border:1px solid #fde047;border-radius:8px;padding:10px 14px;font-size:.82rem;color:#713f12;margin:10px 0}
.success-check{color:#22c55e;font-size:1.1rem;margin-right:6px}
.agent-status{padding:12px 16px;border-radius:8px;font-size:.88rem;margin-top:8px;display:flex;align-items:center;gap:10px}
.agent-status.checking{background:#f0f9ff;color:#0369a1;border:1px solid #bae6fd}
.agent-status.connected{background:#f0fdf4;color:#166534;border:1px solid #bbf7d0}
.agent-status.disconnected{background:#fef2f2;color:#991b1b;border:1px solid #fecaca}
</style>

<div class="agent-wizard">
  <h1>🖥 遠隔操作エージェント セットアップ</h1>
  <p class="sub">このPCを遠隔操作してもらうには、以下の手順を実行してください。一度だけ設定すれば以後は自動起動できます。</p>

  <div id="agent-live-status" class="agent-status checking">
    <span>⏳</span> エージェントの接続状態を確認中...
  </div>

  <div class="steps">
    <!-- STEP 1 -->
    <div class="step">
      <span class="step-num">1</span>
      <span class="step-title">Node.js がインストールされているか確認</span>
      <div class="step-body">
        <div class="os-tabs">
          <button class="os-tab active" onclick="switchOS('win',this)">Windows</button>
          <button class="os-tab" onclick="switchOS('mac',this)">macOS</button>
        </div>
        <div id="os-win" class="os-block active">
          コマンドプロンプト（Win+R → <code>cmd</code>）を開いて実行：
          <div class="cmd-box">node --version<button class="cmd-copy" onclick="copyCmd(this)">コピー</button></div>
          <code>v20.x.x</code> のように表示されればOK。表示されない場合は
          <a href="https://nodejs.org/ja/" target="_blank" style="color:#1d4ed8">nodejs.org</a> からインストールしてください。
        </div>
        <div id="os-mac" class="os-block">
          ターミナルを開いて実行：
          <div class="cmd-box">node --version<button class="cmd-copy" onclick="copyCmd(this)">コピー</button></div>
          表示されない場合は <a href="https://nodejs.org/ja/" target="_blank" style="color:#1d4ed8">nodejs.org</a> からインストール。
        </div>
      </div>
    </div>

    <!-- STEP 2 -->
    <div class="step">
      <span class="step-num">2</span>
      <span class="step-title">エージェントをダウンロード</span>
      <div class="step-body">
        <a href="/chat/agent/download" download="remote-agent.js"
           style="display:inline-flex;align-items:center;gap:8px;padding:10px 20px;background:#1c1917;color:#fff;border-radius:8px;text-decoration:none;font-weight:600;font-size:.9rem">
          ⬇️ remote-agent.js をダウンロード
        </a>
        <p style="margin-top:10px;color:#78716c">ダウンロードしたファイルを <code>デスクトップ</code> や <code>C:\\nokori\\</code> など好きな場所に置いてください。</p>
      </div>
    </div>

    <!-- STEP 3 -->
    <div class="step">
      <span class="step-num">3</span>
      <span class="step-title">エージェントを起動</span>
      <div class="step-body">
        <div class="os-tabs">
          <button class="os-tab active" onclick="switchOS2('win',this)">Windows</button>
          <button class="os-tab" onclick="switchOS2('mac',this)">macOS</button>
        </div>
        <div id="os2-win" class="os-block active">
          コマンドプロンプトで実行（ファイルを置いた場所に移動してから）：
          <div class="cmd-box" id="win-cmd">node remote-agent.js ${myId} ${SERVER_URL}<button class="cmd-copy" onclick="copyCmd(this)">コピー</button></div>
          <div class="note">⚠️ コマンドプロンプトは <strong>起動したまま</strong> にしてください。閉じると操作できなくなります。</div>
        </div>
        <div id="os2-mac" class="os-block">
          ターミナルで実行：
          <div class="cmd-box" id="mac-cmd">node remote-agent.js ${myId} ${SERVER_URL}<button class="cmd-copy" onclick="copyCmd(this)">コピー</button></div>
          <div class="note">⚠️ macOS は初回のみアクセシビリティ許可が必要です（下記 STEP 4 参照）</div>
        </div>
      </div>
    </div>

    <!-- STEP 4 macOS only -->
    <div class="step" id="mac-only-step" style="display:none">
      <span class="step-num">4</span>
      <span class="step-title">【macOSのみ】アクセシビリティ許可</span>
      <div class="step-body">
        <ol style="padding-left:20px;line-height:2">
          <li>Apple メニュー → <strong>システム設定</strong></li>
          <li><strong>プライバシーとセキュリティ</strong> → <strong>アクセシビリティ</strong></li>
          <li><strong>ターミナル</strong>（または使っているターミナルアプリ）を追加してトグルをONに</li>
          <li>エージェントを再起動</li>
        </ol>
      </div>
    </div>

    <!-- STEP 自動起動 -->
    <div class="step">
      <span class="step-num" style="background:#7c3aed">★</span>
      <span class="step-title">【推奨】PC起動時に自動起動する設定</span>
      <div class="step-body">
        <div class="os-tabs">
          <button class="os-tab active" onclick="switchOS3('win',this)">Windows</button>
          <button class="os-tab" onclick="switchOS3('mac',this)">macOS</button>
        </div>
        <div id="os3-win" class="os-block active">
          <p>以下の内容で <code>nokori-agent.bat</code> というファイルを作り、<strong>スタートアップフォルダ</strong> に置く：</p>
          <div class="cmd-box">@echo off
node C:\\path\\to\\remote-agent.js ${myId} ${SERVER_URL}<button class="cmd-copy" onclick="copyCmd(this)">コピー</button></div>
          <p>スタートアップフォルダを開く：Win+R → <code>shell:startup</code></p>
        </div>
        <div id="os3-mac" class="os-block">
          <p>ターミナルで一度だけ実行：</p>
          <div class="cmd-box">bash install-agent.sh ${myId} ${SERVER_URL}<button class="cmd-copy" onclick="copyCmd(this)">コピー</button></div>
          <p>これ以降、Macを起動するたびに自動でエージェントが起動します。</p>
        </div>
      </div>
    </div>
  </div>

  <div style="margin-top:24px;padding:16px;background:#f0fdf4;border:1px solid #bbf7d0;border-radius:10px;font-size:.88rem;color:#166534">
    ✅ エージェントが起動すると「<strong>✔ 登録完了！遠隔操作が使えます。</strong>」と表示されます。<br>
    その後、チャットの通話画面で相手が遠隔操作ボタンを押すと操作できるようになります。
  </div>
</div>

<script>
function switchOS(os, btn) {
  document.querySelectorAll('#os-win, #os-mac').forEach(e => e.classList.remove('active'));
  document.getElementById('os-' + os).classList.add('active');
  btn.closest('.os-tabs').querySelectorAll('.os-tab').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');
  if (os === 'mac') document.getElementById('mac-only-step').style.display = '';
  else document.getElementById('mac-only-step').style.display = 'none';
}
function switchOS2(os, btn) {
  document.querySelectorAll('#os2-win, #os2-mac').forEach(e => e.classList.remove('active'));
  document.getElementById('os2-' + os).classList.add('active');
  btn.closest('.os-tabs').querySelectorAll('.os-tab').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');
}
function switchOS3(os, btn) {
  document.querySelectorAll('#os3-win, #os3-mac').forEach(e => e.classList.remove('active'));
  document.getElementById('os3-' + os).classList.add('active');
  btn.closest('.os-tabs').querySelectorAll('.os-tab').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');
}
function copyCmd(btn) {
  const text = btn.parentElement.childNodes[0].textContent.trim();
  navigator.clipboard && navigator.clipboard.writeText(text);
  const orig = btn.textContent; btn.textContent = 'コピー済み ✔';
  setTimeout(() => btn.textContent = orig, 2000);
}
// エージェント接続状態チェック
const statusEl = document.getElementById('agent-live-status');
const socket = window.parent && window.parent._nokoriSocket ? window.parent._nokoriSocket : null;
// SocketIOでエージェント状態をポーリング
fetch('/api/chat/agent-status')
  .then(r => r.json())
  .then(d => {
    if (d.connected) {
      statusEl.className = 'agent-status connected';
      statusEl.innerHTML = '<span>✅</span> エージェントは接続済みです。遠隔操作の準備ができています！';
    } else {
      statusEl.className = 'agent-status disconnected';
      statusEl.innerHTML = '<span>❌</span> エージェント未接続 — 上の手順に従って起動してください。';
    }
  }).catch(() => {
    statusEl.className = 'agent-status disconnected';
    statusEl.innerHTML = '<span>❌</span> 状態を取得できませんでした。';
  });
</script>
`;
  return renderPage(req, res, {
    title: t("chat_page.remote_setup_title", lang),
    body: html,
  });
});

router.get("/chat", requireLogin, async (req, res) => {
  try {
    const myId = req.session.userId;
    const myOid = oid(myId);

    // 最後に使った会話を探して自動リダイレクト（Slack/Teams方式）
    const [lastDM, lastRoom] = await Promise.all([
      ChatMessage.findOne({
        $or: [{ fromUserId: myOid }, { toUserId: myOid }],
        roomId: null,
      })
        .sort({ createdAt: -1 })
        .lean(),
      ChatRoom.findOne({ members: myId }).sort({ lastMessageAt: -1 }).lean(),
    ]);

    // DM と グループ の最新をそれぞれ比較して直近のほうへ飛ばす
    const dmTime = lastDM ? new Date(lastDM.createdAt).getTime() : 0;
    const roomTime = lastRoom ? new Date(lastRoom.lastMessageAt).getTime() : 0;

    if (dmTime === 0 && roomTime === 0) {
      // 会話がない場合のみホーム画面を表示
      const [[cu, myEmp], sideData] = await Promise.all([
        Promise.all([
          User.findById(myId).select("chatStatus").lean(),
          Employee.findOne({ userId: myId }).select("name photo").lean(),
        ]),
        buildSidebarData(myId),
      ]);
      const myName = myEmp ? myEmp.name : req.session.username;
      return renderPage(
        req,
        res,
        "チャット",
        "チャット",
        buildPage({
          mode: "home",
          myId: String(myId),
          myName,
          myInitial: (myName || "?").charAt(0).toUpperCase(),
          myPhoto: myEmp ? myEmp.photo || "" : "",
          myStatus: cu ? cu.chatStatus : "offline",
          ...sideData,
        }),
      );
    }

    if (dmTime >= roomTime && lastDM) {
      // 最後のDM相手を特定してリダイレクト
      const otherId =
        String(lastDM.fromUserId) === String(myId)
          ? lastDM.toUserId
          : lastDM.fromUserId;
      return res.redirect("/chat/dm/" + otherId);
    } else if (lastRoom) {
      return res.redirect("/chat/room/" + lastRoom._id);
    }

    return res.redirect("/chat");
  } catch (e) {
    console.error("[chat/home]", e);
    res.status(500).send("エラー");
  }
});

// ─────────────────────────────────────────────────────────────
// GET /chat/api/profile/:userId - アバタークリック時のプロフィールポップオーバー用
// ─────────────────────────────────────────────────────────────
router.get("/chat/api/profile/:userId", requireLogin, async (req, res) => {
  try {
    const targetId = req.params.userId;
    if (!mongoose.Types.ObjectId.isValid(targetId)) {
      return res.json({ ok: false, error: "不正なユーザーIDです" });
    }
    const [user, emp] = await Promise.all([
      User.findById(targetId).select("username chatStatus email").lean(),
      Employee.findOne({ userId: targetId })
        .select("name department position photo email employeeId")
        .lean(),
    ]);
    if (!user) return res.json({ ok: false, error: "ユーザーが見つかりません" });
    res.json({
      ok: true,
      userId: String(targetId),
      name: (emp && emp.name) || user.username,
      department: (emp && emp.department) || "",
      position: (emp && emp.position) || "",
      photo: (emp && emp.photo) || "",
      email: (emp && emp.email) || user.email || "",
      status: user.chatStatus || "offline",
    });
  } catch (e) {
    console.error("[chat/api/profile]", e);
    res.json({ ok: false, error: "取得に失敗しました" });
  }
});

router.get("/chat/dm/:userId", requireLogin, async (req, res) => {
  try {
    const myId = req.session.userId;
    const targetId = req.params.userId;
    const [targetUser, targetEmp, myEmp, cu, sideData] = await Promise.all([
      User.findById(targetId).select("username chatStatus lastSeenAt").lean(),
      Employee.findOne({ userId: targetId })
        .select("name department position photo")
        .lean(),
      Employee.findOne({ userId: myId }).select("name photo").lean(),
      User.findById(myId).select("chatStatus").lean(),
      buildSidebarData(myId),
    ]);
    if (!targetUser) return res.status(404).send("ユーザーが見つかりません");
    await ChatMessage.updateMany(
      { fromUserId: targetId, toUserId: myId, read: false },
      { $set: { read: true, readAt: new Date() } },
    );
    const messages = (
      await ChatMessage.find({
        $or: [
          { fromUserId: myId, toUserId: targetId },
          { fromUserId: targetId, toUserId: myId },
        ],
        roomId: null,
      })
        .sort({ createdAt: -1 })
        .limit(100)
        .lean()
    ).reverse();
    const hasMore = messages.length === 100;
    const myName = myEmp ? myEmp.name : req.session.username;
    const targetName = targetEmp ? targetEmp.name : targetUser.username;
    renderPage(
      req,
      res,
      `チャット - ${targetName}`,
      "チャット",
      buildPage({
        mode: "dm",
        myId: String(myId),
        myName,
        myInitial: (myName || "?").charAt(0).toUpperCase(),
        myPhoto: myEmp ? myEmp.photo || "" : "",
        myStatus: cu ? cu.chatStatus : "offline",
        targetId: String(targetId),
        targetName,
        targetStatus: targetUser.chatStatus || "offline",
        targetDept: targetEmp ? targetEmp.department || "" : "",
        targetPos: targetEmp ? targetEmp.position || "" : "",
        targetPhoto: targetEmp ? targetEmp.photo || "" : "",
        messages,
        hasMore,
        ...sideData,
      }),
    );
  } catch (e) {
    console.error("[chat/dm]", e);
    res.status(500).send("エラー");
  }
});

router.get("/chat/room/:roomId", requireLogin, async (req, res) => {
  try {
    const myId = req.session.userId;
    const roomId = req.params.roomId;
    const room = await ChatRoom.findOne({ _id: roomId, members: myId }).lean();
    if (!room) return res.status(404).send("ルームが見つかりません");
    await ChatMessage.updateMany(
      {
        roomId: room._id,
        fromUserId: { $ne: myId },
        "readBy.userId": { $ne: myId },
      },
      { $push: { readBy: { userId: myId, readAt: new Date() } } },
    );
    const [messages, myEmp, cu, sideData, memberUsers, memberEmps, githubLinkDoc] =
      await Promise.all([
        ChatMessage.find({ roomId: room._id })
          .sort({ createdAt: -1 })
          .limit(100)
          .lean()
          .then((r) => r.reverse()),
        Employee.findOne({ userId: myId }).select("name photo").lean(),
        User.findById(myId).select("chatStatus").lean(),
        buildSidebarData(myId),
        User.find({ _id: { $in: room.members } })
          .select("username chatStatus")
          .lean(),
        Employee.find({ userId: { $in: room.members } })
          .select("userId name department photo")
          .lean(),
        GithubLink.findOne({ roomId: room._id }).lean().catch(() => null),
      ]);
    const memEmpMap = {};
    memberEmps.forEach((e) => {
      memEmpMap[String(e.userId)] = e;
    });
    const members = memberUsers.map((u) => ({
      ...u,
      emp: memEmpMap[String(u._id)] || null,
    }));
    const myName = myEmp ? myEmp.name : req.session.username;
    const hasMore = messages.length === 100;
    const githubLink = githubLinkDoc
      ? {
          owner: githubLinkDoc.owner,
          repo: githubLinkDoc.repo,
          number: githubLinkDoc.number,
          type: githubLinkDoc.type,
          title: githubLinkDoc.title,
          url: `https://github.com/${githubLinkDoc.owner}/${githubLinkDoc.repo}/issues/${githubLinkDoc.number}`,
          taskUrl: `/tasks/github/${githubLinkDoc.number}`,
        }
      : null;
    renderPage(
      req,
      res,
      `${room.name} - チャット`,
      "チャット",
      buildPage({
        mode: "room",
        myId: String(myId),
        myName,
        myInitial: (myName || "?").charAt(0).toUpperCase(),
        myPhoto: myEmp ? myEmp.photo || "" : "",
        myStatus: cu ? cu.chatStatus : "offline",
        roomId: String(room._id),
        roomName: room.name,
        roomIcon: room.icon || "💬",
        roomDesc: room.description || "",
        isRoomAdmin: room.admins.some((a) => String(a) === String(myId)),
        members,
        messages,
        hasMore,
        githubLink,
        ...sideData,
      }),
    );
  } catch (e) {
    console.error("[chat/room]", e);
    res.status(500).send("エラー");
  }
});

// ── API ────────────────────────────────────────────────────────

// 過去メッセージ追加読み込み API
router.get("/api/chat/messages", requireLogin, async (req, res) => {
  try {
    const { toUserId, roomId, before } = req.query;
    const myId = req.session.userId;
    const filter = {};
    if (before) filter.createdAt = { $lt: new Date(before) };
    if (toUserId) {
      filter.$or = [
        { fromUserId: oid(myId), toUserId: oid(toUserId) },
        { fromUserId: oid(toUserId), toUserId: oid(myId) },
      ];
      filter.roomId = null;
    } else if (roomId) {
      filter.roomId = oid(roomId);
    } else {
      return res.status(400).json({ error: "toUserId か roomId が必要です" });
    }
    const messages = (
      await ChatMessage.find(filter).sort({ createdAt: -1 }).limit(50).lean()
    ).reverse();
    // senderName を付与
    const userIds = [...new Set(messages.map((m) => String(m.fromUserId)))];
    const [emps, users] = await Promise.all([
      Employee.find({ userId: { $in: userIds } })
        .select("userId name")
        .lean(),
      User.find({ _id: { $in: userIds } })
        .select("username")
        .lean(),
    ]);
    const empMap = {};
    emps.forEach((e) => {
      empMap[String(e.userId)] = e.name;
    });
    const userMap = {};
    users.forEach((u) => {
      userMap[String(u._id)] = u.username;
    });
    const reactUserIds = [];
    messages.forEach((m) => {
      (m.reactions || []).forEach((r) => reactUserIds.push(...r.userIds));
      (m.stampReactions || []).forEach((r) => reactUserIds.push(...r.userIds));
    });
    const reactNameMap = await resolveUserNames(reactUserIds);
    const msgsWithName = messages.map((m) => ({
      ...m,
      _id: String(m._id),
      fromUserId: String(m.fromUserId),
      toUserId: m.toUserId ? String(m.toUserId) : null,
      roomId: m.roomId ? String(m.roomId) : null,
      senderName:
        empMap[String(m.fromUserId)] || userMap[String(m.fromUserId)] || "不明",
      reactions: (m.reactions || []).map((r) => ({
        emoji: r.emoji,
        count: r.userIds.length,
        mine: r.userIds.some((id) => String(id) === String(myId)),
        users: r.userIds.map(
          (id) => reactNameMap[String(id)] || "不明なユーザー",
        ),
      })),
      stampReactions: (m.stampReactions || []).map((r) => ({
        stampUrl: r.stampUrl,
        stampName: r.stampName,
        count: r.userIds.length,
        mine: r.userIds.some((id) => String(id) === String(myId)),
        users: r.userIds.map(
          (id) => reactNameMap[String(id)] || "不明なユーザー",
        ),
      })),
    }));
    res.json({
      ok: true,
      messages: msgsWithName,
      hasMore: messages.length === 50,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─────────────────────────────────────────────────────────────
// POST /api/chat/message/:id/send-to-github
// チャットメッセージをGitHub Issue/PRへコメントとして投稿
// （GitHub連携ルーム内のメッセージのみ対象）
// ─────────────────────────────────────────────────────────────
router.post(
  "/api/chat/message/:id/send-to-github",
  requireLogin,
  async (req, res) => {
    try {
      const msg = await ChatMessage.findById(req.params.id).lean();
      if (!msg) return res.status(404).json({ error: "メッセージが見つかりません" });
      if (!msg.roomId)
        return res
          .status(400)
          .json({ error: "グループチャットのメッセージのみ対応しています" });
      const link = await GithubLink.findOne({ roomId: msg.roomId }).lean();
      if (!link)
        return res
          .status(400)
          .json({ error: "このルームはGitHubと連携していません" });
      const cfg = await getGithubCfgForLink(link);
      if (!cfg || !cfg.accessToken)
        return res.status(400).json({
          error:
            "GitHub連携のアクセストークンが見つかりません（連携を開始したユーザーのGitHub設定を確認してください）",
        });
      if (msg.deleted || !msg.content || !msg.content.trim())
        return res.status(400).json({ error: "投稿できる本文がありません" });

      const senderEmp = await Employee.findOne({ userId: msg.fromUserId })
        .select("name")
        .lean()
        .catch(() => null);
      const senderUser = senderEmp
        ? null
        : await User.findById(msg.fromUserId).select("username").lean().catch(() => null);
      const senderName = senderEmp
        ? senderEmp.name
        : senderUser
          ? senderUser.username
          : "NOKORIユーザー";

      const body = `💬 **${senderName}**（NOKORIチャットより）\n\n${msg.content}`;
      const r = await fetch(
        `https://api.github.com/repos/${encodeURIComponent(link.owner)}/${encodeURIComponent(link.repo)}/issues/${link.number}/comments`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${cfg.accessToken}`,
            Accept: "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "dxpro-attendance",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ body }),
        },
      );
      if (!r.ok) {
        const txt = await r.text().catch(() => "");
        return res.status(400).json({
          error: `GitHub API エラー (${r.status}): ${txt.substring(0, 200)}`,
        });
      }
      const comment = await r.json().catch(() => ({}));
      res.json({ ok: true, url: comment.html_url || "" });
    } catch (e) {
      console.error("[chat] send-to-github error:", e);
      res.status(500).json({ error: e.message });
    }
  },
);

// チャット未読件数（トップバーバッジ用）
router.get("/api/chat/unread-count", requireLogin, async (req, res) => {
  try {
    const myOid = oid(req.session.userId);
    const [dmCount, roomCount] = await Promise.all([
      ChatMessage.countDocuments({
        toUserId: myOid,
        read: false,
        roomId: null,
        deleted: { $ne: true },
      }),
      ChatMessage.aggregate([
        {
          $match: {
            fromUserId: { $ne: myOid },
            deleted: { $ne: true },
            roomId: { $ne: null },
          },
        },
        { $match: { "readBy.userId": { $ne: myOid } } },
        {
          $lookup: {
            from: "chatrooms",
            localField: "roomId",
            foreignField: "_id",
            as: "room",
          },
        },
        { $match: { "room.members": myOid } },
        { $count: "n" },
      ]).then((r) => (r[0] ? r[0].n : 0)),
    ]);
    res.json({ count: dmCount + roomCount });
  } catch (e) {
    res.json({ count: 0 });
  }
});

router.get("/api/chat/agent-status", requireLogin, (req, res) => {
  const agentRegistry = global.agentRegistry || {};
  const uid = String(req.session.userId);
  const agent = agentRegistry[uid];
  res.json({ connected: !!agent, platform: agent ? agent.platform : null });
});

router.post("/api/chat/status", requireLogin, async (req, res) => {
  try {
    let body = req.body;
    if (typeof body === "string") {
      try {
        body = JSON.parse(body);
      } catch (_) {
        body = {};
      }
    }
    const { status } = body;
    if (!["online", "offline", "break"].includes(status))
      return res.status(400).json({ error: "無効なステータス" });
    await User.findByIdAndUpdate(req.session.userId, {
      chatStatus: status,
      lastSeenAt: new Date(),
    });
    req.session.chatStatus = status; // セッションにも保存してサイドバーに反映
    global.io &&
      global.io.emit("status_change", {
        userId: String(req.session.userId),
        status,
      });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.post(
  "/api/chat/upload",
  requireLogin,
  chatUpload.array("files", 5),
  (req, res) => {
    try {
      const files = (req.files || []).map((f) => ({
        name: Buffer.from(f.originalname, "latin1").toString("utf8"),
        url: "/uploads/chat/" + f.filename,
        mimeType: f.mimetype,
        size: f.size,
      }));
      res.json({ ok: true, files });
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  },
);

router.post("/api/chat/send", requireLogin, async (req, res) => {
  try {
    const {
      toUserId,
      roomId,
      content,
      replyToId,
      attachments,
      isSticker,
      stickerUrl,
      stickerName,
    } = req.body;
    if (!toUserId && !roomId)
      return res.status(400).json({ error: "toUserId か roomId が必要です" });
    if (
      !(content && content.trim()) &&
      !(attachments && attachments.length) &&
      !isSticker
    )
      return res.status(400).json({ error: "コンテンツが空です" });
    let replyPreview = null;
    if (replyToId) {
      const orig = await ChatMessage.findById(replyToId)
        .select("content")
        .lean();
      if (orig && !orig.deleted)
        replyPreview = (orig.content || "").slice(0, 80);
    }
    const msgData = {
      fromUserId: req.session.userId,
      content: (content && content.trim()) || "",
      replyTo: replyToId || null,
      replyPreview,
      attachments: attachments || [],
      isSticker: !!isSticker,
      stickerUrl: isSticker ? stickerUrl || null : null,
      stickerName: isSticker ? stickerName || null : null,
    };
    if (toUserId) msgData.toUserId = toUserId;
    if (roomId) msgData.roomId = roomId;
    const msg = await ChatMessage.create(msgData);
    const [senderEmp, senderUser] = await Promise.all([
      Employee.findOne({ userId: req.session.userId }).select("name").lean(),
      User.findById(req.session.userId).select("username").lean(),
    ]);
    const senderName = senderEmp
      ? senderEmp.name
      : (senderUser && senderUser.username) || "";

    // @メンションの抽出・通知
    try {
      const mentionCandidates = await resolveMentionCandidates(
        roomId,
        toUserId,
        req.session.userId,
      );
      const mentionedIds = extractMentionedUserIds(
        msgData.content,
        mentionCandidates,
      );
      if (mentionedIds.length) {
        await ChatMessage.findByIdAndUpdate(msg._id, {
          mentions: mentionedIds,
        });
        const link = roomId
          ? `/chat/room/${roomId}`
          : `/chat/${req.session.userId}`;
        await Notification.insertMany(
          mentionedIds.map((uid) => ({
            userId: uid,
            type: "chat_mention",
            title: `${senderName}さんがあなたをメンションしました`,
            body: (msgData.content || "").slice(0, 80),
            link,
            fromUserId: req.session.userId,
            fromName: senderName,
          })),
        );
        if (global.io) {
          mentionedIds.forEach((uid) => {
            global.io.to("u_" + String(uid)).emit("new_notification", {
              type: "chat_mention",
              title: `${senderName}さんがあなたをメンションしました`,
            });
          });
        }
      }
    } catch (mentionErr) {
      console.error("メンション通知エラー:", mentionErr.message);
    }

    const payload = {
      _id: String(msg._id),
      fromUserId: String(req.session.userId),
      toUserId: toUserId ? String(toUserId) : null,
      roomId: roomId ? String(roomId) : null,
      content: msg.content,
      attachments: msg.attachments,
      replyTo: replyToId || null,
      replyPreview,
      createdAt: msg.createdAt,
      reactions: [],
      senderName,
      isSticker: msg.isSticker || false,
      stickerUrl: msg.stickerUrl || null,
      stickerName: msg.stickerName || null,
    };
    if (toUserId && global.io) {
      global.io
        .to("u_" + String(toUserId))
        .to("u_" + String(req.session.userId))
        .emit("new_message", payload);
    }
    if (roomId && global.io) {
      global.io.to("r_" + String(roomId)).emit("new_message", payload);
      await ChatRoom.findByIdAndUpdate(roomId, { lastMessageAt: new Date() });
    }
    res.json({ ok: true, msg: payload });
  } catch (e) {
    console.error("[chat/send]", e);
    res.status(500).json({ error: e.message });
  }
});

router.put("/api/chat/msg/:id", requireLogin, async (req, res) => {
  try {
    const { content } = req.body;
    if (!(content && content.trim()))
      return res.status(400).json({ error: "内容が空です" });
    const msg = await ChatMessage.findById(req.params.id);
    if (!msg) return res.status(404).json({ error: "見つかりません" });
    if (String(msg.fromUserId) !== String(req.session.userId))
      return res.status(403).json({ error: "権限がありません" });
    msg.content = content.trim();
    msg.edited = true;
    msg.editedAt = new Date();
    await msg.save();
    const payload = {
      _id: String(msg._id),
      content: msg.content,
      editedAt: msg.editedAt,
    };
    if (msg.toUserId && global.io)
      global.io
        .to("u_" + String(msg.toUserId))
        .to("u_" + String(msg.fromUserId))
        .emit("msg_edited", payload);
    if (msg.roomId && global.io)
      global.io.to("r_" + String(msg.roomId)).emit("msg_edited", payload);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.delete("/api/chat/msg/:id", requireLogin, async (req, res) => {
  try {
    const msg = await ChatMessage.findById(req.params.id);
    if (!msg) return res.status(404).json({ error: "見つかりません" });
    if (String(msg.fromUserId) !== String(req.session.userId))
      return res.status(403).json({ error: "権限がありません" });
    msg.deleted = true;
    msg.deletedAt = new Date();
    msg.content = "（このメッセージは削除されました）";
    await msg.save();
    const payload = { _id: String(msg._id) };
    if (msg.toUserId && global.io)
      global.io
        .to("u_" + String(msg.toUserId))
        .to("u_" + String(msg.fromUserId))
        .emit("msg_deleted", payload);
    if (msg.roomId && global.io)
      global.io.to("r_" + String(msg.roomId)).emit("msg_deleted", payload);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.post("/api/chat/react", requireLogin, async (req, res) => {
  try {
    const { msgId, emoji } = req.body;
    const msg = await ChatMessage.findById(msgId);
    if (!msg || msg.deleted)
      return res.status(404).json({ error: "見つかりません" });
    const uid = req.session.userId;
    let reaction = msg.reactions.find((r) => r.emoji === emoji);
    if (reaction) {
      const idx = reaction.userIds.findIndex(
        (id) => String(id) === String(uid),
      );
      if (idx >= 0) reaction.userIds.splice(idx, 1);
      else reaction.userIds.push(uid);
      if (reaction.userIds.length === 0)
        msg.reactions = msg.reactions.filter((r) => r.emoji !== emoji);
    } else {
      msg.reactions.push({ emoji, userIds: [uid] });
    }
    await msg.save();
    const allIds = [];
    msg.reactions.forEach((r) => allIds.push(...r.userIds));
    (msg.stampReactions || []).forEach((r) => allIds.push(...r.userIds));
    const nameMap = await resolveUserNames(allIds);
    const reactions = msg.reactions.map((r) => ({
      emoji: r.emoji,
      count: r.userIds.length,
      mine: r.userIds.some((id) => String(id) === String(uid)),
      users: r.userIds.map((id) => nameMap[String(id)] || "不明なユーザー"),
    }));
    const stampReactions = (msg.stampReactions || []).map((r) => ({
      stampUrl: r.stampUrl,
      stampName: r.stampName,
      count: r.userIds.length,
      mine: r.userIds.some((id) => String(id) === String(uid)),
      users: r.userIds.map((id) => nameMap[String(id)] || "不明なユーザー"),
    }));
    const payload = { _id: String(msgId), reactions, stampReactions };
    if (msg.toUserId && global.io)
      global.io
        .to("u_" + String(msg.toUserId))
        .to("u_" + String(msg.fromUserId))
        .emit("msg_reaction", payload);
    if (msg.roomId && global.io)
      global.io.to("r_" + String(msg.roomId)).emit("msg_reaction", payload);
    res.json({ ok: true, reactions, stampReactions });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.post("/api/chat/stamp-react", requireLogin, async (req, res) => {
  try {
    const { msgId, stampUrl, stampName } = req.body;
    if (!msgId || !stampUrl)
      return res.status(400).json({ error: "パラメータ不足" });
    const msg = await ChatMessage.findById(msgId);
    if (!msg || msg.deleted)
      return res.status(404).json({ error: "見つかりません" });
    const uid = req.session.userId;
    if (!msg.stampReactions) msg.stampReactions = [];
    let sr = msg.stampReactions.find((r) => r.stampUrl === stampUrl);
    if (sr) {
      const idx = sr.userIds.findIndex((id) => String(id) === String(uid));
      if (idx >= 0) sr.userIds.splice(idx, 1);
      else sr.userIds.push(uid);
      if (sr.userIds.length === 0)
        msg.stampReactions = msg.stampReactions.filter(
          (r) => r.stampUrl !== stampUrl,
        );
    } else {
      msg.stampReactions.push({
        stampUrl,
        stampName: stampName || "",
        userIds: [uid],
      });
    }
    await msg.save();
    const allIds = [];
    msg.reactions.forEach((r) => allIds.push(...r.userIds));
    msg.stampReactions.forEach((r) => allIds.push(...r.userIds));
    const nameMap = await resolveUserNames(allIds);
    const reactions = msg.reactions.map((r) => ({
      emoji: r.emoji,
      count: r.userIds.length,
      mine: r.userIds.some((id) => String(id) === String(uid)),
      users: r.userIds.map((id) => nameMap[String(id)] || "不明なユーザー"),
    }));
    const stampReactions = msg.stampReactions.map((r) => ({
      stampUrl: r.stampUrl,
      stampName: r.stampName,
      count: r.userIds.length,
      mine: r.userIds.some((id) => String(id) === String(uid)),
      users: r.userIds.map((id) => nameMap[String(id)] || "不明なユーザー"),
    }));
    const payload = { _id: String(msgId), reactions, stampReactions };
    if (msg.toUserId && global.io)
      global.io
        .to("u_" + String(msg.toUserId))
        .to("u_" + String(msg.fromUserId))
        .emit("msg_reaction", payload);
    if (msg.roomId && global.io)
      global.io.to("r_" + String(msg.roomId)).emit("msg_reaction", payload);
    res.json({ ok: true, reactions, stampReactions });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.post("/api/chat/read", requireLogin, async (req, res) => {
  try {
    const { msgId } = req.body;
    const msg = await ChatMessage.findById(msgId);
    if (!msg) return res.json({ ok: false });
    const uid = req.session.userId;
    if (msg.roomId) {
      if (!msg.readBy.some((r) => String(r.userId) === String(uid))) {
        msg.readBy.push({ userId: uid, readAt: new Date() });
        await msg.save();
        if (global.io)
          global.io.to("r_" + String(msg.roomId)).emit("read_receipt", {
            msgId: String(msgId),
            userId: String(uid),
            count: msg.readBy.length,
          });
      }
    } else if (String(msg.toUserId) === String(uid) && !msg.read) {
      msg.read = true;
      msg.readAt = new Date();
      await msg.save();
      if (global.io)
        global.io
          .to("u_" + String(msg.fromUserId))
          .emit("read_receipt", { msgId: String(msgId), userId: String(uid) });
    }
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.post("/api/chat/room", requireLogin, async (req, res) => {
  try {
    const { name, description, icon, memberIds } = req.body;
    if (!(name && name.trim()))
      return res.status(400).json({ error: "名前が必要です" });
    const members = [
      ...new Set([String(req.session.userId), ...(memberIds || [])]),
    ];
    const room = await ChatRoom.create({
      name: name.trim(),
      description: (description && description.trim()) || "",
      icon: icon || "💬",
      members,
      admins: [req.session.userId],
      createdBy: req.session.userId,
    });
    if (global.io)
      members.forEach((mid) =>
        global.io.to("u_" + mid).emit("room_created", {
          roomId: String(room._id),
          name: room.name,
          icon: room.icon,
        }),
      );
    res.json({ ok: true, roomId: String(room._id) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ICE サーバー設定を返すエンドポイント（複数 TURN を動的提供）
router.get("/api/webrtc/ice", requireLogin, async (req, res) => {
  const iceServers = [
    { urls: "stun:stun.l.google.com:19302" },
    { urls: "stun:stun1.l.google.com:19302" },
    { urls: "stun:stun.cloudflare.com:3478" },
  ];

  // ── 最優先: Metered.ca REST API（時限トークン方式・最も確実） ────────
  const meteredKey = process.env.METERED_API_KEY || "";
  const meteredAppName = process.env.METERED_APP_NAME || "";
  if (meteredKey && meteredAppName) {
    try {
      const r = await fetch(
        `https://${meteredAppName}.metered.live/api/v1/turn/credentials?apiKey=${meteredKey}`,
      );
      if (r.ok) {
        const turns = await r.json();
        iceServers.push(...turns);
        console.log("[ICE] Metered.ca API から TURN 取得:", turns.length, "件");
        return res.json({ iceServers });
      }
      console.warn("[ICE] Metered API HTTP error:", r.status);
    } catch (e) {
      console.warn("[ICE] Metered.ca API 失敗、固定 Credential へ:", e.message);
    }
  }

  // ── 第2: 固定 Credential（API が落ちた場合のフォールバック） ─────────
  const mUser = process.env.METERED_TURN_USERNAME || "";
  const mCred = process.env.METERED_TURN_CREDENTIAL || "";
  if (mUser && mCred) {
    iceServers.push(
      {
        urls: "turn:a.relay.metered.ca:80",
        username: mUser,
        credential: mCred,
      },
      {
        urls: "turn:a.relay.metered.ca:80?transport=tcp",
        username: mUser,
        credential: mCred,
      },
      {
        urls: "turn:a.relay.metered.ca:443",
        username: mUser,
        credential: mCred,
      },
      {
        urls: "turns:a.relay.metered.ca:443",
        username: mUser,
        credential: mCred,
      },
      {
        urls: "turns:a.relay.metered.ca:443?transport=tcp",
        username: mUser,
        credential: mCred,
      },
    );
    console.log("[ICE] Metered.ca 固定 Credential を使用");
    return res.json({ iceServers });
  }

  // ── 最終フォールバック（TURN 設定なし環境向け） ──────────────────────
  iceServers.push(
    {
      urls: "turn:openrelay.metered.ca:80",
      username: "openrelayproject",
      credential: "openrelayproject",
    },
    {
      urls: "turn:openrelay.metered.ca:80?transport=tcp",
      username: "openrelayproject",
      credential: "openrelayproject",
    },
    {
      urls: "turns:openrelay.metered.ca:443",
      username: "openrelayproject",
      credential: "openrelayproject",
    },
    { urls: "turn:freeturn.net:3478", username: "free", credential: "free" },
    { urls: "turns:freeturn.net:5349", username: "free", credential: "free" },
  );
  res.json({ iceServers });
});

router.post("/api/chat/missed-call", requireLogin, async (req, res) => {
  try {
    const { toUserId } = req.body;
    if (!toUserId)
      return res.status(400).json({ error: "toUserId が必要です" });
    const fromId = req.session.userId;
    // 不在着信をシステムメッセージとして両者のDMに保存
    const msg = await ChatMessage.create({
      fromUserId: fromId,
      toUserId,
      content: "📵 不在着信",
      attachments: [],
      isMissedCall: true,
    });
    const payload = {
      _id: String(msg._id),
      fromUserId: String(fromId),
      toUserId: String(toUserId),
      roomId: null,
      content: msg.content,
      attachments: [],
      isMissedCall: true,
      createdAt: msg.createdAt,
      reactions: [],
      senderName: "",
    };
    // リアルタイムで両者に通知
    if (global.io) {
      global.io.to("u_" + String(toUserId)).emit("new_message", payload);
      global.io.to("u_" + String(fromId)).emit("new_message", payload);
    }
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 通話履歴（通話終了時に保存）
router.post("/api/chat/call-history", requireLogin, async (req, res) => {
  try {
    const { toUserId, duration } = req.body; // duration は秒
    if (!toUserId)
      return res.status(400).json({ error: "toUserId が必要です" });
    const fromId = req.session.userId;
    const mins = Math.floor((duration || 0) / 60);
    const secs = (duration || 0) % 60;
    const durStr = mins > 0 ? `${mins}分${secs}秒` : `${secs}秒`;
    const msg = await ChatMessage.create({
      fromUserId: fromId,
      toUserId,
      content: `📞 通話終了 — ${durStr}`,
      attachments: [],
      isCallHistory: true,
      callDuration: duration || 0,
    });
    const payload = {
      _id: String(msg._id),
      fromUserId: String(fromId),
      toUserId: String(toUserId),
      roomId: null,
      content: msg.content,
      attachments: [],
      isCallHistory: true,
      callDuration: duration || 0,
      createdAt: msg.createdAt,
      reactions: [],
      senderName: "",
    };
    if (global.io) {
      global.io.to("u_" + String(toUserId)).emit("new_message", payload);
      global.io.to("u_" + String(fromId)).emit("new_message", payload);
    }
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 録画ファイルアップロード → チャットメッセージとして保存
router.post(
  "/api/chat/recording",
  requireLogin,
  chatUpload.single("recording"),
  async (req, res) => {
    try {
      const { toUserId, roomId, duration, transcript } = req.body;
      if (!req.file)
        return res.status(400).json({ error: "ファイルがありません" });
      const fromId = req.session.userId;
      const durSec = parseInt(duration, 10) || 0;
      const attachment = {
        name: req.file.originalname || `recording_${Date.now()}.webm`,
        url: "/uploads/chat/" + req.file.filename,
        mimeType: req.file.mimetype || "video/webm",
        size: req.file.size,
        duration: durSec,
      };
      const msgData = {
        fromUserId: fromId,
        attachments: [attachment],
        content: "🎥 通話録画",
      };
      // roomId がある場合はグループ室宛て。toUserId は無視する（二重保存防止）
      if (roomId) msgData.roomId = roomId;
      else if (toUserId) msgData.toUserId = toUserId;

      const msg = await ChatMessage.create(msgData);

      // Web Speech API でクライアント側が文字起こしを送ってきた場合は
      // CallSummary に保存しておく（モーダルを開いた時点で表示される）
      if (transcript && transcript.trim()) {
        try {
          await CallSummary.create({
            recordingMessageId: msg._id,
            recordingUrl: attachment.url,
            transcript: transcript.trim(),
            status: "transcribed",
            createdBy: fromId,
          });
        } catch (csErr) {
          console.error("[CallSummary] 初期保存エラー:", csErr);
        }
      }

      // senderName を通常メッセージと同様に取得
      const [senderEmp, senderUser] = await Promise.all([
        Employee.findOne({ userId: fromId }).select("name").lean(),
        User.findById(fromId).select("username").lean(),
      ]);
      const senderName = senderEmp
        ? senderEmp.name
        : (senderUser && senderUser.username) || "";

      const payload = {
        _id: String(msg._id),
        fromUserId: String(fromId),
        toUserId: msgData.toUserId ? String(msgData.toUserId) : null,
        roomId: msgData.roomId ? String(msgData.roomId) : null,
        content: msg.content,
        attachments: [attachment],
        createdAt: msg.createdAt,
        reactions: [],
        senderName,
      };
      if (global.io) {
        if (msgData.toUserId) {
          global.io
            .to("u_" + String(msgData.toUserId))
            .emit("new_message", payload);
          global.io.to("u_" + String(fromId)).emit("new_message", payload);
        }
        if (msgData.roomId)
          global.io
            .to("r_" + String(msgData.roomId))
            .emit("new_message", payload);
      }
      // message をレスポンスに含めることで、フロント側が Socket.IO に頼らず
      // 直接チャットに表示できるようにする（Socket.IO の遅延・フィルタ外れの保険）
      res.json({ ok: true, url: attachment.url, message: payload });
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  },
);

// ==============================
// AI議事録 API
// ==============================

// GET: 要約データ取得
router.get(
  "/api/chat/recording/:msgId/summary",
  requireLogin,
  async (req, res) => {
    try {
      const msg = await ChatMessage.findById(req.params.msgId).lean();
      if (!msg)
        return res.status(404).json({ error: "メッセージが見つかりません" });
      const summary = await CallSummary.findOne({
        recordingMessageId: req.params.msgId,
      }).lean();
      res.json({ ok: true, summary: summary || null });
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  },
);

// POST: Whisper による文字起こし
router.post(
  "/api/chat/recording/:msgId/transcribe",
  requireLogin,
  async (req, res) => {
    try {
      const { msgId } = req.params;
      const msg = await ChatMessage.findById(msgId).lean();
      if (!msg)
        return res.status(404).json({ error: "メッセージが見つかりません" });

      const att = (msg.attachments || []).find(
        (a) =>
          /^video\//.test(a.mimeType || "") || /\.webm$/i.test(a.url || ""),
      );
      if (!att)
        return res.status(400).json({ error: "録画ファイルが見つかりません" });

      const directKey = process.env.OPENAI_DIRECT_KEY;
      if (!directKey) {
        return res.status(500).json({
          error:
            "OPENAI_DIRECT_KEY が未設定です。.env に OpenAI 直接 API キーを追加してください。",
        });
      }

      const filePath = path.join(__dirname, "..", att.url.replace(/^\//, ""));
      if (!fs.existsSync(filePath)) {
        return res
          .status(404)
          .json({ error: "録画ファイルが見つかりません: " + att.url });
      }

      // DB レコード作成 or 更新
      let rec = await CallSummary.findOne({ recordingMessageId: msgId });
      if (!rec) {
        rec = await CallSummary.create({
          recordingMessageId: msgId,
          recordingUrl: att.url,
          status: "transcribing",
          createdBy: req.session.userId,
        });
      } else {
        rec.status = "transcribing";
        rec.errorMessage = "";
        await rec.save();
      }

      // Whisper は OpenAI 公式エンドポイントのみ対応（OpenRouter は非対応）
      // OPENAI_BASE_URL が OpenRouter 等に設定されていても明示的に公式 URL を使う
      if (/^sk-or-/i.test(directKey)) {
        rec.status = "error";
        rec.errorMessage =
          "OPENAI_DIRECT_KEY に OpenRouter のキーが設定されています。Whisper は OpenAI 公式 API キー (sk-...) が必要です。";
        await rec.save();
        return res.status(500).json({
          error:
            "OPENAI_DIRECT_KEY に OpenRouter のキーが設定されています。Whisper には OpenAI 公式の API キー (sk-... で始まるもの) を設定してください。",
        });
      }

      const { default: OpenAI } = require("openai");
      const openai = new OpenAI({
        apiKey: directKey,
        baseURL: "https://api.openai.com/v1",
      });

      let transcriptText;
      try {
        const result = await openai.audio.transcriptions.create({
          file: fs.createReadStream(filePath),
          model: "whisper-1",
          language: "ja",
          response_format: "text",
        });
        transcriptText =
          typeof result === "string" ? result : result.text || "";
      } catch (apiErr) {
        console.error("[Whisper] transcription error:", apiErr);
        rec.status = "error";
        rec.errorMessage = apiErr.message;
        await rec.save();
        return res
          .status(500)
          .json({ error: "Whisper API エラー: " + apiErr.message });
      }

      rec.transcript = transcriptText;
      rec.status = "transcribed";
      await rec.save();

      res.json({ ok: true, transcript: transcriptText });
    } catch (e) {
      await CallSummary.findOneAndUpdate(
        { recordingMessageId: req.params.msgId },
        { status: "error", errorMessage: e.message },
      ).catch(() => {});
      res.status(500).json({ error: e.message });
    }
  },
);

// POST: GPT による AI 要約生成
router.post(
  "/api/chat/recording/:msgId/summarize",
  requireLogin,
  async (req, res) => {
    try {
      const { msgId } = req.params;
      const { transcript } = req.body;

      if (!transcript || !transcript.trim()) {
        return res.status(400).json({ error: "文字起こしテキストが空です" });
      }

      const apiKey = process.env.OPENAI_API_KEY;
      if (!apiKey) {
        return res.status(500).json({ error: "OPENAI_API_KEY が未設定です" });
      }

      let rec = await CallSummary.findOne({ recordingMessageId: msgId });
      if (!rec) {
        const msg = await ChatMessage.findById(msgId).lean();
        if (!msg)
          return res.status(404).json({ error: "メッセージが見つかりません" });
        rec = await CallSummary.create({
          recordingMessageId: msgId,
          transcript,
          status: "summarizing",
          createdBy: req.session.userId,
        });
      } else {
        rec.transcript = transcript;
        rec.status = "summarizing";
        rec.errorMessage = "";
        await rec.save();
      }

      const { default: OpenAI } = require("openai");
      const baseURL = process.env.OPENAI_BASE_URL;
      const model = process.env.OPENAI_MODEL || "openai/gpt-4o-mini";
      const openai = new OpenAI({ apiKey, ...(baseURL ? { baseURL } : {}) });

      const prompt = `以下は会議の文字起こしです。日本語で次のJSON形式のみを返してください（説明文不要）。

{
  "overview": "会議概要（2〜3文）",
  "decisions": ["決定事項1", "決定事項2"],
  "todos": ["TODO1", "TODO2"],
  "issues": ["課題1", "課題2"],
  "nextActions": ["次回対応事項1", "次回対応事項2"]
}

文字起こし:
${transcript.slice(0, 6000)}`;

      let summaryData = {
        overview: "",
        decisions: [],
        todos: [],
        issues: [],
        nextActions: [],
      };

      try {
        const resp = await openai.chat.completions.create({
          model,
          messages: [{ role: "user", content: prompt }],
          max_tokens: 1200,
          temperature: 0.4,
        });
        const raw = (resp.choices[0].message.content || "").trim();
        const jsonStr = raw.replace(/^```json\s*/i, "").replace(/\s*```$/, "");
        summaryData = JSON.parse(jsonStr);
      } catch (parseErr) {
        // パース失敗時は生テキストを overview に格納
        const resp = await openai.chat.completions
          .create({
            model,
            messages: [{ role: "user", content: prompt }],
            max_tokens: 1200,
            temperature: 0.4,
          })
          .catch(() => null);
        if (resp) summaryData.overview = resp.choices[0].message.content || "";
      }

      rec.summary = summaryData;
      rec.status = "done";
      await rec.save();

      res.json({ ok: true, summary: summaryData });
    } catch (e) {
      await CallSummary.findOneAndUpdate(
        { recordingMessageId: req.params.msgId },
        { status: "error", errorMessage: e.message },
      ).catch(() => {});
      res.status(500).json({ error: e.message });
    }
  },
);

// PUT: 議事録手動保存
router.put(
  "/api/chat/recording/:msgId/summary",
  requireLogin,
  async (req, res) => {
    try {
      const { msgId } = req.params;
      const { transcript, summary } = req.body;

      let rec = await CallSummary.findOne({ recordingMessageId: msgId });
      if (!rec) {
        const msg = await ChatMessage.findById(msgId).lean();
        if (!msg)
          return res.status(404).json({ error: "メッセージが見つかりません" });
        rec = await CallSummary.create({
          recordingMessageId: msgId,
          transcript: transcript || "",
          summary: summary || {},
          status: "done",
          createdBy: req.session.userId,
        });
      } else {
        if (transcript !== undefined) rec.transcript = transcript;
        if (summary !== undefined) rec.summary = summary;
        rec.status = "done";
        await rec.save();
      }
      res.json({ ok: true });
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  },
);

// DM チャット履歴クリア（自分の画面からのみ非表示 / 物理削除は双方合意後）
router.put("/api/chat/room/:id", requireLogin, async (req, res) => {
  try {
    const room = await ChatRoom.findOne({
      _id: req.params.id,
      admins: req.session.userId,
    });
    if (!room) return res.status(403).json({ error: "権限がありません" });
    const { name, description, icon } = req.body;
    if (name) room.name = name.trim();
    if (description !== undefined) room.description = description.trim();
    if (icon) room.icon = icon;
    await room.save();
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.post("/api/chat/room/:id/members", requireLogin, async (req, res) => {
  try {
    const room = await ChatRoom.findOne({
      _id: req.params.id,
      admins: req.session.userId,
    });
    if (!room) return res.status(403).json({ error: "権限がありません" });
    (req.body.userIds || []).forEach((uid) => {
      if (!room.members.some((m) => String(m) === uid)) room.members.push(uid);
    });
    await room.save();
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.delete(
  "/api/chat/room/:id/members/:userId",
  requireLogin,
  async (req, res) => {
    try {
      const room = await ChatRoom.findOne({
        _id: req.params.id,
        admins: req.session.userId,
      });
      if (!room) return res.status(403).json({ error: "権限がありません" });
      room.members = room.members.filter(
        (m) => String(m) !== req.params.userId,
      );
      await room.save();
      res.json({ ok: true });
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  },
);

// ── スタンプ API ──────────────────────────────────────────────────────────

// スタンプ画像配信（GridFS）
router.get("/api/chat/stamps/file/:fileId", requireLogin, async (req, res) => {
  try {
    const fileId = new mongoose.Types.ObjectId(req.params.fileId);
    const bucket = getStampBucket();
    const files = await bucket.find({ _id: fileId }).toArray();
    if (!files.length) return res.status(404).send("Not found");
    res.set("Content-Type", files[0].contentType || "image/png");
    res.set("Cache-Control", "public, max-age=31536000, immutable");
    bucket.openDownloadStream(fileId).pipe(res);
  } catch (e) {
    res.status(400).send("Invalid file ID");
  }
});

// スタンプ一覧取得
router.get("/api/chat/stamps", requireLogin, async (req, res) => {
  try {
    const myId = String(req.session.userId);
    const stamps = await Stamp.find({
      $or: [{ scope: "team" }, { scope: "personal", createdBy: myId }],
    })
      .sort({ category: 1, createdAt: -1 })
      .lean();
    res.json({
      ok: true,
      stamps: stamps.map((s) => ({
        _id: String(s._id),
        name: s.name,
        category: s.category || "その他",
        url: "/api/chat/stamps/file/" + s.gridfsId,
        mimeType: s.mimeType,
        scope: s.scope,
        isOwn: String(s.createdBy) === myId,
      })),
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// スタンプ登録（アップロード）
router.post(
  "/api/chat/stamps",
  requireLogin,
  (req, res, next) => {
    stampMemUpload.single("image")(req, res, (err) => {
      if (err) {
        if (err.code === "LIMIT_FILE_SIZE")
          return res
            .status(400)
            .json({ ok: false, error: "画像ファイルは5MB以下にしてください" });
        return res.status(400).json({ ok: false, error: err.message });
      }
      next();
    });
  },
  async (req, res) => {
    try {
      if (!req.file)
        return res.status(400).json({ error: "画像ファイルが必要です" });
      const bucket = getStampBucket();
      const filename = `${Date.now()}-${req.file.originalname}`;
      const uploadStream = bucket.openUploadStream(filename, {
        contentType: req.file.mimetype,
      });
      uploadStream.end(req.file.buffer);
      await new Promise((resolve, reject) => {
        uploadStream.on("finish", resolve);
        uploadStream.on("error", reject);
      });
      const stamp = await Stamp.create({
        name: (req.body.name || "").trim() || req.file.originalname,
        category: (req.body.category || "").trim() || "その他",
        gridfsId: uploadStream.id,
        mimeType: req.file.mimetype,
        scope: req.body.scope === "personal" ? "personal" : "team",
        createdBy: oid(req.session.userId),
      });
      res.json({
        ok: true,
        stamp: {
          _id: String(stamp._id),
          name: stamp.name,
          category: stamp.category,
          url: "/api/chat/stamps/file/" + uploadStream.id,
          mimeType: stamp.mimeType,
          scope: stamp.scope,
          isOwn: true,
        },
      });
    } catch (e) {
      console.error("[Stamp POST]", e);
      res.status(500).json({ error: e.message });
    }
  },
);

// スタンプ削除
router.delete("/api/chat/stamps/:id", requireLogin, async (req, res) => {
  try {
    const stamp = await Stamp.findById(req.params.id);
    if (!stamp) return res.status(404).json({ error: "見つかりません" });
    if (String(stamp.createdBy) !== String(req.session.userId))
      return res.status(403).json({ error: "権限がありません" });
    const bucket = getStampBucket();
    try {
      await bucket.delete(stamp.gridfsId);
    } catch (_) {}
    await stamp.deleteOne();
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── HTML ビルダー ──────────────────────────────────────────────

function buildPage(data) {
  const {
    mode,
    myId,
    myName,
    myInitial,
    myPhoto,
    myStatus,
    recentDMs,
    roomList,
    allUsers,
  } = data;
  const clientData = {
    mode,
    myId,
    myName,
    myInitial,
    myPhoto: myPhoto || "",
    myStatus,
    allUsers: allUsers.map((u) => ({
      _id: String(u._id),
      username: u.username,
      chatStatus: u.chatStatus || "offline",
      emp: u.emp
        ? {
            name: u.emp.name,
            department: u.emp.department || "",
            photo: u.emp.photo || "",
          }
        : null,
    })),
    roomIds: roomList.map((r) => String(r._id)),
  };
  if (mode === "dm") {
    Object.assign(clientData, {
      targetId: data.targetId,
      targetName: data.targetName,
      targetStatus: data.targetStatus,
      targetPhoto: data.targetPhoto || "",
      hasMore: !!data.hasMore,
    });
  }
  if (mode === "room") {
    Object.assign(clientData, {
      roomId: data.roomId,
      roomName: data.roomName,
      isRoomAdmin: data.isRoomAdmin,
      hasMore: !!data.hasMore,
      githubLink: data.githubLink || null,
      members: (data.members || []).map((m) => ({
        _id: String(m._id),
        username: m.username,
        chatStatus: m.chatStatus || "offline",
        emp: m.emp
          ? {
              name: m.emp.name,
              department: m.emp.department || "",
              photo: m.emp.photo || "",
            }
          : null,
      })),
    });
  }
  return `${chatStyles()}
<div class="sc-root">
    <div class="sc-side-overlay" id="sc-side-overlay" onclick="closeChatSidebar()"></div>
    ${buildSidebarHtml(data)}
    <div class="sc-main" id="sc-main">${buildMainHtml(data)}</div>
</div>
${buildGroupCreateModal(allUsers)}
${mode === "room" ? buildAddMemberModal() : ""}
${buildRoomSettingsModal()}
${buildStampPickerModal()}
${buildStampManagerModal()}
${buildCallOverlay()}
<script type="application/json" id="sc-init">${JSON.stringify(clientData)}</script>
<script src="/socket.io/socket.io.js"></script>
<script src="/call-sounds.js"></script>
<script src="/chat-app.js?v=26"></script>
<script>
function openChatSidebar(){
  document.querySelector('.sc-side').classList.add('mobile-open');
  document.getElementById('sc-side-overlay').classList.add('active');
}
function closeChatSidebar(){
  document.querySelector('.sc-side').classList.remove('mobile-open');
  document.getElementById('sc-side-overlay').classList.remove('active');
}
// サイドバー内リンクをタップしたら自動で閉じる
document.addEventListener('click', function(e){
  var side = document.querySelector('.sc-side');
  if (!side || !side.classList.contains('mobile-open')) return;
  var link = e.target.closest('a');
  if (link && side.contains(link)) closeChatSidebar();
});
</script>`;
}

function buildSidebarHtml(d) {
  const {
    myName,
    myInitial,
    myPhoto,
    myStatus,
    recentDMs,
    roomList,
    mode,
    targetId,
    roomId,
  } = d;
  const dmRows = recentDMs.length
    ? recentDMs
        .map((u) => {
          const name = u.emp ? u.emp.name : u.username;
          const dept = u.emp ? u.emp.department || "" : "";
          const preview = u.lastMsg
            ? escHtml(u.lastMsg.slice(0, 26)) +
              (u.lastMsg.length > 26 ? "…" : "")
            : "";
          const active = mode === "dm" && String(u._id) === targetId;
          return `<a href="/chat/dm/${u._id}" class="sc-nav-row${active ? " active" : ""}" data-userid="${u._id}">
            <div class="sc-av-wrap sm"><div class="sc-av sm"${avatarClickAttrs(u._id)}>${avatarInner(name, u.emp && u.emp.photo)}</div>
            <span class="sc-pip ${STATUS_CLS[u.chatStatus || "offline"]}" data-uid="${u._id}"></span></div>
            <div class="sc-nav-info"><span class="sc-nav-name">${escHtml(name)}</span>
            <span class="sc-nav-sub">${dept ? escHtml(dept) : preview}</span></div>
            ${u.unread ? '<span class="sc-badge">' + u.unread + "</span>" : ""}
        </a>`;
        })
        .join("")
    : '<div class="sc-empty-row">まだ会話がありません</div>';

  const roomRows = roomList.length
    ? roomList
        .map((r) => {
          const active = mode === "room" && String(r._id) === roomId;
          return `<a href="/chat/room/${r._id}" class="sc-nav-row${active ? " active" : ""}">
            <div class="sc-room-icon">${escHtml(r.icon || "💬")}</div>
            <div class="sc-nav-info"><span class="sc-nav-name">${escHtml(r.name)}</span>
            <span class="sc-nav-sub">${(r.members && r.members.length) || 0}人</span></div>
            ${r.unread ? '<span class="sc-badge">' + r.unread + "</span>" : ""}
        </a>`;
        })
        .join("")
    : '<div class="sc-empty-row">グループはありません</div>';

  return `<div class="sc-side">
    <div class="sc-side-hd">
        <a href="/dashboard" class="sc-back-btn" title="ダッシュボードに戻る"><i class="fa-solid fa-arrow-left"></i></a>
        <i class="fa-regular fa-comment-dots" style="color:#818cf8;font-size:.85rem;flex-shrink:0"></i>
        <span class="sc-ws-name">DXPRO SOLUTIONS</span>
    </div>
    <div class="sc-me-row">
        <div class="sc-av-wrap sm"><div class="sc-av sm sc-av-me">${avatarInner(myName, myPhoto)}</div>
        <span class="sc-pip ${STATUS_CLS[myStatus || "offline"]}" id="my-pip"></span></div>
        <div class="sc-me-info">
            <span class="sc-me-name">${escHtml(myName)}</span>
            <div class="sc-st-btns">
                <button class="sc-st-btn${myStatus === "online" ? " active" : ""}" data-st="online"   onclick="chatApp.setStatus('online',this)"><span class="sc-btn-pip pip-online"></span>オンライン</button>
                <button class="sc-st-btn${myStatus === "break" ? " active" : ""}" data-st="break"    onclick="chatApp.setStatus('break',this)"><span class="sc-btn-pip pip-break"></span>休憩中</button>
                <button class="sc-st-btn${myStatus === "offline" ? " active" : ""}" data-st="offline"  onclick="chatApp.setStatus('offline',this)"><span class="sc-btn-pip pip-offline"></span>オフライン</button>
            </div>
        </div>
    </div>
    <div class="sc-search-wrap"><input type="text" id="sc-search" class="sc-search-inp" placeholder="ユーザーを検索..." autocomplete="off" oninput="chatApp.filterSidebar(this.value)"></div>
    <div class="sc-side-scroll">
        <div id="sc-search-list" style="display:none"></div>
        <div class="sc-side-sec"><span class="sc-sec-label">ダイレクトメッセージ</span></div>
        <div class="sc-nav-list" id="sc-dm-list">${dmRows}</div>
        <div class="sc-side-sec"><span class="sc-sec-label">グループ</span><button class="sc-sec-btn" onclick="chatApp.openCreateRoom()" title="グループを作成"><i class="fa-solid fa-plus"></i></button></div>
        <div class="sc-nav-list" id="sc-room-list">${roomRows}</div>
    </div>
</div>`;
}

function buildMainHtml(data) {
  if (data.mode === "home") {
    const { recentDMs = [], roomList = [], allUsers = [], myName } = data;

    // 最近のDM（最大6件）
    const recentRows = recentDMs
      .slice(0, 6)
      .map((u) => {
        const name = u.emp ? u.emp.name : u.username;
        const dept = u.emp ? u.emp.department || "" : "";
        const preview = u.lastMsg
          ? escHtml(u.lastMsg.slice(0, 30)) + (u.lastMsg.length > 30 ? "…" : "")
          : "メッセージを送る";
        const pip = STATUS_CLS[u.chatStatus || "offline"];
        const unread = u.unread
          ? `<span class="ch-badge">${u.unread}</span>`
          : "";
        return `<a href="/chat/dm/${u._id}" class="ch-card">
                <div class="ch-av-wrap"><div class="ch-av"${avatarClickAttrs(u._id)}>${avatarInner(name, u.emp && u.emp.photo)}</div><span class="ch-pip ${pip}"></span></div>
                <div class="ch-info">
                    <div class="ch-name">${escHtml(name)}${dept ? `<span class="ch-dept">${escHtml(dept)}</span>` : ""}</div>
                    <div class="ch-preview">${preview}</div>
                </div>
                ${unread}
            </a>`;
      })
      .join("");

    // グループ（最大4件）
    const roomRows = roomList
      .slice(0, 4)
      .map((r) => {
        const unread = r.unread
          ? `<span class="ch-badge">${r.unread}</span>`
          : "";
        return `<a href="/chat/room/${r._id}" class="ch-card">
                <div class="ch-room-icon">${escHtml(r.icon || "💬")}</div>
                <div class="ch-info">
                    <div class="ch-name">${escHtml(r.name)}</div>
                    <div class="ch-preview">${(r.members && r.members.length) || 0}人のメンバー</div>
                </div>
                ${unread}
            </a>`;
      })
      .join("");

    // オンラインユーザー
    const onlineUsers = allUsers
      .filter((u) => u.chatStatus === "online")
      .slice(0, 8);
    const onlineHtml = onlineUsers.length
      ? onlineUsers
          .map((u) => {
            const name = u.emp ? u.emp.name : u.username;
            return `<a href="/chat/dm/${u._id}" class="ch-online-chip" title="${escHtml(name)}">
                <div class="ch-av sm"${avatarClickAttrs(u._id)}>${avatarInner(name, u.emp && u.emp.photo)}</div>
                <span>${escHtml(name)}</span>
            </a>`;
          })
          .join("")
      : '<div class="ch-empty-sub">現在オンラインのユーザーはいません</div>';

    return `<div class="ch-home">
    <div class="ch-home-hd">
        <span class="ch-home-icon">💬</span>
        <div>
            <div class="ch-home-title">チャット</div>
            <div class="ch-home-sub">こんにちは、${escHtml(myName || "")}さん</div>
        </div>
    </div>

    <div class="ch-section-label">🟢 オンライン中</div>
    <div class="ch-online-row">${onlineHtml}</div>

    ${
      recentRows
        ? `<div class="ch-section-label">🕐 最近のメッセージ</div><div class="ch-cards">${recentRows}</div>
    <div style="text-align:right;margin-top:4px"><a href="#" onclick="document.getElementById('sc-search').focus();return false" class="ch-more-link">全ユーザーを検索 →</a></div>`
        : ""
    }

    ${roomRows ? `<div class="ch-section-label">👥 グループチャット</div><div class="ch-cards">${roomRows}</div>` : ""}

    ${
      !recentRows && !roomRows
        ? `<div class="ch-empty">
        <div style="font-size:2.5rem;margin-bottom:10px;">💬</div>
        <div style="font-weight:600;color:#1c1917;margin-bottom:6px;">まだ会話がありません</div>
        <div style="font-size:.85rem;color:#78716c;">左のリストからユーザーを選んで<br>メッセージを送ってみましょう。</div>
    </div>`
        : ""
    }
</div>`;
  }
  const isRoom = data.mode === "room";
  const EMOJI_CATS = [
    {
      id: "reaction",
      label: "\u{1F60A} \u7D75\u6587\u5B57",
      items: [
        "\u{1F44D}",
        "\u{1F44E}",
        "\u2764\uFE0F",
        "\u{1F525}",
        "\u{1F602}",
        "\u{1F62E}",
        "\u{1F389}",
        "\u{1F64F}",
        "\u{1F4AA}",
        "\u2705",
        "\u2753",
        "\u{1F440}",
        "\u{1F605}",
        "\u{1F914}",
        "\u{1F4AF}",
        "\u{1F60A}",
        "\u{1F62D}",
        "\u{1F979}",
        "\u{1F929}",
        "\u{1F621}",
        "\u{1F92F}",
        "\u{1F973}",
        "\u{1F634}",
        "\u{1F44F}",
        "\u{1FAF1}",
        "\u{1F91F}",
        "\u{1F497}",
        "\u2B50",
        "\u{1F197}",
        "\u{1F199}",
        "\u{1F192}",
        "\u{1F4AC}",
        "\u{1F4CC}",
        "\u26A1",
        "\u{1F680}",
      ],
    },
  ];
  function buildEmojiPicker() {
    const tabs = EMOJI_CATS.map(
      (cat, i) =>
        `<button class="sc-ep-tab${i === 0 ? " active" : ""}" data-cat="${cat.id}" onclick="chatApp.switchEmojiTab('${cat.id}',this)">${cat.label}</button>`,
    ).join("");
    const panels = EMOJI_CATS.map((cat, i) => {
      const btns = cat.items
        .map((e) => {
          const safe = e.replace(/'/g, "\\'");
          return `<button class="sc-emoji-btn" onclick="chatApp.pickEmoji('${safe}')" title="${e}">${e}</button>`;
        })
        .join("");
      return `<div class="sc-ep-panel${i === 0 ? "" : " sc-ep-hidden"}" data-panel="${cat.id}">${btns}</div>`;
    }).join("");
    return `<div class="sc-emoji-picker" id="sc-emoji-picker" style="display:none">
<div class="sc-ep-tabs">${tabs}</div>
<div class="sc-ep-body">${panels}</div>
</div>`;
  }
  const headerHtml = isRoom
    ? `<div class="sc-main-hd">
            <div class="sc-hd-left"><button class="sc-mobile-back" onclick="openChatSidebar()" title="チャンネル一覧"><i class="fa-solid fa-bars"></i></button><div class="sc-room-icon-lg">${escHtml(data.roomIcon || "💬")}</div>
            <div><div class="sc-hd-name">${escHtml(data.roomName)}</div><div class="sc-hd-sub" id="room-sub">${data.members.length}人のメンバー</div></div></div>
            <div class="sc-hd-actions">
                <button class="sc-hd-btn" onclick="chatApp.toggleMemberPanel()" title="メンバー"><i class="fa-solid fa-users"></i></button>
                ${data.isRoomAdmin ? '<button class="sc-hd-btn" onclick="chatApp.openRoomSettings()" title="設定"><i class="fa-solid fa-gear"></i></button>' : ""}
                <button class="sc-hd-btn sc-call-btn" onclick="chatApp.doStartGroupCall()" title="グループ通話"><i class="fa-solid fa-phone"></i></button>
                <div class="sc-hd-search"><i class="fa-solid fa-magnifying-glass"></i><input type="text" id="msg-search" placeholder="検索..." oninput="chatApp.filterMessages(this.value)"></div>
            </div>
        </div>
        ${
          data.githubLink
            ? `<div class="sc-gh-banner">
                 <i class="fa-brands fa-github"></i>
                 <span>${escHtml(data.githubLink.owner)}/${escHtml(data.githubLink.repo)} #${data.githubLink.number} ${escHtml(data.githubLink.title || "")}</span>
                 <a href="${escHtml(data.githubLink.taskUrl)}" class="sc-gh-banner-btn"><i class="fa-solid fa-list-check"></i> タスク詳細</a>
                 <a href="${escHtml(data.githubLink.url)}" target="_blank" rel="noopener noreferrer" class="sc-gh-banner-btn"><i class="fa-solid fa-arrow-up-right-from-square"></i> GitHubで開く</a>
               </div>`
            : ""
        }`
    : `<div class="sc-main-hd">
            <div class="sc-hd-left"><button class="sc-mobile-back" onclick="openChatSidebar()" title="チャンネル一覧"><i class="fa-solid fa-bars"></i></button><div class="sc-av-wrap"><div class="sc-av sc-av-target"${avatarClickAttrs(data.targetId)}>${avatarInner(
              data.targetName,
              data.targetPhoto,
            )}</div>
            <span class="sc-pip ${STATUS_CLS[data.targetStatus || "offline"]}" id="target-pip"></span></div>
            <div><div class="sc-hd-name">${escHtml(data.targetName || "")}</div>
            <div class="sc-hd-sub" id="target-sub">${STATUS_LABEL[data.targetStatus || "offline"]}</div>
            ${data.targetDept ? `<div class="sc-hd-sub">${escHtml(data.targetDept)}</div>` : ""}</div></div>
            <div class="sc-hd-actions">
                <button class="sc-hd-btn sc-call-btn" id="call-btn" title="音声・ビデオ通話"><i class="fa-solid fa-phone"></i></button>
                <div class="sc-hd-search"><i class="fa-solid fa-magnifying-glass"></i><input type="text" id="msg-search" placeholder="会話内を検索..." oninput="chatApp.filterMessages(this.value)"></div>
            </div>
        </div>`;
  return `${headerHtml}
<div class="sc-typing-bar" id="sc-typing"></div>
<div class="sc-body-wrap">
    <div class="sc-messages" id="sc-messages">
        ${buildThreadStart(data)}
        ${data.hasMore ? '<div id="sc-load-more-wrap" style="text-align:center;padding:12px 0 4px"><button class="sc-load-more-btn" onclick="chatApp.loadMore()" id="sc-load-more-btn"><i class="fa-solid fa-clock-rotate-left"></i> 過去のメッセージを読み込む</button></div>' : ""}
        <div id="sc-older-messages"></div>
        ${buildMessagesHtml(data)}
        <div id="sc-msg-bottom"></div>
    </div>
    ${isRoom ? buildMemberPanel(data) : ""}
</div>
<div class="sc-emoji-picker" id="sc-emoji-picker" style="display:none">
<div class="sc-ep-tabs">
  ${EMOJI_CATS.map((cat, i) => `<button class="sc-ep-tab${i === 0 ? " active" : ""}" data-cat="${cat.id}" onclick="chatApp.switchEmojiTab('${cat.id}',this)">${cat.label}</button>`).join("")}
  <button class="sc-ep-tab" data-cat="stamp" onclick="chatApp.switchEmojiTab('stamp',this)">🖼️ スタンプ</button>
</div>
<div class="sc-ep-body">
  ${EMOJI_CATS.map((cat, i) => {
    const btns = cat.items
      .map((e) => {
        const safe = e.replace(/'/g, "\\'");
        return `<button class="sc-emoji-btn" onclick="chatApp.pickEmoji('${safe}')" title="${e}">${e}</button>`;
      })
      .join("");
    return `<div class="sc-ep-panel${i === 0 ? "" : " sc-ep-hidden"}" data-panel="${cat.id}">${btns}</div>`;
  }).join("")}
  <div class="sc-ep-panel sc-ep-hidden sc-ep-stamp-panel" data-panel="stamp" id="sc-ep-stamp-panel"><div class="sc-ep-stamp-loading">読み込み中...</div></div>
</div>
</div>
<div class="sc-reply-bar" id="sc-reply-bar" style="display:none">
    <span class="sc-reply-icon">↩</span><span id="sc-reply-text" class="sc-reply-txt"></span>
    <button onclick="chatApp.cancelReply()" class="sc-reply-close">×</button>
</div>
<div class="sc-input-area">
    <div class="sc-input-tools">
        <button class="sc-tool-btn" title="ファイルを添付" onclick="document.getElementById('sc-file-input').click()"><i class="fa-solid fa-paperclip"></i></button>
        <button class="sc-tool-btn" title="絵文字・スタンプ" onclick="chatApp.toggleInputEmoji()"><i class="fa-regular fa-face-smile"></i></button>
        <input type="file" id="sc-file-input" multiple accept=".jpg,.jpeg,.png,.gif,.webp,.pdf,.doc,.docx,.xls,.xlsx,.txt,.zip,.csv,.mp4,.mov" style="display:none" onchange="chatApp.handleFileSelect(this)">
    </div>
    <div id="sc-file-preview" class="sc-file-preview-area"></div>
    <div class="sc-input-box" id="sc-input-box"
        ondragover="event.preventDefault();this.classList.add('drag-over')"
        ondragleave="this.classList.remove('drag-over')"
        ondrop="chatApp.handleDrop(event)">
        <div id="sc-msg-input" contenteditable="true" role="textbox" data-placeholder="${isRoom ? escHtml(data.roomName) : escHtml(data.targetName || "")} へメッセージを送る..." oninput="chatApp.onInput()" onkeydown="if(event.key==='Enter'&&event.shiftKey){event.preventDefault();chatApp.send();}"></div>
        <button class="sc-send-btn" id="sc-send-btn" disabled onclick="chatApp.send()"><i class="fa-solid fa-paper-plane"></i></button>
    </div>
    <div class="sc-input-hint">Shift+Enter で送信 · Enter で改行 · ファイルをドロップで添付</div>
</div>`;
}

function buildThreadStart(data) {
  if (data.mode === "dm") {
    return `<div class="sc-thread-start"><div class="sc-av sc-av-lg sc-av-target"${avatarClickAttrs(data.targetId)}>${avatarInner(data.targetName, data.targetPhoto)}</div>
        <div class="sc-thread-name">${escHtml(data.targetName || "")}</div>
        <div class="sc-thread-sub">${data.targetDept ? escHtml(data.targetDept) : ""}${data.targetPos ? " · " + escHtml(data.targetPos) : ""}</div>
        <p class="sc-thread-desc">${escHtml(data.targetName || "")} とのダイレクトメッセージです。</p></div>`;
  }
  return `<div class="sc-thread-start"><div class="sc-room-icon-xl">${escHtml(data.roomIcon || "💬")}</div>
    <div class="sc-thread-name">${escHtml(data.roomName || "")}</div>
    ${data.roomDesc ? '<div class="sc-thread-sub">' + escHtml(data.roomDesc) + "</div>" : ""}
    <p class="sc-thread-desc">${escHtml(data.roomName || "")} グループチャットへようこそ。</p></div>`;
}

function buildMemberPanel(data) {
  const rows = (data.members || [])
    .map((m) => {
      const name = m.emp ? m.emp.name : m.username;
      const dept = m.emp ? m.emp.department || "" : "";
      return `<div class="sc-member-row">
            <div class="sc-av-wrap sm"><div class="sc-av sm"${avatarClickAttrs(m._id)}>${avatarInner(name, m.emp && m.emp.photo)}</div>
            <span class="sc-pip ${STATUS_CLS[m.chatStatus || "offline"]}" data-uid="${m._id}"></span></div>
            <div class="sc-nav-info"><span class="sc-nav-name">${escHtml(name)}</span>${dept ? '<span class="sc-nav-sub">' + escHtml(dept) + "</span>" : ""}</div>
            ${data.isRoomAdmin && String(m._id) !== data.myId ? '<button class="sc-member-kick" onclick="chatApp.kickMember(\'' + m._id + "','" + escHtml(name) + '\')" title="除外">×</button>' : ""}
        </div>`;
    })
    .join("");
  return `<div class="sc-member-panel" id="sc-member-panel" style="display:none">
        <div class="sc-member-hd"><span>メンバー (${data.members.length})</span><button onclick="chatApp.toggleMemberPanel()">×</button></div>
        <div class="sc-member-list">${rows}</div>
        ${data.isRoomAdmin ? '<div class="sc-member-add"><button class="sc-add-btn" onclick="chatApp.openAddMember()"><i class="fa-solid fa-user-plus"></i> メンバーを追加</button></div>' : ""}
    </div>`;
}

function buildMessagesHtml(data) {
  const { messages, myId, myName, myPhoto, mode } = data;
  if (!messages || !messages.length) return "";
  const isRoom = mode === "room";
  const memberNameMap = {};
  const memberPhotoMap = {};
  if (isRoom && data.members) {
    data.members.forEach((m) => {
      memberNameMap[String(m._id)] = m.emp ? m.emp.name : m.username;
      memberPhotoMap[String(m._id)] = m.emp ? m.emp.photo || "" : "";
    });
  }
  memberNameMap[String(myId)] = myName;
  memberPhotoMap[String(myId)] = myPhoto || "";
  if (!isRoom && data.targetId) {
    memberNameMap[String(data.targetId)] = data.targetName;
    memberPhotoMap[String(data.targetId)] = data.targetPhoto || "";
  }
  // @メンション表示用の候補名一覧（スペース無し表記のバリアントも含める）
  const baseNames = isRoom
    ? [...new Set([...Object.values(memberNameMap), "全員"])].filter(Boolean)
    : [myName, data.targetName].filter(Boolean);
  const mentionNames = [
    ...new Set(baseNames.flatMap((n) => expandNameVariants(n))),
  ];

  let html = "";
  let prevFrom = null,
    prevDate = null;
  for (const m of messages) {
    if (m.deleted) {
      html +=
        '<div class="sc-msg sc-msg-del" data-id="' +
        m._id +
        '" data-at="' +
        m.createdAt.toISOString() +
        '"><span class="sc-del-icon">🗑</span><span class="sc-del-text">このメッセージは削除されました</span></div>';
      prevFrom = null;
      continue;
    }
    // 不在着信システムメッセージ
    if (m.isMissedCall) {
      const isMine = String(m.fromUserId) === String(myId);
      const dt2 = new Date(m.createdAt);
      const timeStr2 = dt2.toLocaleTimeString("ja-JP", {
        hour: "2-digit",
        minute: "2-digit",
        timeZone: "Asia/Tokyo",
      });
      html +=
        '<div class="sc-missed-call" data-id="' +
        m._id +
        '" data-at="' +
        m.createdAt.toISOString() +
        '">' +
        '<span class="sc-missed-icon">📵</span>' +
        (isMine ? "不在着信（発信）" : "不在着信") +
        '<span class="sc-missed-time">' +
        timeStr2 +
        "</span></div>";
      prevFrom = null;
      continue;
    }
    // 通話履歴システムメッセージ
    if (m.isCallHistory) {
      const dt2 = new Date(m.createdAt);
      const timeStr2 = dt2.toLocaleTimeString("ja-JP", {
        hour: "2-digit",
        minute: "2-digit",
        timeZone: "Asia/Tokyo",
      });
      const mins = Math.floor((m.callDuration || 0) / 60);
      const secs = (m.callDuration || 0) % 60;
      const durStr = mins > 0 ? mins + "分" + secs + "秒" : secs + "秒";
      html +=
        '<div class="sc-call-history" data-id="' +
        m._id +
        '" data-at="' +
        m.createdAt.toISOString() +
        '">' +
        "<span>📞</span> 通話 — " +
        durStr +
        '<span class="sc-missed-time">' +
        timeStr2 +
        "</span></div>";
      prevFrom = null;
      continue;
    }
    const isMine = String(m.fromUserId) === String(myId);
    const senderName = isRoom
      ? memberNameMap[String(m.fromUserId)] || "不明"
      : isMine
        ? myName
        : data.targetName;
    const senderPhoto = isRoom
      ? memberPhotoMap[String(m.fromUserId)] || ""
      : isMine
        ? myPhoto || ""
        : data.targetPhoto || "";
    const initial = (senderName || "?").charAt(0).toUpperCase();
    const colorIdx = isMine
      ? 0
      : isRoom
        ? ([...String(m.fromUserId)].reduce((a, c) => a + c.charCodeAt(0), 0) %
            5) +
          1
        : 1;
    const dt = new Date(m.createdAt);
    const dateStr = dt.toLocaleDateString("ja-JP", {
      month: "long",
      day: "numeric",
      weekday: "short",
    });
    const timeStr = dt.toLocaleTimeString("ja-JP", {
      hour: "2-digit",
      minute: "2-digit",
      timeZone: "Asia/Tokyo",
    });
    if (prevDate !== dateStr) {
      html += '<div class="sc-date-div"><span>' + dateStr + "</span></div>";
      prevDate = dateStr;
      prevFrom = null;
    }
    const isCont = prevFrom === String(m.fromUserId);
    prevFrom = String(m.fromUserId);
    // スタンプメッセージ
    if (m.isSticker && m.stickerUrl) {
      html +=
        '<div class="sc-msg' +
        (isMine ? " sc-msg-mine" : "") +
        '" data-id="' +
        m._id +
        '" data-at="' +
        m.createdAt.toISOString() +
        '">' +
        '<div class="sc-av sc-av-c' +
        colorIdx +
        '"' +
        avatarClickAttrs(m.fromUserId) +
        '>' +
        avatarInner(senderName, senderPhoto) +
        "</div>" +
        '<div class="sc-msg-right"><div class="sc-msg-meta"><span class="sc-sender">' +
        escHtml(senderName) +
        '</span><span class="sc-ts">' +
        timeStr +
        "</span></div>" +
        (m.content && m.content.trim()
          ? '<div class="sc-msg-text">' +
            escAndMention(m.content, mentionNames) +
            "</div>"
          : "") +
        '<div class="sc-sticker-wrap"><img class="sc-sticker-img" src="' +
        escHtml(m.stickerUrl) +
        '" alt="' +
        escHtml(m.stickerName || "スタンプ") +
        '" title="' +
        escHtml(m.stickerName || "スタンプ") +
        '" loading="lazy"></div>' +
        "</div></div>";
      continue;
    }
    const replyBlock = m.replyPreview
      ? '<div class="sc-reply-quote"><div class="sc-reply-stripe"></div><span>' +
        escHtml(m.replyPreview.slice(0, 60)) +
        (m.replyPreview.length > 60 ? "…" : "") +
        "</span></div>"
      : "";
    const attachHtml = buildAttachmentsHtml(m.attachments || [], m._id);
    const reactHtml = buildReactHtml(m, myId, memberNameMap);
    const editedBadge = m.edited
      ? '<span class="sc-edited">（編集済み）</span>'
      : "";
    let readBadge = "";
    if (!isRoom && isMine) {
      readBadge = m.read
        ? '<span class="sc-read read" data-read="' + m._id + '">✓✓ 既読</span>'
        : '<span class="sc-read unread" data-read="' +
          m._id +
          '">✓ 未読</span>';
    } else if (isRoom && isMine) {
      const rc = (m.readBy || []).length;
      readBadge =
        rc > 0
          ? '<span class="sc-read read" data-read="' +
            m._id +
            '">既読 ' +
            rc +
            "</span>"
          : '<span class="sc-read unread" data-read="' + m._id + '"></span>';
    }
    const safeContent = escHtml(m.content || "")
      .replace(/'/g, "\\x27")
      .slice(0, 60);
    const toolbar =
      '<div class="sc-toolbar">' +
      '<button class="sc-tb" onclick="chatApp.startReply(\'' +
      m._id +
      "','" +
      safeContent +
      '\')" title="返信">↩</button>' +
      '<button class="sc-tb sc-emoji-trig" data-mid="' +
      m._id +
      '" title="リアクション">😊</button>' +
      (isMine
        ? '<button class="sc-tb" onclick="chatApp.startEdit(\'' +
          m._id +
          '\')" title="編集">✏️</button>'
        : "") +
      (isMine
        ? '<button class="sc-tb sc-tb-del" onclick="chatApp.deleteMsg(\'' +
          m._id +
          '\')" title="削除">🗑</button>'
        : "") +
      (data.githubLink
        ? '<button class="sc-tb sc-tb-gh" onclick="chatApp.sendToGithub(\'' +
          m._id +
          '\')" title="このメッセージをGitHubにコメント投稿"><i class="fa-brands fa-github"></i></button>'
        : "") +
      "</div>";
    if (isCont) {
      html +=
        '<div class="sc-msg sc-msg-cont" data-id="' +
        m._id +
        '" data-at="' +
        m.createdAt.toISOString() +
        '">' +
        toolbar +
        '<div class="sc-ts-hover">' +
        timeStr +
        "</div>" +
        '<div class="sc-body-wrap2">' +
        replyBlock +
        '<div class="sc-msg-text" data-mid="' +
        m._id +
        '">' +
        renderWithStamps(m.content || "", mentionNames) +
        "</div>" +
        editedBadge +
        attachHtml +
        reactHtml +
        readBadge +
        "</div></div>";
    } else {
      html +=
        '<div class="sc-msg" data-id="' +
        m._id +
        '" data-at="' +
        m.createdAt.toISOString() +
        '">' +
        toolbar +
        '<div class="sc-av sc-av-c' +
        colorIdx +
        '"' +
        avatarClickAttrs(m.fromUserId) +
        '>' +
        avatarInner(senderName, senderPhoto) +
        "</div>" +
        '<div class="sc-msg-right"><div class="sc-msg-meta"><span class="sc-sender">' +
        escHtml(senderName) +
        '</span><span class="sc-ts">' +
        timeStr +
        "</span></div>" +
        replyBlock +
        '<div class="sc-msg-text" data-mid="' +
        m._id +
        '">' +
        renderWithStamps(m.content || "", mentionNames) +
        "</div>" +
        editedBadge +
        attachHtml +
        reactHtml +
        readBadge +
        "</div></div>";
    }
  }
  return html;
}

function buildAttachmentsHtml(attachments, msgId) {
  if (!attachments.length) return "";
  return (
    '<div class="sc-atts">' +
    attachments
      .map((a) => {
        let type = mimeToType(a.mimeType || "");
        if (type === "file" && /\.(webm|mp4|mov|avi|mkv)$/i.test(a.url || ""))
          type = "video";
        if (type === "image")
          return (
            '<a href="' +
            a.url +
            '" target="_blank" class="sc-att-img-wrap"><img src="' +
            a.url +
            '" alt="' +
            escHtml(a.name) +
            '" class="sc-att-img" loading="lazy"></a>'
          );
        if (type === "video") {
          const sz = a.size
            ? a.size > 1048576
              ? (a.size / 1048576).toFixed(1) + "MB"
              : Math.ceil(a.size / 1024) + "KB"
            : "";
          const durSec = parseInt(a.duration, 10) || 0;
          const durStr =
            durSec > 0
              ? durSec >= 3600
                ? Math.floor(durSec / 3600) +
                  ":" +
                  String(Math.floor((durSec % 3600) / 60)).padStart(2, "0") +
                  ":" +
                  String(durSec % 60).padStart(2, "0")
                : String(Math.floor(durSec / 60)).padStart(2, "0") +
                  ":" +
                  String(durSec % 60).padStart(2, "0")
              : "";
          const durAttr = durStr ? ' data-duration="' + durStr + '"' : "";
          return (
            '<div class="sc-att-video">' +
            '<video src="' +
            a.url +
            '" controls preload="metadata" class="sc-att-video-player"' +
            durAttr +
            " onloadedmetadata=\"if(isFinite(this.duration)){var s=Math.round(this.duration);var ds=s>=3600?Math.floor(s/3600)+':'+String(Math.floor((s%3600)/60)).padStart(2,'0')+':'+String(s%60).padStart(2,'0'):String(Math.floor(s/60)).padStart(2,'0')+':'+String(s%60).padStart(2,'0');var el=this.parentNode&&this.parentNode.querySelector('.sc-att-vid-dur');if(el)el.textContent=ds;}\"" +
            "></video>" +
            '<div class="sc-att-video-info"><span class="sc-att-icon">🎬</span>' +
            '<div><div class="sc-att-name">' +
            escHtml(a.name) +
            "</div>" +
            '<div class="sc-att-size">' +
            (durStr
              ? '<span class="sc-att-vid-dur">⏱ ' +
                durStr +
                "</span>" +
                (sz ? "  " + sz : "")
              : sz) +
            "</div></div>" +
            '<a href="' +
            a.url +
            '" download="' +
            escHtml(a.name) +
            '" class="sc-att-dl-btn" title="ダウンロード">⬇</a>' +
            (msgId
              ? '<button class="sc-att-ai-btn" onclick="chatApp.openCallSummaryModal(\'' +
                msgId +
                '\')" title="AI議事録を開く">📋 AI議事録</button>'
              : "") +
            "</div></div>"
          );
        }
        const icon = type === "pdf" ? "📄" : "📎";
        const sz = a.size
          ? a.size > 1048576
            ? (a.size / 1048576).toFixed(1) + "MB"
            : Math.ceil(a.size / 1024) + "KB"
          : "";
        return (
          '<a href="' +
          a.url +
          '" target="_blank" download="' +
          escHtml(a.name) +
          '" class="sc-att-file"><span class="sc-att-icon">' +
          icon +
          '</span><div><div class="sc-att-name">' +
          escHtml(a.name) +
          '</div><div class="sc-att-size">' +
          sz +
          "</div></div></a>"
        );
      })
      .join("") +
    "</div>"
  );
}

function buildReactHtml(m, myId, nameMap) {
  nameMap = nameMap || {};
  const namesFor = (ids) =>
    (ids || []).map((id) => nameMap[String(id)] || "不明なユーザー");
  const hasEmoji = m.reactions && m.reactions.length;
  const hasStamp = m.stampReactions && m.stampReactions.length;
  if (!hasEmoji && !hasStamp)
    return '<div class="sc-reactions" data-mid="' + m._id + '"></div>';
  const emojiChips = hasEmoji
    ? m.reactions
        .map((r) => {
          const mine = (r.userIds || []).some(
            (id) => String(id) === String(myId),
          );
          const count = (r.userIds || []).length;
          const names = namesFor(r.userIds);
          const usersAttr = escHtml(JSON.stringify(names));
          const titleAttr = escHtml(names.join("、"));
          return (
            '<button class="sc-react-chip' +
            (mine ? " mine" : "") +
            '" data-emoji="' +
            r.emoji +
            '" data-users="' +
            usersAttr +
            '" title="' +
            titleAttr +
            '" onclick="chatApp.toggleReact(\'' +
            m._id +
            "','" +
            r.emoji +
            "',this)\">" +
            r.emoji +
            ' <span class="sc-react-n">' +
            count +
            "</span></button>"
          );
        })
        .join("")
    : "";
  const stampChips = hasStamp
    ? m.stampReactions
        .map((r) => {
          const mine = (r.userIds || []).some(
            (id) => String(id) === String(myId),
          );
          const count = (r.userIds || []).length;
          const safeUrl = (r.stampUrl || "").replace(/'/g, "%27");
          const safeName = (r.stampName || "")
            .replace(/'/g, "&#39;")
            .replace(/"/g, "&quot;");
          const names = namesFor(r.userIds);
          const usersAttr = escHtml(JSON.stringify(names));
          const titleAttr = escHtml(
            (r.stampName || "") + (names.length ? "：" + names.join("、") : ""),
          );
          return (
            '<button class="sc-react-chip sc-react-stamp-chip' +
            (mine ? " mine" : "") +
            '" title="' +
            titleAttr +
            '" data-users="' +
            usersAttr +
            '" onclick="chatApp.toggleStampReact(\'' +
            m._id +
            "','" +
            safeUrl +
            "','" +
            safeName +
            '\',this)"><img src="' +
            r.stampUrl +
            '" alt="' +
            safeName +
            '"><span class="sc-react-n">' +
            count +
            "</span></button>"
          );
        })
        .join("")
    : "";
  return (
    '<div class="sc-reactions" data-mid="' +
    m._id +
    '">' +
    emojiChips +
    stampChips +
    "</div>"
  );
}

function buildAddMemberModal() {
  return `<div class="sc-overlay" id="sc-modal-add-member" style="display:none" onclick="if(event.target===this)chatApp.closeModal('sc-modal-add-member')">
    <div class="sc-modal sc-modal-create-w">
        <div class="sc-modal-hd">
            <div class="sc-modal-hd-inner"><span class="sc-modal-hd-icon">👤</span><h3>メンバーを追加</h3></div>
            <button class="sc-modal-close" onclick="chatApp.closeModal('sc-modal-add-member')"><i class="fa-solid fa-xmark"></i></button>
        </div>
        <div class="sc-modal-body">
            <div class="sc-form-row">
                <div class="sc-members-hd">
                    <label>追加するメンバーを選択</label>
                    <span class="sc-sel-count" id="sc-add-sel-count" style="display:none">0人を選択中</span>
                </div>
                <div class="sc-search-field-wrap">
                    <i class="fa-solid fa-magnifying-glass sc-search-ico"></i>
                    <input type="text" id="add-member-search" class="sc-member-search" placeholder="名前・部署で検索..." oninput="chatApp.filterAddMemberUsers(this.value)">
                </div>
                <div class="sc-modal-user-list" id="sc-modal-add-member-list"></div>
            </div>
        </div>
        <div class="sc-modal-ft">
            <button class="sc-btn-cancel" onclick="chatApp.closeModal('sc-modal-add-member')">キャンセル</button>
            <button class="sc-btn-primary sc-btn-create" onclick="chatApp.submitAddMember()"><i class="fa-solid fa-user-plus"></i> 追加する</button>
        </div>
    </div>
</div>`;
}

function buildGroupCreateModal(allUsers) {
  const opts = allUsers
    .map((u) => {
      const name = u.emp ? u.emp.name : u.username;
      const dept = u.emp ? u.emp.department || "" : "";
      const initial = (name || "?").charAt(0).toUpperCase();
      return (
        '<label class="sc-member-row" onclick="chatApp.updateSelCount()">' +
        '<input type="checkbox" name="member" value="' +
        u._id +
        '" class="sc-member-cb">' +
        '<div class="sc-av sm2 sc-member-av">' +
        initial +
        "</div>" +
        '<div class="sc-member-info">' +
        '<div class="sc-member-name">' +
        escHtml(name) +
        "</div>" +
        (dept
          ? '<div class="sc-member-dept">' + escHtml(dept) + "</div>"
          : "") +
        "</div>" +
        '<span class="sc-member-check"><i class="fa-solid fa-check"></i></span>' +
        "</label>"
      );
    })
    .join("");
  return `<div class="sc-overlay" id="sc-modal-create" style="display:none" onclick="if(event.target===this)chatApp.closeModal('sc-modal-create')">
    <div class="sc-modal sc-modal-create-w">
        <div class="sc-modal-hd">
            <div class="sc-modal-hd-inner"><span class="sc-modal-hd-icon">👥</span><h3>グループチャットを作成</h3></div>
            <button class="sc-modal-close" onclick="chatApp.closeModal('sc-modal-create')"><i class="fa-solid fa-xmark"></i></button>
        </div>
        <div class="sc-modal-body">
            <div class="sc-form-row-inline">
                <div class="sc-form-row sc-form-icon-col">
                    <label>アイコン</label>
                    <input type="text" id="room-icon" value="💬" maxlength="4" class="sc-icon-input">
                </div>
                <div class="sc-form-row" style="flex:1">
                    <label>グループ名 <span class="sc-required">*</span></label>
                    <input type="text" id="room-name" placeholder="例: プロジェクトチーム" maxlength="50">
                </div>
            </div>
            <div class="sc-form-row">
                <label>説明（任意）</label>
                <input type="text" id="room-desc" placeholder="グループの説明を入力..." maxlength="200">
            </div>
            <div class="sc-form-row">
                <div class="sc-members-hd">
                    <label>メンバーを追加</label>
                    <span class="sc-sel-count" id="sc-sel-count" style="display:none">0人を選択中</span>
                </div>
                <div class="sc-search-field-wrap">
                    <i class="fa-solid fa-magnifying-glass sc-search-ico"></i>
                    <input type="text" id="modal-user-search" class="sc-member-search" placeholder="名前・部署で検索..." oninput="chatApp.filterModalUsers(this.value)">
                </div>
                <div class="sc-modal-user-list" id="sc-modal-user-list">${opts}</div>
            </div>
        </div>
        <div class="sc-modal-ft">
            <button class="sc-btn-cancel" onclick="chatApp.closeModal('sc-modal-create')">キャンセル</button>
            <button class="sc-btn-primary sc-btn-create" onclick="chatApp.createRoom()"><i class="fa-solid fa-plus"></i> 作成する</button>
        </div>
    </div>
</div>`;
}

function buildRoomSettingsModal() {
  return `<div class="sc-overlay" id="sc-modal-room-settings" style="display:none" onclick="if(event.target===this)chatApp.closeModal('sc-modal-room-settings')">
    <div class="sc-modal">
        <div class="sc-modal-hd"><h3>グループ設定</h3><button onclick="chatApp.closeModal('sc-modal-room-settings')">×</button></div>
        <div class="sc-modal-body">
            <div class="sc-form-row"><label>グループ名</label><input type="text" id="room-edit-name" maxlength="50"></div>
            <div class="sc-form-row"><label>説明</label><input type="text" id="room-edit-desc" maxlength="200"></div>
            <div class="sc-form-row"><label>アイコン絵文字</label><input type="text" id="room-edit-icon" maxlength="4" style="width:60px"></div>
        </div>
        <div class="sc-modal-ft">
            <button class="sc-btn-cancel" onclick="chatApp.closeModal('sc-modal-room-settings')">キャンセル</button>
            <button class="sc-btn-primary" onclick="chatApp.saveRoomSettings()">保存</button>
        </div>
    </div>
</div>`;
}

function chatStyles() {
  return `<style>
/* ── Enterprise Chat UI ── */
:root {
  --c-side-bg:#1a1d27;--c-side-hd:#0f1117;--c-side-border:rgba(255,255,255,.07);
  --c-side-row-hover:rgba(255,255,255,.06);--c-side-row-active:rgba(99,102,241,.22);
  --c-side-text:#9ba3b8;--c-side-text-bright:#dde2f0;--c-side-label:#4b5268;
  --c-accent:#6366f1;--c-accent-dark:#4f46e5;--c-accent-light:#818cf8;
  --c-green:#22c55e;--c-amber:#f59e0b;--c-red:#ef4444;--c-gray-muted:#6b7280;
  --c-main-bg:#ffffff;--c-main-surface:#f8f9fc;--c-border:#e5e7ef;
  --c-text-primary:#111827;--c-text-secondary:#6b7280;--c-text-muted:#9ca3af;
  --c-msg-hover:#f3f4f8;--c-input-border:#d1d5db;--c-input-focus:#6366f1;
  --radius-sm:6px;--radius-md:8px;--radius-lg:12px;--radius-xl:16px;
  --shadow-sm:0 1px 3px rgba(0,0,0,.08);--shadow-md:0 4px 16px rgba(0,0,0,.1);
  --shadow-lg:0 8px 32px rgba(0,0,0,.15);
}

/* ── チャット専用：アプリUI を非表示にしてチャットをフルスクリーン化 ── */
#main-sidebar,
.topbar,
.sidebar-overlay,
#cb-fab,
#cb-panel { display: none !important; }
html, body { overflow: hidden !important; }

/* ── Root：position:fixed でビューポート全体を完全に占有（flex連鎖に依存しない） ── */
.sc-root {
  position: fixed !important;
  inset: 0 !important;
  z-index: 9000 !important;
  display: flex !important;
  overflow: hidden !important;
  font-family: 'Inter','Segoe UI',system-ui,-apple-system,sans-serif;
  -webkit-font-smoothing: antialiased;
  background: var(--c-side-bg);
}

/* ── Sidebar（デスクトップ：常時表示） ── */
.sc-side{width:268px;min-width:268px;background:var(--c-side-bg);display:flex;flex-direction:column;overflow:hidden;flex-shrink:0;border-right:1px solid var(--c-side-border)}
.sc-side-hd{padding:0 12px 0 14px;height:56px;border-bottom:1px solid var(--c-side-border);display:flex;align-items:center;gap:8px;flex-shrink:0;background:var(--c-side-hd)}
.sc-ws-name{color:var(--c-side-text-bright);font-weight:700;font-size:.82rem;letter-spacing:-.01em;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sc-back-btn{display:flex;align-items:center;justify-content:center;width:30px;height:30px;border-radius:var(--radius-sm);background:rgba(255,255,255,.05);border:1px solid rgba(255,255,255,.08);color:var(--c-side-label);text-decoration:none;transition:.15s;flex-shrink:0}
.sc-back-btn:hover{background:rgba(255,255,255,.1);color:var(--c-side-text-bright);border-color:rgba(255,255,255,.18)}
.sc-back-btn i{font-size:.75rem}
.sc-me-row{display:flex;align-items:center;gap:10px;padding:10px 14px;border-bottom:1px solid var(--c-side-border);flex-shrink:0}
.sc-me-info{flex:1;min-width:0}
.sc-me-name{color:var(--c-side-text-bright);font-size:.8rem;font-weight:600;display:block;margin-bottom:5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sc-st-btns{display:flex;gap:3px;flex-wrap:wrap}
.sc-st-btn{display:flex;align-items:center;gap:3px;padding:2px 8px;border-radius:20px;border:1px solid rgba(255,255,255,.08);background:transparent;color:var(--c-side-label);font-size:.68rem;cursor:pointer;transition:.15s;font-weight:500}
.sc-st-btn:hover{background:rgba(255,255,255,.07);color:var(--c-side-text-bright);border-color:rgba(255,255,255,.15)}
.sc-st-btn.active{background:rgba(99,102,241,.25);color:var(--c-accent-light);border-color:rgba(99,102,241,.5)}
.sc-btn-pip{display:inline-block;width:6px;height:6px;border-radius:50%;flex-shrink:0}
.sc-search-wrap{padding:10px 10px 6px;flex-shrink:0}
.sc-search-inp{width:100%;box-sizing:border-box;background:rgba(255,255,255,.05);border:1px solid rgba(255,255,255,.09);border-radius:var(--radius-md);color:var(--c-side-text-bright);padding:7px 10px 7px 32px;font-size:.79rem;outline:none;transition:.2s;background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' fill='%236b7280' viewBox='0 0 16 16'%3E%3Cpath d='M11.742 10.344a6.5 6.5 0 1 0-1.397 1.398l3.85 3.85a1 1 0 0 0 1.415-1.415l-3.868-3.833zm-5.242 1.406a5 5 0 1 1 0-10 5 5 0 0 1 0 10z'/%3E%3C/svg%3E");background-repeat:no-repeat;background-position:10px center}
.sc-search-inp::placeholder{color:var(--c-side-label)}.sc-search-inp:focus{border-color:rgba(99,102,241,.5);background:rgba(255,255,255,.07)}
/* ── サイドバー スクロール領域 ── */
.sc-side-scroll{flex:1;overflow-y:auto;display:flex;flex-direction:column;min-height:0}
.sc-side-scroll::-webkit-scrollbar{width:3px}.sc-side-scroll::-webkit-scrollbar-thumb{background:rgba(255,255,255,.1);border-radius:3px}
.sc-side-sec{display:flex;align-items:center;justify-content:space-between;padding:14px 16px 5px;flex-shrink:0}
.sc-sec-label{color:var(--c-side-label);font-size:.66rem;font-weight:700;text-transform:uppercase;letter-spacing:.09em}
.sc-sec-btn{background:none;border:none;color:var(--c-side-label);cursor:pointer;font-size:.9rem;line-height:1;padding:3px 6px;border-radius:4px;transition:.15s;display:flex;align-items:center;justify-content:center}
.sc-sec-btn:hover{color:var(--c-side-text-bright);background:rgba(255,255,255,.08)}
.sc-nav-list{padding:2px 6px 8px}
.sc-nav-row{display:flex;align-items:center;gap:9px;padding:7px 9px;border-radius:var(--radius-sm);text-decoration:none;color:var(--c-side-text);font-size:.83rem;transition:.12s;position:relative}
.sc-nav-row:hover{background:var(--c-side-row-hover);color:var(--c-side-text-bright)}
.sc-nav-row.active{background:var(--c-side-row-active);color:var(--c-side-text-bright)}
.sc-nav-row.active::before{content:'';position:absolute;left:0;top:20%;bottom:20%;width:3px;background:var(--c-accent);border-radius:0 2px 2px 0}
.sc-nav-info{flex:1;min-width:0;display:flex;flex-direction:column;gap:1px}
.sc-nav-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:.82rem;font-weight:500}
.sc-nav-sub{font-size:.69rem;color:var(--c-side-label);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sc-badge{background:var(--c-accent);color:#fff;border-radius:10px;padding:1px 7px;font-size:.66rem;font-weight:700;min-width:18px;text-align:center;flex-shrink:0;letter-spacing:.02em}
.sc-empty-row{color:var(--c-side-label);font-size:.75rem;padding:8px 12px;font-style:italic}
.sc-room-icon{width:28px;height:28px;display:flex;align-items:center;justify-content:center;font-size:.95rem;border-radius:var(--radius-sm);background:rgba(255,255,255,.07);flex-shrink:0}

/* ── Avatars ── */
.sc-av-wrap{position:relative;flex-shrink:0;width:36px;height:36px}
.sc-av-wrap.sm{width:28px;height:28px}
.sc-av{width:36px;height:36px;border-radius:50%;background:#374151;color:#f9fafb;display:flex;align-items:center;justify-content:center;font-weight:700;font-size:.875rem;flex-shrink:0;user-select:none;letter-spacing:-.01em;overflow:hidden}
.sc-av img{width:100%;height:100%;object-fit:cover;display:block}
.sc-av.sm,.sc-av.sm2{width:28px;height:28px;font-size:.74rem}
.sc-av-me{background:#4f46e5!important;color:#e0e7ff!important}
.sc-av-target{background:#0f766e!important;color:#ccfbf1!important}
.sc-av-lg{width:56px;height:56px;font-size:1.5rem}
.sc-av-c0{background:#374151}.sc-av-c1{background:#0f766e;color:#ccfbf1}.sc-av-c2{background:#1d4ed8;color:#bfdbfe}
.sc-av-c3{background:#15803d;color:#bbf7d0}.sc-av-c4{background:#7c3aed;color:#ddd6fe}.sc-av-c5{background:#b45309;color:#fde68a}
.sc-pip{position:absolute;bottom:-1px;right:-1px;width:10px;height:10px;border-radius:50%;border:2px solid var(--c-side-bg)}
.sc-av-wrap:not(.sm) .sc-pip{width:11px;height:11px}
.sc-main-hd .sc-pip{border-color:#fff}
.pip-online{background:var(--c-green)}.pip-break{background:var(--c-amber)}.pip-offline{background:#6b7280}
.sc-btn-pip.pip-online{background:var(--c-green)}.sc-btn-pip.pip-break{background:var(--c-amber)}.sc-btn-pip.pip-offline{background:#6b7280}

/* ── Main area ── */
.sc-main{flex:1;display:flex;flex-direction:column;overflow:hidden;background:var(--c-main-bg);min-height:0;min-width:0}
.sc-welcome{display:flex;flex-direction:column;align-items:center;justify-content:center;flex:1;color:var(--c-text-secondary);text-align:center;padding:20px}
.sc-welcome-icon{font-size:3rem;margin-bottom:12px}.sc-welcome h2{margin:0 0 8px;color:var(--c-text-primary);font-size:1.3rem}.sc-welcome p{margin:0;font-size:.87rem;line-height:1.7}

/* ── Home screen ── */
.ch-home{padding:28px 32px;overflow-y:auto;flex:1;background:var(--c-main-surface)}
.ch-home-hd{display:flex;align-items:center;gap:14px;margin-bottom:24px;padding-bottom:20px;border-bottom:1px solid var(--c-border)}
.ch-home-icon{font-size:2rem;width:48px;height:48px;display:flex;align-items:center;justify-content:center;background:linear-gradient(135deg,#6366f1,#8b5cf6);border-radius:var(--radius-lg);box-shadow:0 4px 12px rgba(99,102,241,.3)}
.ch-home-title{font-size:1.25rem;font-weight:700;color:var(--c-text-primary);letter-spacing:-.02em}
.ch-home-sub{font-size:.83rem;color:var(--c-text-secondary);margin-top:2px}
.ch-section-label{font-size:.7rem;font-weight:700;letter-spacing:.07em;text-transform:uppercase;color:var(--c-text-muted);margin:20px 0 8px;display:flex;align-items:center;gap:6px}
.ch-section-label::after{content:'';flex:1;height:1px;background:var(--c-border)}
.ch-cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(230px,1fr));gap:10px}
.ch-card{display:flex;align-items:center;gap:12px;padding:12px 14px;background:#fff;border:1px solid var(--c-border);border-radius:var(--radius-lg);text-decoration:none;color:inherit;transition:.18s;position:relative;box-shadow:var(--shadow-sm)}
.ch-card:hover{border-color:var(--c-accent);box-shadow:0 4px 16px rgba(99,102,241,.12);transform:translateY(-1px)}
.ch-av-wrap{position:relative;flex-shrink:0}
.ch-av{width:38px;height:38px;border-radius:50%;background:linear-gradient(135deg,#6366f1,#8b5cf6);color:#fff;font-size:.875rem;font-weight:700;display:flex;align-items:center;justify-content:center;overflow:hidden}
.ch-av img{width:100%;height:100%;object-fit:cover;display:block}
.ch-av.sm{width:28px;height:28px;font-size:.75rem}
.ch-pip{position:absolute;bottom:0;right:0;width:9px;height:9px;border-radius:50%;border:2px solid var(--c-main-surface)}
.ch-room-icon{width:38px;height:38px;border-radius:var(--radius-md);background:linear-gradient(135deg,#e0e7ff,#c7d2fe);display:flex;align-items:center;justify-content:center;font-size:1.15rem;flex-shrink:0}
.ch-info{flex:1;min-width:0}
.ch-name{font-size:.85rem;font-weight:600;color:var(--c-text-primary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ch-dept{font-size:.7rem;color:var(--c-text-muted);margin-left:6px;font-weight:400}
.ch-preview{font-size:.75rem;color:var(--c-text-secondary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-top:2px}
.ch-badge{background:var(--c-red);color:#fff;border-radius:10px;font-size:.68rem;font-weight:700;padding:1px 7px;flex-shrink:0}
.ch-online-row{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:4px}
.ch-online-chip{display:flex;align-items:center;gap:6px;padding:5px 12px;background:#f0fdf4;border:1px solid #86efac;border-radius:20px;text-decoration:none;color:#15803d;font-size:.77rem;font-weight:500;transition:.15s}
.ch-online-chip:hover{background:#dcfce7;border-color:#4ade80;transform:translateY(-1px)}
.ch-empty-sub{font-size:.82rem;color:var(--c-text-muted);padding:8px 0}
.ch-empty{text-align:center;padding:48px 20px;color:var(--c-text-secondary)}
.ch-more-link{font-size:.78rem;color:var(--c-accent);text-decoration:none;font-weight:500}
.ch-more-link:hover{color:var(--c-accent-dark)}

/* ── Chat header ── */
.sc-main-hd{display:flex;align-items:center;justify-content:space-between;padding:0 20px;height:56px;border-bottom:1px solid var(--c-border);background:#fff;flex-shrink:0;gap:12px;box-shadow:0 1px 0 var(--c-border)}
.sc-hd-left{display:flex;align-items:center;gap:10px}
.sc-hd-name{font-weight:700;font-size:.9375rem;color:var(--c-text-primary);line-height:1.2;letter-spacing:-.01em}
.sc-hd-sub{font-size:.55rem;color:var(--c-text-secondary);margin-top:1px}
.sc-hd-actions{display:flex;align-items:center;gap:4px}
.sc-hd-btn{width:34px;height:34px;border:none;background:transparent;border-radius:var(--radius-sm);cursor:pointer;color:var(--c-text-secondary);font-size:.875rem;display:flex;align-items:center;justify-content:center;transition:.15s}
.sc-hd-btn:hover{background:var(--c-main-surface);color:var(--c-text-primary)}
.sc-gh-banner{display:flex;align-items:center;gap:10px;padding:8px 20px;background:#f6f8fa;border-bottom:1px solid var(--c-border);font-size:.8rem;color:#24292f;flex-wrap:wrap}
.sc-gh-banner i.fa-brands{font-size:1rem}
.sc-gh-banner span{flex:1;min-width:120px;font-weight:600}
.sc-gh-banner-btn{display:inline-flex;align-items:center;gap:4px;padding:4px 10px;border-radius:6px;font-size:.75rem;font-weight:600;text-decoration:none;background:#24292f;color:#fff;white-space:nowrap}
.sc-gh-banner-btn:hover{background:#1b1f23;color:#fff}
.sc-tb-gh{color:#24292f!important}
.sc-tb-gh:hover{background:#eef1f4!important}
.sc-hd-search{display:flex;align-items:center;gap:6px;background:var(--c-main-surface);border:1px solid var(--c-border);border-radius:var(--radius-md);padding:5px 10px;transition:.2s}
.sc-hd-search:focus-within{border-color:var(--c-accent);box-shadow:0 0 0 3px rgba(99,102,241,.1)}
.sc-hd-search i{color:var(--c-text-muted);font-size:.75rem}
.sc-hd-search input{border:none;background:transparent;outline:none;font-size:.78rem;color:var(--c-text-primary);width:130px}
.sc-hd-search input::placeholder{color:var(--c-text-muted)}
.sc-room-icon-lg{font-size:1.6rem;width:40px;height:40px;display:flex;align-items:center;justify-content:center;background:linear-gradient(135deg,#e0e7ff,#c7d2fe);border-radius:var(--radius-md)}
.sc-room-icon-xl{font-size:2.8rem;margin-bottom:12px}

/* ── Typing & thread ── */
.sc-typing-bar{height:20px;padding:0 20px;font-size:.72rem;color:var(--c-text-muted);font-style:italic;flex-shrink:0;display:flex;align-items:center}
.sc-thread-start{display:flex;flex-direction:column;align-items:flex-start;padding:32px 20px 16px;border-bottom:1px solid var(--c-border);flex-shrink:0;background:linear-gradient(to bottom,var(--c-main-surface),var(--c-main-bg))}
.sc-thread-name{font-size:1.25rem;font-weight:800;color:var(--c-text-primary);margin:10px 0 2px;letter-spacing:-.02em}
.sc-thread-sub{font-size:.62rem;color:var(--c-text-secondary);margin-bottom:4px}
.sc-thread-desc{font-size:.83rem;color:var(--c-text-secondary);margin:4px 0 0;line-height:1.6}

/* ── Messages ── */
.sc-body-wrap{flex:1;display:flex;overflow:hidden;min-height:0}
.sc-messages{flex:1;overflow-y:auto;padding-bottom:8px;display:flex;flex-direction:column;min-height:0}
.sc-messages::-webkit-scrollbar{width:5px}.sc-messages::-webkit-scrollbar-thumb{background:#d1d5db;border-radius:3px}
.sc-date-div{display:flex;align-items:center;margin:16px 20px 8px;gap:10px;flex-shrink:0}
.sc-date-div::before,.sc-date-div::after{content:'';flex:1;height:1px;background:var(--c-border)}
.sc-date-div span{font-size:.68rem;color:var(--c-text-muted);font-weight:600;white-space:nowrap;padding:0 6px;background:#fff;border:1px solid var(--c-border);border-radius:20px}
.sc-msg{display:flex;gap:10px;padding:5px 20px;position:relative;transition:background .1s}
.sc-msg:hover{background:var(--c-msg-hover)}.sc-msg:hover .sc-toolbar{opacity:1;pointer-events:all}
.sc-msg-cont{padding:2px 20px 2px 66px}
.sc-msg-del{display:flex;align-items:center;gap:8px;padding:5px 20px;color:var(--c-text-muted);font-style:italic;font-size:.8rem}
.sc-msg-right{flex:1;min-width:0}.sc-body-wrap2{flex:1;min-width:0}
.sc-msg-meta{display:flex;align-items:baseline;gap:8px;margin-bottom:2px}
.sc-sender{font-weight:700;font-size:.875rem;color:var(--c-text-primary);letter-spacing:-.01em}
.sc-ts{font-size:.68rem;color:var(--c-text-muted)}
.sc-ts-hover{position:absolute;left:20px;top:50%;transform:translateY(-50%);width:36px;text-align:center;font-size:.64rem;color:var(--c-text-muted);opacity:0;pointer-events:none}
.sc-msg-cont:hover .sc-ts-hover{opacity:1}
.sc-msg-text{font-size:.875rem;color:var(--c-text-primary);line-height:1.65;word-break:break-word;white-space:pre-wrap}
.sc-msg-text[contenteditable="true"]{background:#fffbeb;border:1.5px solid var(--c-amber);border-radius:var(--radius-sm);padding:4px 8px;outline:none}
.sc-edited{font-size:.66rem;color:var(--c-text-muted);margin-left:4px}
.sc-read{font-size:.67rem;display:block;text-align:right;min-height:14px;margin-top:1px}
.sc-read.read{color:var(--c-accent)}.sc-read.unread{color:var(--c-text-muted)}
.sc-reply-quote{display:flex;align-items:stretch;gap:8px;margin-bottom:5px;max-width:440px;background:var(--c-main-surface);border-radius:0 var(--radius-sm) var(--radius-sm) 0;padding:4px 10px 4px 0;overflow:hidden}
.sc-reply-stripe{width:3px;border-radius:3px;background:var(--c-accent);flex-shrink:0}
.sc-reply-quote span{font-size:.76rem;color:var(--c-text-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:0 0 0 8px}

/* ── Attachments ── */
.sc-atts{display:flex;flex-wrap:wrap;gap:8px;margin-top:6px}
.sc-att-img{max-width:300px;max-height:220px;border-radius:var(--radius-md);display:block;border:1px solid var(--c-border);cursor:zoom-in;transition:opacity .15s}
.sc-att-img:hover{opacity:.9}
.sc-att-file{display:flex;align-items:center;gap:10px;padding:9px 14px;background:var(--c-main-surface);border:1px solid var(--c-border);border-radius:var(--radius-md);text-decoration:none;color:var(--c-text-primary);transition:.15s;max-width:270px}
.sc-att-file:hover{background:#f0f1f8;border-color:var(--c-accent)}.sc-att-icon{font-size:1.4rem;flex-shrink:0}
.sc-att-name{font-size:.8rem;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:175px}
.sc-att-size{font-size:.67rem;color:var(--c-text-muted)}

/* ── Reactions ── */
.sc-reactions{display:flex;flex-wrap:wrap;gap:4px;margin-top:5px;min-height:4px}
.sc-react-chip{display:flex;align-items:center;gap:3px;padding:2px 9px;border-radius:12px;border:1px solid var(--c-border);background:var(--c-main-surface);font-size:.78rem;cursor:pointer;transition:.15s;font-weight:500}
.sc-react-chip:hover{background:#e0e7ff;border-color:var(--c-accent-light)}
.sc-react-chip.mine{background:#e0e7ff;border-color:var(--c-accent);color:var(--c-accent-dark)}
.sc-react-users-pop{background:#fff;border:1px solid var(--c-border);border-radius:8px;box-shadow:0 4px 16px rgba(0,0,0,.15);padding:8px 10px;min-width:140px;max-width:220px;max-height:220px;overflow-y:auto;font-size:.78rem}
.sc-react-users-title{font-weight:600;color:#6b7280;margin-bottom:4px;font-size:.72rem}
.sc-react-users-item{padding:2px 0;color:var(--c-text-primary);word-break:break-word}
.sc-react-n{font-size:.69rem;color:var(--c-text-secondary);font-weight:600}
.sc-react-stamp-chip{padding:2px 7px}
.sc-react-stamp-chip img{width:24px;height:24px;object-fit:contain;border-radius:4px;vertical-align:middle}

/* ── Message toolbar ── */
.sc-toolbar{position:absolute;top:-16px;right:20px;display:flex;gap:1px;background:#fff;border:1px solid var(--c-border);border-radius:var(--radius-md);padding:3px 4px;box-shadow:var(--shadow-md);opacity:0;pointer-events:none;z-index:10;transition:opacity .12s}
.sc-tb{width:28px;height:28px;border:none;background:transparent;border-radius:var(--radius-sm);cursor:pointer;font-size:.8rem;display:flex;align-items:center;justify-content:center;transition:.12s}
.sc-tb:hover{background:var(--c-main-surface)}.sc-tb-del:hover{background:#fef2f2;color:var(--c-red)}

/* ── Reply bar ── */
.sc-reply-bar{display:flex;align-items:center;gap:8px;padding:6px 20px;flex-shrink:0;background:#f0f1f8;border-top:1px solid var(--c-border)}
.sc-reply-icon{font-size:.88rem;color:var(--c-accent)}.sc-reply-txt{font-size:.79rem;color:var(--c-text-secondary);flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sc-reply-close{background:none;border:none;cursor:pointer;color:var(--c-text-muted);font-size:.95rem;padding:2px 6px;border-radius:4px}
.sc-reply-close:hover{color:var(--c-text-primary);background:var(--c-border)}

/* ── Emoji picker ── */
.sc-emoji-picker{position:fixed;z-index:9999;background:#fff;border:1px solid var(--c-border);border-radius:var(--radius-lg);box-shadow:var(--shadow-lg);display:none;flex-direction:column;width:320px;max-height:460px;overflow:hidden}
.sc-ep-tabs{display:flex;border-bottom:1px solid var(--c-border);background:#f8fafc;flex-shrink:0}
.sc-ep-tab{flex:1;padding:7px 6px;font-size:.75rem;font-weight:600;border:none;background:transparent;cursor:pointer;color:var(--c-text-secondary);border-bottom:2px solid transparent;transition:.12s;white-space:nowrap}
.sc-ep-tab.active{color:var(--c-accent);border-bottom-color:var(--c-accent);background:#fff}
.sc-ep-tab:hover:not(.active){background:#f1f5f9}
.sc-ep-body{overflow-y:auto;padding:8px}
.sc-ep-panel{display:flex;flex-wrap:wrap;gap:3px}
.sc-ep-panel.sc-ep-hidden{display:none!important}
.sc-emoji-btn{border:none;background:transparent;border-radius:var(--radius-sm);font-size:.82rem;cursor:pointer;display:flex;align-items:center;justify-content:center;transition:.12s;padding:4px 5px;min-width:32px;height:32px;white-space:nowrap;line-height:1.2}
.sc-emoji-btn:hover{background:var(--c-main-surface);transform:scale(1.08)}
.sc-ep-stamp-panel{padding:0;width:100%;box-sizing:border-box}
.sc-ep-panel.sc-ep-stamp-panel{display:block}
.sc-ep-stamp-grid{display:grid;grid-template-columns:repeat(4,1fr);gap:6px;padding:2px 0 6px}
.sc-ep-stamp-item{display:flex;flex-direction:column;align-items:center;gap:3px;cursor:pointer;border-radius:8px;padding:6px 4px;border:2px solid transparent;transition:all .15s}
.sc-ep-stamp-item:hover{background:var(--c-main-surface);border-color:var(--c-accent);transform:scale(1.06)}
.sc-ep-stamp-item img{width:52px;height:52px;object-fit:contain;border-radius:6px}
.sc-ep-stamp-item span{font-size:.6rem;color:var(--c-text-muted);text-overflow:ellipsis;overflow:hidden;white-space:nowrap;max-width:62px;text-align:center}
.sc-ep-stamp-loading{text-align:center;color:#9ca3af;font-size:.8rem;padding:20px}
.sc-ep-stamp-add{border:1px dashed var(--c-border);background:transparent;border-radius:var(--radius-md);padding:3px 8px;font-size:.64rem;cursor:pointer;color:var(--c-text-secondary);margin-bottom:4px}
.sc-ep-stamp-add:hover{border-color:var(--c-accent);color:var(--c-accent);background:#f0f1f8}
.sc-ep-stamp-scope{font-size:.44rem;line-height:1;opacity:.7;margin-top:0}
.sc-ep-stamp-section-label{font-size:.68rem;font-weight:700;color:var(--c-text-secondary);padding:8px 2px 4px;letter-spacing:.03em;display:flex;align-items:center;gap:4px}
.sc-ep-stamp-section-label:first-child{padding-top:2px}
.sc-ep-stamp-cat-label{font-size:.58rem;font-weight:600;color:var(--c-text-muted);padding:4px 2px 2px;border-bottom:1px solid var(--c-border);margin-bottom:3px;margin-top:2px}

/* ── Input area ── */
.sc-input-area{padding:10px 20px 14px;flex-shrink:0;background:#fff;border-top:1px solid var(--c-border)}
.sc-input-tools{display:flex;gap:2px;margin-bottom:6px}
.sc-tool-btn{width:30px;height:30px;border:none;background:transparent;border-radius:var(--radius-sm);cursor:pointer;font-size:.88rem;color:var(--c-text-secondary);display:flex;align-items:center;justify-content:center;transition:.12s}
.sc-tool-btn:hover{background:var(--c-main-surface);color:var(--c-accent)}
.sc-file-preview-area{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:6px}
.sc-fp{position:relative}
.sc-fp img{width:60px;height:60px;object-fit:cover;border-radius:var(--radius-sm);border:1px solid var(--c-border)}
.sc-fp .sc-fp-card{width:115px;padding:5px 8px;background:var(--c-main-surface);border:1px solid var(--c-border);border-radius:var(--radius-sm);font-size:.72rem;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sc-fp-rm{position:absolute;top:-5px;right:-5px;width:16px;height:16px;border-radius:50%;background:#374151;color:#fff;font-size:.6rem;border:none;cursor:pointer;display:flex;align-items:center;justify-content:center}
.sc-input-box{display:flex;align-items:flex-end;border:1.5px solid var(--c-input-border);border-radius:var(--radius-lg);overflow:hidden;background:#fff;transition:border-color .2s,box-shadow .2s}
.sc-input-box.drag-over{border-color:var(--c-accent);box-shadow:0 0 0 3px rgba(99,102,241,.15)}
.sc-input-box:focus-within{border-color:var(--c-accent);box-shadow:0 0 0 3px rgba(99,102,241,.12)}
.sc-input-box #sc-msg-input{flex:1;padding:10px 12px;border:none;outline:none;font-size:.875rem;font-family:inherit;line-height:1.5;min-height:38px;max-height:160px;overflow-y:auto;background:transparent;color:var(--c-text-primary);white-space:pre-wrap;word-break:break-word;cursor:text}
.sc-input-box #sc-msg-input:empty::before{content:attr(data-placeholder);color:var(--c-text-muted);pointer-events:none}
.sc-input-stamp-inline{width:32px;height:32px;object-fit:contain;vertical-align:middle;border-radius:4px;margin:0 2px;cursor:default}
.sc-inline-stamp{width:36px;height:36px;object-fit:contain;vertical-align:middle;border-radius:4px;margin:0 2px}
.sc-mention{color:#2563eb;font-weight:700;background:rgba(37,99,235,.09);padding:0 3px;border-radius:4px}
.sc-mention-me{color:#b45309;background:rgba(245,158,11,.18)}
.sc-mention-dd{position:absolute;z-index:4000;min-width:180px;max-width:280px;max-height:320px;overflow-y:auto;background:#fff;border:1px solid #d7dde6;border-radius:8px;box-shadow:0 10px 30px -8px rgba(15,23,42,.25);display:none;padding:4px}
.sc-mention-item{padding:7px 10px;font-size:.85rem;border-radius:6px;cursor:pointer;color:#1f2937;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;display:flex;align-items:center;gap:8px}
.sc-mention-item.active,.sc-mention-item:hover{background:#eef2ff;color:#1d4ed8}
.sc-mention-item-ava{display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;border-radius:50%;background:#dbeafe;color:#1d4ed8;font-size:.7rem;font-weight:700;flex-shrink:0}
.sc-mention-item-all .sc-mention-item-ava{background:#fef3c7;color:#b45309}
.sc-mention-chip{display:inline-block;color:#2563eb;font-weight:700;background:rgba(37,99,235,.12);padding:0 4px;border-radius:4px;cursor:default;user-select:none}
.sc-mention-chip-all{color:#b45309;background:rgba(245,158,11,.18)}
.sc-send-btn{width:36px;height:36px;margin:5px;border-radius:var(--radius-md);border:none;background:var(--c-accent);color:#fff;cursor:pointer;font-size:.82rem;display:flex;align-items:center;justify-content:center;transition:.15s;flex-shrink:0}
.sc-send-btn:disabled{background:#d1d5db;cursor:default}.sc-send-btn:not(:disabled):hover{background:var(--c-accent-dark);transform:scale(1.05)}
.sc-input-hint{font-size:.67rem;color:var(--c-text-muted);text-align:right;padding-top:4px}

/* ── Member panel ── */
.sc-member-panel{width:230px;min-width:230px;border-left:1px solid var(--c-border);display:flex;flex-direction:column;background:#fff;overflow:hidden}
.sc-member-hd{display:flex;align-items:center;justify-content:space-between;padding:0 16px;height:56px;border-bottom:1px solid var(--c-border);font-weight:700;font-size:.875rem;color:var(--c-text-primary)}
.sc-member-hd button{background:none;border:none;cursor:pointer;color:var(--c-text-muted);font-size:1rem;padding:4px 6px;border-radius:4px}
.sc-member-hd button:hover{background:var(--c-main-surface);color:var(--c-text-primary)}
.sc-member-list{flex:1;overflow-y:auto;padding:8px}
.sc-member-row{display:flex;align-items:center;gap:8px;padding:6px 8px;border-radius:var(--radius-sm)}
.sc-member-row:hover{background:var(--c-main-surface)}
.sc-member-kick{margin-left:auto;background:none;border:none;cursor:pointer;color:var(--c-text-muted);font-size:.78rem;padding:3px 6px;border-radius:4px}
.sc-member-kick:hover{background:#fef2f2;color:var(--c-red)}
.sc-member-add{padding:10px;border-top:1px solid var(--c-border)}
.sc-add-btn{width:100%;padding:8px;border:1.5px dashed var(--c-border);background:transparent;border-radius:var(--radius-md);cursor:pointer;font-size:.79rem;color:var(--c-text-secondary);display:flex;align-items:center;gap:6px;justify-content:center;transition:.15s}
.sc-add-btn:hover{border-color:var(--c-accent);color:var(--c-accent);background:#f0f1f8}

/* ── Modals ── */
.sc-overlay{position:fixed;inset:0;background:rgba(17,24,39,.5);z-index:9500;display:flex;align-items:center;justify-content:center;padding:20px;backdrop-filter:blur(2px)}
.sc-modal{background:#fff;border-radius:var(--radius-xl);width:100%;max-width:496px;max-height:82vh;display:flex;flex-direction:column;box-shadow:0 20px 60px rgba(0,0,0,.2)}
.sc-modal-create-w{max-width:520px}
.sc-modal-hd{display:flex;align-items:center;justify-content:space-between;padding:18px 22px;border-bottom:1px solid var(--c-border)}
.sc-modal-hd h3{margin:0;font-size:1rem;color:var(--c-text-primary);font-weight:700;letter-spacing:-.01em}
.sc-modal-hd-inner{display:flex;align-items:center;gap:10px}
.sc-modal-hd-icon{font-size:1.2rem;line-height:1}
.sc-modal-close{background:none;border:none;cursor:pointer;width:30px;height:30px;display:flex;align-items:center;justify-content:center;border-radius:6px;color:var(--c-text-muted);font-size:.85rem;transition:.15s;flex-shrink:0}
.sc-modal-close:hover{background:#f3f4f6;color:var(--c-text-primary)}
.sc-modal-body{flex:1;overflow-y:auto;padding:18px 22px;display:flex;flex-direction:column;gap:16px}
.sc-modal-ft{display:flex;justify-content:flex-end;gap:10px;padding:16px 22px;border-top:1px solid var(--c-border)}
.sc-form-row{display:flex;flex-direction:column;gap:6px}.sc-form-row label{font-size:.8rem;font-weight:600;color:#374151}
.sc-form-row-inline{display:flex;gap:12px;align-items:flex-start}
.sc-form-icon-col{flex-shrink:0;width:80px}
.sc-icon-input{width:100%!important;text-align:center;font-size:1.4rem!important;padding:8px 6px!important;cursor:pointer}
.sc-required{color:#ef4444}
.sc-form-row input[type=text]{padding:9px 12px;border:1.5px solid var(--c-input-border);border-radius:var(--radius-md);font-size:.875rem;outline:none;transition:.2s;color:var(--c-text-primary)}
.sc-form-row input[type=text]:focus{border-color:var(--c-accent);box-shadow:0 0 0 3px rgba(99,102,241,.1)}
.sc-members-hd{display:flex;align-items:center;justify-content:space-between;margin-bottom:6px}
.sc-sel-count{font-size:.72rem;font-weight:600;color:var(--c-accent);background:rgba(99,102,241,.1);padding:2px 10px;border-radius:20px}
.sc-search-field-wrap{position:relative;margin-bottom:8px}
.sc-search-ico{position:absolute;left:10px;top:50%;transform:translateY(-50%);color:#9ca3af;font-size:.73rem;pointer-events:none}
.sc-member-search{width:100%;box-sizing:border-box;padding:8px 12px 8px 30px;border:1.5px solid var(--c-input-border);border-radius:var(--radius-md);font-size:.84rem;outline:none;transition:.2s;color:var(--c-text-primary)}
.sc-member-search:focus{border-color:var(--c-accent);box-shadow:0 0 0 3px rgba(99,102,241,.1)}
.sc-form-row input[type=text].sc-member-search{padding:8px 12px 8px 30px}
.sc-modal-user-list{max-height:240px;overflow-y:auto;border:1.5px solid var(--c-border);border-radius:var(--radius-md);padding:6px;display:flex;flex-direction:column;gap:2px}
.sc-modal-user-list::-webkit-scrollbar{width:4px}.sc-modal-user-list::-webkit-scrollbar-thumb{background:#e5e7eb;border-radius:4px}
.sc-member-row{display:flex;align-items:center;gap:10px;padding:9px 10px;border-radius:var(--radius-sm);cursor:pointer;border:1.5px solid transparent;transition:background .12s,border-color .12s;user-select:none}
.sc-member-row:hover{background:#f5f3ff;border-color:#ede9fe}
.sc-member-cb{display:none}
.sc-member-avatar{width:34px;height:34px;border-radius:50%;background:linear-gradient(135deg,#6366f1,#8b5cf6);color:#fff;font-size:.8rem;font-weight:700;display:flex;align-items:center;justify-content:center;flex-shrink:0;overflow:hidden}
.sc-member-avatar img{width:100%;height:100%;object-fit:cover;display:block}
.sc-member-info{flex:1;min-width:0}
.sc-member-name{font-size:.84rem;font-weight:600;color:var(--c-text-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sc-member-dept{font-size:.71rem;color:var(--c-text-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;margin-top:1px}
.sc-member-check{width:20px;height:20px;border:1.5px solid #d1d5db;border-radius:50%;display:flex;align-items:center;justify-content:center;font-size:.58rem;color:transparent;flex-shrink:0;transition:all .15s}
.sc-member-row:has(.sc-member-cb:checked){background:rgba(99,102,241,.07);border-color:rgba(99,102,241,.3)}

/* ── プロフィールポップオーバー（アバタークリック時） ── */
.sc-profile-pop{position:fixed;z-index:9999;width:260px;background:#fff;border-radius:14px;box-shadow:0 12px 32px rgba(0,0,0,.18),0 2px 8px rgba(0,0,0,.08);border:1px solid #eee;overflow:hidden;font-size:.82rem;animation:scPopIn .12s ease-out}
@keyframes scPopIn{from{opacity:0;transform:translateY(-4px) scale(.98)}to{opacity:1;transform:none}}
.sc-profile-pop-loading,.sc-profile-pop-err{padding:18px;text-align:center;color:#9ca3af;font-size:.82rem}
.sc-profile-pop-hd{display:flex;align-items:center;gap:10px;padding:14px 16px 10px;background:linear-gradient(135deg,#f5f3ff,#eef2ff)}
.sc-profile-pop-av{width:52px;height:52px;border-radius:50%;background:linear-gradient(135deg,#6366f1,#8b5cf6);color:#fff;font-size:1.2rem;font-weight:700;display:flex;align-items:center;justify-content:center;flex-shrink:0;overflow:hidden;box-shadow:0 2px 6px rgba(99,102,241,.3)}
.sc-profile-pop-av img{width:100%;height:100%;object-fit:cover;display:block}
.sc-profile-pop-id{min-width:0}
.sc-profile-pop-name{font-weight:700;font-size:.95rem;color:#1f2937;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sc-profile-pop-status{display:flex;align-items:center;gap:5px;font-size:.74rem;color:#6b7280;margin-top:2px}
.sc-profile-pop-body{padding:10px 16px}
.sc-profile-pop-row{display:flex;align-items:center;gap:8px;font-size:.78rem;color:#4b5563;padding:4px 0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sc-profile-pop-row i{color:#9ca3af;width:14px;text-align:center;flex-shrink:0}
.sc-profile-pop-actions{padding:0 16px 14px}
.sc-profile-pop-btn{display:flex;align-items:center;justify-content:center;gap:6px;width:100%;padding:8px;border-radius:8px;background:#6366f1;color:#fff;font-size:.8rem;font-weight:600;text-decoration:none;transition:background .15s}
.sc-profile-pop-btn:hover{background:#4f46e5}
.sc-member-row:has(.sc-member-cb:checked) .sc-member-check{background:var(--c-accent);border-color:var(--c-accent);color:#fff}
.sc-member-row:has(.sc-member-cb:checked) .sc-member-av{background:#4f46e5!important;color:#e0e7ff!important}
.sc-btn-cancel{padding:8px 18px;border:1.5px solid var(--c-border);background:transparent;border-radius:var(--radius-md);cursor:pointer;font-size:.84rem;color:var(--c-text-secondary);transition:.15s;font-weight:500}
.sc-btn-cancel:hover{background:var(--c-main-surface);border-color:#9ca3af}
.sc-btn-primary{padding:8px 20px;background:var(--c-accent);color:#fff;border:none;border-radius:var(--radius-md);cursor:pointer;font-size:.84rem;font-weight:600;transition:.15s;letter-spacing:.01em}
.sc-btn-primary:hover{background:var(--c-accent-dark);transform:translateY(-1px);box-shadow:0 4px 12px rgba(99,102,241,.35)}
.sc-btn-create{display:inline-flex;align-items:center;gap:6px}

/* ── System messages ── */
.sc-missed-call{display:flex;align-items:center;gap:8px;padding:6px 20px;color:var(--c-text-muted);font-size:.8rem;font-style:italic}
.sc-call-history{display:flex;align-items:center;gap:8px;padding:8px 20px;color:#059669;font-size:.82rem;justify-content:center;background:#f0fdf4;margin:4px 20px;border-radius:var(--radius-md)}
.sc-missed-time{margin-left:auto;font-size:.68rem;color:var(--c-text-muted)}
.sc-missed-icon{font-size:1rem}

/* ── Stamp / Sticker ── */
.sc-sticker-wrap{display:inline-block;margin:4px 0}.sc-sticker-img{max-width:160px;max-height:160px;border-radius:var(--radius-md);cursor:pointer;transition:transform .15s;display:block}
.sc-sticker-img:hover{transform:scale(1.05)}
.sc-stamp-cat-tabs{display:flex;gap:4px;flex-wrap:wrap;margin-bottom:10px;padding-bottom:8px;border-bottom:1px solid var(--c-border)}
.sc-stamp-cat-tab{padding:4px 12px;border-radius:20px;border:1.5px solid var(--c-border);background:#fff;font-size:.76rem;cursor:pointer;transition:.12s;color:var(--c-text-secondary);font-weight:500}
.sc-stamp-cat-tab.active,.sc-stamp-cat-tab:hover{background:var(--c-accent);color:#fff;border-color:var(--c-accent)}
.sc-stamp-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(88px,1fr));gap:8px}
.sc-stamp-item{display:flex;flex-direction:column;align-items:center;gap:4px;cursor:pointer;border-radius:var(--radius-md);padding:8px 4px;border:1.5px solid transparent;transition:.15s;position:relative}
.sc-stamp-item:hover{background:var(--c-main-surface);border-color:var(--c-accent)}
.sc-stamp-item img{width:72px;height:72px;object-fit:contain;border-radius:6px}
.sc-stamp-name{font-size:.64rem;color:var(--c-text-muted);text-align:center;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:80px}
.sc-stamp-del-btn{position:absolute;top:2px;right:2px;width:16px;height:16px;border-radius:50%;background:var(--c-red);color:#fff;font-size:.55rem;border:none;cursor:pointer;display:none;align-items:center;justify-content:center;line-height:1}
.sc-stamp-item:hover .sc-stamp-del-btn.own{display:flex}
.sc-fp-sticker{position:relative;display:inline-block}.sc-fp-sticker img{width:72px;height:72px;object-fit:contain;border-radius:var(--radius-sm);border:2px solid var(--c-accent)}

/* ── Video attachment ── */
.sc-att-video{margin-top:6px;border-radius:var(--radius-lg);overflow:hidden;background:#0f172a;max-width:380px;border:1px solid var(--c-border)}
.sc-att-video-player{width:100%;max-height:220px;display:block;background:#000}
.sc-att-video-info{display:flex;align-items:center;gap:8px;padding:7px 12px;background:#0f172a;color:#e2e8f0;font-size:.78rem}
.sc-att-dl-btn{margin-left:auto;text-decoration:none;font-size:1rem;opacity:.7;transition:.12s}.sc-att-dl-btn:hover{opacity:1}

/* ── Call buttons ── */
.sc-call-btn{color:#059669!important}
.sc-call-btn:hover{background:#f0fdf4!important}
.sc-clear-btn{color:var(--c-red)!important}
.sc-clear-btn:hover{background:#fef2f2!important}
.sc-load-more-btn{background:none;border:1.5px solid var(--c-border);border-radius:20px;color:var(--c-text-muted);font-size:.78rem;padding:6px 16px;cursor:pointer;transition:all .15s}
.sc-load-more-btn:hover{background:var(--c-bg-hover);color:var(--c-text-primary)}
.sc-load-more-btn:disabled{opacity:.5;cursor:not-allowed}

/* ── Call overlay（フローティングパネル） ── */
.call-overlay{position:fixed;bottom:24px;right:24px;z-index:10000;display:flex;}
.call-box{background:#0f172a;border-radius:var(--radius-xl);width:420px;max-width:calc(100vw - 48px);box-shadow:0 20px 60px rgba(0,0,0,.75);overflow:auto;scrollbar-width:none;display:flex;flex-direction:column;border:1px solid rgba(255,255,255,.08);resize:both;min-width:280px;min-height:200px;}
.call-box::-webkit-scrollbar{display:none}
.call-box.call-fullscreen{position:fixed!important;inset:0!important;width:100vw!important;max-width:100vw!important;height:100vh!important;border-radius:0!important;resize:none!important;}
.call-box.call-fullscreen .call-videos{min-height:0;flex:1}
.call-box.call-fullscreen .call-vid-remote{max-height:none;height:100%}
/* 画面共有モード — パネルを広げて視認性を確保 */
.call-box.call-screen-sharing{width:min(780px,calc(100vw - 48px))}
.call-box.call-screen-sharing .call-videos{flex:1;min-height:400px}
.call-box.call-screen-sharing .call-vid-remote{max-height:none}
/* ネイティブ全画面 — call-box が全画面要素の場合 */
.call-box:fullscreen{border-radius:0;max-width:100vw}
:fullscreen .call-box{border-radius:0;max-width:100vw}
:fullscreen .call-videos{flex:1;min-height:0}
:fullscreen .call-vid-remote{max-height:none;height:100%}
.call-box:-webkit-full-screen{border-radius:0;max-width:100vw}
:-webkit-full-screen .call-box{border-radius:0;max-width:100vw}
:-webkit-full-screen .call-videos{flex:1;min-height:0}
:-webkit-full-screen .call-vid-remote{max-height:none;height:100%}
.call-header{display:flex;flex-direction:row;align-items:center;padding:10px 14px;color:#f1f5f9;gap:10px;position:relative;background:#1e293b;border-bottom:1px solid rgba(255,255,255,.08);cursor:move;user-select:none;}
.call-header-center{display:flex;flex-direction:column;align-items:center;flex:1;gap:2px}
.call-header span.call-status-sm{font-size:.7rem;color:#22c55e;background:rgba(34,197,94,.15);padding:1px 7px;border-radius:10px;letter-spacing:.04em;}
.call-partner-name{font-size:.95rem;font-weight:700;letter-spacing:-.01em}
.call-header-btns{display:flex;gap:4px;flex-shrink:0;}
.call-fullscreen-btn,.call-minimize-btn{background:rgba(255,255,255,.08);border:none;color:#94a3b8;font-size:.8rem;cursor:pointer;padding:0;border-radius:5px;width:26px;height:26px;display:flex;align-items:center;justify-content:center;transition:.15s;}
.call-fullscreen-btn:hover,.call-minimize-btn:hover{background:rgba(255,255,255,.18);color:#f1f5f9}
/* 最小化バー */
.call-mini-bar{position:fixed;bottom:24px;right:24px;z-index:10000;background:#1e293b;border:1px solid rgba(255,255,255,.13);border-radius:50px;padding:9px 14px;display:flex;align-items:center;gap:10px;box-shadow:0 8px 32px rgba(0,0,0,.55);cursor:default;}
.call-mini-dot{width:8px;height:8px;background:#22c55e;border-radius:50%;flex-shrink:0;animation:mini-pulse 1.5s ease-in-out infinite;}
@keyframes mini-pulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.55;transform:scale(1.35)}}
.call-mini-name{font-size:13px;font-weight:600;color:#f1f5f9;}
.call-mini-status{font-size:11px;color:#22c55e;}
.call-mini-btn{background:rgba(255,255,255,.08);border:none;color:#94a3b8;border-radius:50%;width:28px;height:28px;cursor:pointer;font-size:12px;display:flex;align-items:center;justify-content:center;transition:background .14s;}
.call-mini-btn:hover{background:rgba(255,255,255,.18);color:#f1f5f9}
.call-mini-end{background:#ef4444!important;color:#fff!important;}
.call-mini-end:hover{background:#dc2626!important;}
.call-videos{position:relative;background:#020617;min-height:280px;display:flex;align-items:center;justify-content:center;overflow:hidden}
.call-vid-remote{width:100%;max-height:80vh;object-fit:contain;background:#020617;display:block}
.call-vid-local{position:absolute;bottom:12px;right:12px;width:106px;height:76px;object-fit:cover;border-radius:var(--radius-md);border:2px solid rgba(99,102,241,.6);z-index:2;box-shadow:var(--shadow-md)}
.call-pointer-canvas{position:absolute;inset:0;width:100%;height:100%;z-index:3;pointer-events:none}
.call-controls{display:flex;justify-content:center;gap:10px;padding:14px 14px 12px;flex-shrink:0;background:rgba(255,255,255,.03)}
.call-ctrl-btn{width:46px;height:46px;border-radius:50%;border:none;background:rgba(255,255,255,.08);color:#e2e8f0;font-size:.95rem;cursor:pointer;display:flex;align-items:center;justify-content:center;transition:.15s}
.call-ctrl-btn:hover{background:rgba(255,255,255,.14)}.call-ctrl-btn.muted{background:#7c3aed;color:#ede9fe}
.call-ctrl-btn.active-feature{background:#1d4ed8;color:#bfdbfe}
.call-end-btn{background:#ef4444!important;color:#fff!important}
.call-end-btn:hover{background:#b91c1c!important}
.call-remote-bar{font-size:.74rem;color:#64748b;background:#020617;padding:6px 16px;display:flex;align-items:center;justify-content:space-between;gap:8px}
.call-inner-notice{background:#1e3a5f;color:#e0f0ff;padding:8px 16px;font-size:.81rem;display:flex;align-items:center;gap:10px;flex-wrap:wrap;justify-content:center}
.call-inner-notice button{padding:3px 12px;border:none;border-radius:5px;cursor:pointer;font-size:.79rem}
.call-record-dot{animation:blink 1s step-start infinite}
@keyframes blink{50%{opacity:0}}
.ctrl-recording{background:#ef4444!important;color:#fff!important}
.ctrl-sharing{background:#22c55e!important;color:#fff!important}
.ctrl-sharing i{animation:blink 1s step-start infinite}
.call-remote-bar button{background:none;border:1px solid rgba(255,255,255,.1);color:#64748b;border-radius:4px;padding:2px 8px;cursor:pointer;font-size:.71rem}
.call-remote-bar button:hover{background:rgba(255,255,255,.06);color:#e2e8f0}
#call-remote-mute-badge{display:none;position:absolute;top:10px;left:10px;background:rgba(0,0,0,.6);color:#f1f5f9;font-size:.75rem;padding:4px 9px;border-radius:6px;z-index:4}
#call-remote-rec-badge{display:none;position:absolute;top:10px;right:10px;background:rgba(220,38,38,.85);color:#fff;font-size:.75rem;padding:4px 9px;border-radius:6px;z-index:4;font-weight:700;letter-spacing:.03em}

/* ── Incoming call ── */
.call-incoming-modal{position:fixed;inset:0;background:rgba(17,24,39,.65);z-index:10100;display:flex;align-items:center;justify-content:center;backdrop-filter:blur(4px)}
.call-incoming-box{background:#fff;border-radius:var(--radius-xl);padding:36px 44px;text-align:center;box-shadow:0 20px 60px rgba(0,0,0,.25);min-width:300px}
.call-incoming-ring{font-size:3rem;margin-bottom:12px;animation:ring .6s ease-in-out infinite alternate}
@keyframes ring{from{transform:rotate(-14deg)}to{transform:rotate(14deg)}}
.call-incoming-name{font-size:1.25rem;font-weight:700;color:var(--c-text-primary);margin-bottom:4px;letter-spacing:-.02em}
.call-incoming-sub{font-size:.79rem;color:var(--c-text-secondary);margin-bottom:24px}
.call-incoming-btns{display:flex;gap:14px;justify-content:center}
.call-accept-btn{padding:12px 28px;background:var(--c-green);color:#fff;border:none;border-radius:50px;font-size:.9rem;font-weight:700;cursor:pointer;display:flex;align-items:center;gap:8px;transition:.15s;box-shadow:0 4px 12px rgba(34,197,94,.35)}
.call-accept-btn:hover{background:#16a34a;transform:translateY(-1px)}
.call-reject-btn{padding:12px 28px;background:var(--c-red);color:#fff;border:none;border-radius:50px;font-size:.9rem;font-weight:700;cursor:pointer;display:flex;align-items:center;gap:8px;transition:.15s;box-shadow:0 4px 12px rgba(239,68,68,.3)}
.call-reject-btn:hover{background:#b91c1c;transform:translateY(-1px)}

/* ── Mobile responsive ── */
@media(max-width:640px){
  /*
   * モバイル：sc-root は position:fixed のままでビューポートを占有。
   * sc-side は position:absolute（sc-root が含む block なので sc-root 基準で配置）。
   * position:fixed の親の中に position:fixed の子を使うと iOS Safari で誤動作するため
   * absolute + transform のドロワー方式に変更。
   */
  .sc-side{
    position:absolute;
    top:0;left:0;bottom:0;
    width:82vw;max-width:300px;
    z-index:50;
    transform:translateX(-100%);
    transition:transform .28s cubic-bezier(.4,0,.2,1);
    box-shadow:4px 0 32px rgba(0,0,0,.45);
    /* flex-shrink:0 は上書き — absolute なので flex 外になる */
    min-width:0;
  }
  .sc-side.mobile-open{
    transform:translateX(0);
  }
  /* オーバーレイも absolute で sc-root 内に収める */
  .sc-side-overlay{
    display:none;
    position:absolute;
    inset:0;
    background:rgba(0,0,0,.52);
    z-index:45;
  }
  .sc-side-overlay.active{display:block}
  /* sc-main は flex:1 で全幅を占める（sc-side が absolute で外れるため） */
  .sc-main{width:100%}
  /* ハンバーガーボタンを表示 */
  .sc-mobile-back{display:flex!important;align-items:center;justify-content:center;width:38px;height:38px;border:none;background:transparent;border-radius:6px;cursor:pointer;color:var(--c-text-secondary);font-size:1.05rem}
  .sc-member-panel{display:none}
  .sc-hd-search{display:none!important}
  .sc-hd-actions{gap:2px}
  .call-box{width:98vw!important;max-width:98vw!important}
  .call-videos{min-height:200px}
  .call-incoming-box{padding:24px 20px;min-width:unset;width:90vw}
  .sc-input-hint{display:none}
  .sc-main-hd{padding:0 10px;height:52px}
  .sc-input-area{padding:8px 10px 10px}
  /* メッセージの横幅が溢れないよう */
  .sc-msg,.sc-msg-cont{padding-left:12px;padding-right:12px}
  .sc-msg-text{word-break:break-all}
}
@media(min-width:641px){
  .sc-mobile-back{display:none!important}
}
</style>`;
}

function buildCallOverlay() {
  return `
<!-- 通話UI フローティングパネル -->
<div id="call-overlay" style="display:none" class="call-overlay">
    <div class="call-box" id="call-box">
        <div class="call-header" id="call-drag-handle">
            <div class="call-header-center">
                <span id="call-target-name" class="call-partner-name"></span>
                <span id="call-status-label" class="call-status-sm">発信中...</span>
            </div>
            <div class="call-header-btns">
                <button class="call-minimize-btn" title="最小化" onclick="window._chat_webrtc.minimizeCall()">
                    <i class="fa-solid fa-minus"></i>
                </button>
                <button class="call-fullscreen-btn" id="ctrl-fullscreen" title="全画面 / 元に戻す" onclick="window._chat_webrtc.toggleFullscreen()">
                    <i class="fa-solid fa-expand" id="fullscreen-icon"></i>
                </button>
            </div>
        </div>
        <!-- 通話内通知バナー（遠隔操作承認など） -->
        <div id="call-inner-notice" style="display:none" class="call-inner-notice"></div>
        <div class="call-videos" id="call-videos">
            <video id="remote-video" autoplay playsinline class="call-vid call-vid-remote"></video>
            <canvas id="remote-pointer-canvas" class="call-pointer-canvas"></canvas>
            <video id="local-video"  autoplay playsinline muted class="call-vid call-vid-local"></video>
            <div id="call-remote-mute-badge"><i class="fa-solid fa-microphone-slash"></i> ミュート中</div>
            <div id="call-remote-rec-badge"><i class="fa-solid fa-circle call-record-dot"></i> 録画中</div>
        </div>
        <div class="call-controls">
            <button class="call-ctrl-btn" id="ctrl-mic"    title="マイク ON/OFF"  onclick="window._chat_webrtc.toggleMic(this)"><i class="fa-solid fa-microphone"></i></button>
            <button class="call-ctrl-btn" id="ctrl-cam"    title="カメラ ON/OFF"  onclick="window._chat_webrtc.toggleCam(this)"><i class="fa-solid fa-video"></i></button>
            <button class="call-ctrl-btn" id="ctrl-screen" title="画面共有"        onclick="window._chat_webrtc.shareScreen()"><i class="fa-solid fa-desktop"></i></button>
            <button class="call-ctrl-btn" id="ctrl-remote" title="遠隔操作リクエスト" onclick="window._chat_webrtc.requestRemote()"><i class="fa-solid fa-mouse-pointer"></i></button>
            <button class="call-ctrl-btn" id="ctrl-record" title="録画 開始/停止"  onclick="window._chat_webrtc.toggleRecord(this)"><i class="fa-solid fa-circle-dot"></i></button>
            <button class="call-ctrl-btn call-end-btn" id="ctrl-hangup" title="通話終了" onclick="window._chat_webrtc.hangupCall()"><i class="fa-solid fa-phone-slash"></i></button>
        </div>
        <div id="remote-ctrl-bar" class="call-remote-bar" style="display:none">
            🖱 <strong style="color:#fbbf24">遠隔操作中</strong>
            <span id="agent-indicator" style="display:none;background:#22c55e;color:#fff;font-size:.7rem;padding:1px 7px;border-radius:10px;margin-left:6px">🖥 OS操作</span>
            — クリック・キーボード・スクロールを転送中
            <button onclick="window._chat_webrtc.stopRemote()">操作停止</button>
        </div>
    </div>
</div>
</div>

<!-- 通話最小化バー -->
<div id="call-mini-bar" style="display:none" class="call-mini-bar">
    <div class="call-mini-dot"></div>
    <span id="call-mini-name"></span>
    <span id="call-mini-status">通話中</span>
    <button class="call-mini-btn" id="ctrl-mini-mic" title="マイク ON/OFF" onclick="window._chat_webrtc.toggleMic(this)"><i class="fa-solid fa-microphone"></i></button>
    <button class="call-mini-btn call-mini-end" title="通話終了" onclick="window._chat_webrtc.hangupCall()"><i class="fa-solid fa-phone-slash"></i></button>
    <button class="call-mini-btn" title="通話画面を開く" onclick="window._chat_webrtc.expandCall()"><i class="fa-solid fa-expand"></i></button>
</div>

<!-- 着信モーダル -->
<div id="call-incoming-modal" style="display:none" class="call-incoming-modal">

<!-- 遠隔操作エージェント説明モーダル -->
<div id="agent-setup-modal" style="display:none;position:fixed;inset:0;background:rgba(0,0,0,.7);z-index:10200;align-items:center;justify-content:center;display:none">
  <div style="background:#1c1917;border-radius:14px;padding:28px 32px;max-width:520px;width:92vw;color:#e8e0d5;box-shadow:0 8px 40px rgba(0,0,0,.5)">
    <div style="font-size:1.15rem;font-weight:700;margin-bottom:8px">🖥 あと1ステップで遠隔操作が使えます</div>
    <p style="font-size:.85rem;color:#a8a29e;margin-bottom:4px">
      ブラウザはセキュリティ上、OSの操作ができません。<br>
      下のコマンドを <strong style="color:#fbbf24">このPC のターミナル</strong> で実行してください（1回だけ）。
    </p>
    <p style="font-size:.8rem;color:#6ee7b7;margin-bottom:12px">✔ 実行後、相手のクリック・キーボード操作がこのPCで即座に動きます。</p>
    <div style="background:#0f0f0f;border-radius:8px;padding:14px;font-family:monospace;font-size:.82rem;margin-bottom:14px;line-height:1.7">
      <div style="color:#6ee7b7"># ターミナルにコピペして実行</div>
      <div id="agent-cmd-text" style="color:#fef3c7;word-break:break-all;margin-top:4px"></div>
      <div style="color:#a8a29e;margin-top:8px;font-size:.75rem">※ macOS: システム設定→プライバシー→アクセシビリティ→ターミナルを許可</div>
    </div>
    <div style="font-size:.8rem;color:#78716c;margin-bottom:14px">毎回実行したくない場合は <code style="color:#a8a29e">bash install-agent.sh &lt;ユーザーID&gt;</code> で自動起動に設定できます。</div>
    <div style="display:flex;gap:10px;justify-content:flex-end">
      <button onclick="document.getElementById('agent-setup-modal').style.display='none'" style="padding:8px 18px;background:#2a2724;border:1px solid #44403c;color:#e8e0d5;border-radius:7px;cursor:pointer">閉じる</button>
      <button onclick="navigator.clipboard&&navigator.clipboard.writeText(document.getElementById('agent-cmd-text').textContent);this.textContent='コピー済み ✔';setTimeout(()=>this.textContent='コマンドをコピー',2000)" style="padding:8px 18px;background:#1e3a5f;border:none;color:#bfdbfe;border-radius:7px;cursor:pointer">コマンドをコピー</button>
    </div>
  </div>
</div>
    <div class="call-incoming-box">
        <div class="call-incoming-ring">📞</div>
        <div class="call-incoming-name" id="call-incoming-name">着信中...</div>
        <div class="call-incoming-sub">ビデオ通話の着信があります</div>
        <div class="call-incoming-btns">
            <button class="call-reject-btn"  onclick="window._chat_webrtc.rejectCall()"><i class="fa-solid fa-phone-slash"></i> 拒否</button>
            <button class="call-accept-btn"  onclick="window._chat_webrtc.acceptCall()"><i class="fa-solid fa-phone"></i> 応答</button>
        </div>
    </div>
</div>`;
}

// ===== 通話ポップアップウィンドウ =====
// Teams方式: 通話はこの独立ウィンドウで完結し、メインウィンドウは自由にナビゲート可能
router.get("/chat/call-popup", requireLogin, (req, res) => {
  const userId = String(req.session.userId || "");
  const emp = req.session.employee || {};
  const myName = (emp.name || "").replace(/'/g, "\\'");
  if (!userId) return res.redirect("/login");
  res.send(`<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="UTF-8">
<title>通話中</title>
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.4.0/css/all.min.css">
<script>
window._POPUP_USER_ID = '${userId}';
window._POPUP_MY_NAME = '${myName}';
</script>
</head>
<body>
<script src="/call-sounds.js"></script>
<script src="/socket.io/socket.io.js"></script>
<script src="/call-popup.js"></script>
</body>
</html>`);
});

// ── グループ通話ポップアップウィンドウ ──────────────────────────────
router.get("/chat/group-call-popup", requireLogin, (req, res) => {
  const userId = String(req.session.userId || "");
  const emp = req.session.employee || {};
  const myName = (emp.name || "").replace(/'/g, "\\'");
  if (!userId) return res.redirect("/login");
  res.send(`<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="UTF-8">
<title>グループ通話</title>
<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, viewport-fit=cover">
<link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.4.0/css/all.min.css">
<script>
window._GC_USER_ID = '${userId}';
window._GC_MY_NAME = '${myName}';
</script>
</head>
<body>
<script src="/socket.io/socket.io.js"></script>
<script src="/group-call-popup.js"></script>
</body>
</html>`);
});

function buildStampPickerModal() {
  return `<div class="sc-overlay" id="sc-modal-stamp-picker" style="display:none">
  <div class="sc-modal" style="max-width:520px">
    <div class="sc-modal-hd">
      <h3>🖼️ スタンプ</h3>
      <div style="display:flex;gap:8px;align-items:center">
        <button class="sc-btn-primary" style="font-size:.76rem;padding:5px 12px" onclick="chatApp.openStampManager()">＋ 登録</button>
        <button onclick="chatApp.closeModal('sc-modal-stamp-picker')">×</button>
      </div>
    </div>
    <div style="padding:12px 16px;overflow-y:auto;max-height:60vh">
      <div class="sc-stamp-cat-tabs" id="stamp-cat-tabs"></div>
      <div class="sc-stamp-grid" id="stamp-grid"></div>
      <div id="stamp-picker-loading" style="text-align:center;padding:32px;color:#9ca3af;font-size:.85rem">読み込み中...</div>
    </div>
  </div>
</div>`;
}

// ── スタンプ管理ページ ──────────────────────────────────────
router.get("/chat/stamps", requireLogin, async (req, res) => {
  const { renderPage } = require("../lib/renderPage");
  const lang = req.session && req.session.lang ? req.session.lang : "ja";

  const body = `
<style>
.smp-wrap{max-width:860px;margin:0 auto;padding:28px 16px}
.smp-header{display:flex;align-items:center;gap:10px;margin-bottom:28px;flex-wrap:nowrap;min-width:0}
.smp-header h1{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}
.smp-back{white-space:nowrap;flex-shrink:0}
.smp-back{display:inline-flex;align-items:center;gap:6px;padding:7px 16px;background:#f5f5f4;border:1.5px solid #e7e5e0;border-radius:8px;font-size:.88rem;font-weight:600;color:#44403c;text-decoration:none;transition:.15s}
.smp-back:hover{background:#e7e5e0;color:#1c1917}
.smp-header h1{font-size:1.45rem;font-weight:700;margin:0}
.smp-card{background:#fff;border:1.5px solid #e7e5e0;border-radius:14px;padding:24px 28px;margin-bottom:28px;box-shadow:0 1px 4px rgba(0,0,0,.05)}
.smp-card h2{font-size:1.05rem;font-weight:700;margin:0 0 18px;display:flex;align-items:center;gap:8px}
.smp-form-row{margin-bottom:14px}
.smp-form-row label{display:block;font-size:.84rem;font-weight:600;color:#44403c;margin-bottom:5px}
.smp-form-row input[type=text]{width:100%;padding:9px 12px;border:1.5px solid #e7e5e0;border-radius:8px;font-size:.9rem;box-sizing:border-box;transition:.15s}
.smp-form-row input[type=text]:focus{border-color:#6366f1;outline:none;box-shadow:0 0 0 3px rgba(99,102,241,.12)}
.smp-file-area{border:2px dashed #d6d3d1;border-radius:10px;padding:20px;text-align:center;cursor:pointer;transition:.15s;background:#fafaf9;margin-bottom:8px;position:relative}
.smp-file-area:hover,.smp-file-area.drag-over{border-color:#6366f1;background:#f0f0ff}
.smp-file-area input{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
.smp-file-label{font-size:.88rem;color:#78716c}
.smp-preview{margin-top:10px;display:flex;flex-wrap:wrap;gap:8px;justify-content:center}
.smp-preview img{max-width:90px;max-height:90px;border-radius:10px;border:2px solid #6366f1;object-fit:contain}
.smp-preview .smp-preview-item{position:relative}
.smp-preview .smp-preview-item span{position:absolute;bottom:-2px;left:0;right:0;background:rgba(28,25,23,.65);color:#fff;font-size:.56rem;text-align:center;border-radius:0 0 8px 8px;padding:1px 2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.smp-form-row small{display:block;font-weight:400;color:#78716c;font-size:.76rem;margin-top:3px}
.smp-radio-row{display:flex;gap:20px;margin-top:4px;flex-wrap:wrap}
.smp-radio-row label{font-weight:400;display:inline-block;cursor:pointer;font-size:.9rem;margin-bottom:0!important;white-space:nowrap}
.smp-radio-row input[type=radio]{display:inline!important;width:auto!important;padding:0!important;border:none!important;box-shadow:none!important;vertical-align:middle;margin:0 4px 0 0;cursor:pointer;accent-color:#6366f1}
.smp-submit-btn{background:#6366f1;color:#fff;border:none;border-radius:8px;padding:10px 28px;font-size:.95rem;font-weight:700;cursor:pointer;transition:.15s;margin-top:4px}
.smp-submit-btn:hover{background:#4f46e5}
.smp-submit-btn:disabled{opacity:.55;cursor:not-allowed}
.smp-success{background:#f0fdf4;border:1.5px solid #86efac;border-radius:8px;padding:10px 16px;color:#166534;font-size:.88rem;display:none;margin-top:12px}
.smp-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(56px,56px));gap:6px}
.smp-item{background:#fafaf9;border:1.5px solid #e7e5e0;border-radius:8px;padding:6px 4px 4px;text-align:center;position:relative;transition:.15s}
.smp-item:hover{border-color:#c7d2fe;box-shadow:0 2px 8px rgba(99,102,241,.1)}
.smp-item img{width:36px;height:36px;object-fit:contain;border-radius:4px;display:block;margin:0 auto}
.smp-item-name{font-size:.58rem;font-weight:600;margin-top:3px;color:#1c1917;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:48px}
.smp-item-meta,.smp-item-scope{display:none}
.smp-del-btn{position:absolute;top:2px;right:2px;width:16px;height:16px;border-radius:50%;background:#fee2e2;border:none;color:#dc2626;font-size:.62rem;font-weight:700;cursor:pointer;display:flex;align-items:center;justify-content:center;line-height:1;transition:.15s;padding:0;opacity:0}
.smp-del-btn:hover{background:#dc2626;color:#fff}
.smp-item:hover .smp-del-btn{opacity:1}
.smp-empty{text-align:center;padding:40px;color:#a8a29e;font-size:.9rem;grid-column:1/-1}
.smp-loading{text-align:center;padding:40px;color:#a8a29e;font-size:.88rem}
.smp-section-hd{display:flex;align-items:center;justify-content:space-between;margin-bottom:16px}
.smp-section-hd h2{font-size:1.05rem;font-weight:700;margin:0;display:flex;align-items:center;gap:8px}
.smp-count{background:#e0e7ff;color:#3730a3;font-size:.75rem;font-weight:700;padding:2px 8px;border-radius:20px}
</style>

<div class="smp-wrap">
  <div class="smp-header">
    <a class="smp-back" href="/chat">← チャットに戻る</a>
    <h1>🖼️ スタンプ管理</h1>
  </div>

  <!-- 新規登録フォーム -->
  <div class="smp-card">
    <h2>✏️ 新規スタンプを登録</h2>
    <form id="smp-form">
      <div class="smp-form-row">
        <label>画像ファイル（JPG / PNG / GIF / WebP ・最大 5MB・複数選択可）</label>
        <div class="smp-file-area" id="smp-file-area">
          <input type="file" id="smp-file" accept=".jpg,.jpeg,.png,.gif,.webp" multiple>
          <div class="smp-file-label" id="smp-file-label">クリックまたはドラッグ＆ドロップで選択（複数可）</div>
          <div class="smp-preview" id="smp-preview"></div>
        </div>
      </div>
      <div class="smp-form-row">
        <label>スタンプ名</label>
        <input type="text" id="smp-name" placeholder="例：よろしく！" maxlength="30">
        <small id="smp-name-hint" style="display:none">※ 複数ファイル選択時は各ファイル名がスタンプ名になります</small>
      </div>
      <div class="smp-form-row">
        <label>カテゴリ</label>
        <input type="text" id="smp-category" placeholder="例：あいさつ / 業務 / その他" maxlength="20">
      </div>
      <div class="smp-form-row">
        <label>公開範囲</label>
        <div class="smp-radio-row">
          <label><input type="radio" name="smp-scope" value="team" checked> 👥 チーム全員に公開</label>
          <label><input type="radio" name="smp-scope" value="personal"> 🔒 自分だけ</label>
        </div>
      </div>
      <button class="smp-submit-btn" type="submit" id="smp-submit">登録する</button>
      <div class="smp-success" id="smp-success">✅ スタンプを登録しました！</div>
    </form>
  </div>

  <!-- 登録済みスタンプ一覧 -->
  <div class="smp-card">
    <div class="smp-section-hd">
      <h2>📋 登録済みスタンプ <span class="smp-count" id="smp-count">0</span></h2>
    </div>
    <div id="smp-grid" class="smp-grid"><div class="smp-loading">読み込み中...</div></div>
  </div>
</div>

<script>
(function() {
try {
function escH(s){return String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;')}

// タイムアウト付きfetch＋JSON以外のレスポンス（502/504等のゲートウェイエラーページ等）も
// わかりやすいエラーメッセージに変換するラッパー
async function fetchJson(url, opts, timeoutMs) {
  var ctrl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
  var timer = ctrl ? setTimeout(function(){ ctrl.abort(); }, timeoutMs || 20000) : null;
  var r;
  try {
    r = await fetch(url, Object.assign({}, opts || {}, ctrl ? { signal: ctrl.signal } : {}));
  } catch (e) {
    if (e && e.name === 'AbortError') throw new Error('サーバーの応答がありません（タイムアウト）。しばらくしてから再度お試しください');
    throw new Error('通信に失敗しました: ' + (e && e.message ? e.message : e));
  } finally {
    if (timer) clearTimeout(timer);
  }
  var text = await r.text();
  var j;
  try {
    j = text ? JSON.parse(text) : {};
  } catch (e) {
    throw new Error('サーバーエラー（status ' + r.status + '）: 予期しない応答を受信しました');
  }
  if (!r.ok && !j.ok) {
    throw new Error(j.error || ('サーバーエラー（status ' + r.status + '）'));
  }
  return j;
}


function onFilesChange(files) {
  var preview = document.getElementById('smp-preview');
  var label = document.getElementById('smp-file-label');
  var nameRow = document.getElementById('smp-name');
  var nameHint = document.getElementById('smp-name-hint');
  if (!files || !files.length) {
    preview.innerHTML = '';
    label.textContent = 'クリックまたはドラッグ＆ドロップで選択（複数可）';
    nameHint.style.display = 'none';
    return;
  }
  label.textContent = files.length === 1 ? files[0].name : files.length + ' 件のファイルを選択中';
  preview.innerHTML = Array.prototype.map.call(files, function(f) {
    return '<div class="smp-preview-item"><img src="' + URL.createObjectURL(f) + '"><span>' + escH(f.name) + '</span></div>';
  }).join('');
  if (files.length === 1) {
    nameHint.style.display = 'none';
    if (nameRow && !nameRow.value) nameRow.value = files[0].name.replace(/\.[^.]+$/, '');
  } else {
    nameHint.style.display = 'block';
  }
}

var fileArea = document.getElementById('smp-file-area');
var fileInput = document.getElementById('smp-file');

if (fileArea && fileInput) {
  fileArea.addEventListener('click', function(e) {
    if (e.target !== fileInput) fileInput.click();
  });
  fileArea.addEventListener('dragover', function(e) {
    e.preventDefault();
    fileArea.classList.add('drag-over');
  });
  fileArea.addEventListener('dragleave', function() {
    fileArea.classList.remove('drag-over');
  });
  fileArea.addEventListener('drop', function(e) {
    e.preventDefault();
    fileArea.classList.remove('drag-over');
    var files = e.dataTransfer && e.dataTransfer.files;
    if (files && files.length) {
      try { fileInput.files = files; } catch(_) {}
      onFilesChange(fileInput.files.length ? fileInput.files : files);
    }
  });
  fileInput.addEventListener('change', function() {
    onFilesChange(fileInput.files);
  });
} else {
  console.error('[スタンプ管理] ファイル選択エリアの要素が見つかりません', { fileArea: !!fileArea, fileInput: !!fileInput });
}

var smpForm = document.getElementById('smp-form');
if (smpForm) {
  smpForm.addEventListener('submit', async function(e) {
  e.preventDefault();
  var fi = fileInput;
  var ni = document.getElementById('smp-name');
  var ci = document.getElementById('smp-category');
  var si = document.querySelector('input[name="smp-scope"]:checked');
  var btn = document.getElementById('smp-submit');
  var files = fi.files;
  if (!files || !files.length) { alert('画像ファイルを選択してください'); return; }
  btn.disabled = true;
  var total = files.length;
  var okCount = 0;
  var errMsgs = [];
  for (var i = 0; i < total; i++) {
    var file = files[i];
    btn.textContent = total > 1 ? '登録中...(' + (i + 1) + '/' + total + ')' : '登録中...';
    var fd = new FormData();
    fd.append('image', file);
    // 複数ファイルの場合は各ファイル名をスタンプ名にする（単一の場合のみ入力欄を優先）
    var nm = (total === 1 && ni.value.trim()) || file.name.replace(/\.[^.]+$/, '');
    fd.append('name', nm);
    fd.append('category', (ci.value.trim()) || 'その他');
    fd.append('scope', si ? si.value : 'team');
    try {
      var j = await fetchJson('/api/chat/stamps', { method: 'POST', body: fd }, 30000);
      if (!j.ok) throw new Error(j.error || '登録に失敗しました');
      okCount++;
    } catch(err) {
      console.error('[stamp upload]', file.name, err);
      errMsgs.push(file.name + ': ' + err.message);
    }
  }
  document.getElementById('smp-form').reset();
  onFilesChange(null);
  var suc = document.getElementById('smp-success');
  suc.textContent = errMsgs.length
    ? (okCount ? '✅ ' + okCount + '件登録しました（' + errMsgs.length + '件失敗）' : '❌ 登録に失敗しました')
    : '✅ ' + okCount + '件のスタンプを登録しました！';
  suc.style.display = 'block';
  setTimeout(function(){ suc.style.display = 'none'; }, 5000);
  if (errMsgs.length) alert('スタンプ登録でエラーが発生しました:\\n' + errMsgs.join('\\n'));
  await loadStamps();
  btn.disabled = false; btn.textContent = '登録する';
  });
} else {
  console.error('[スタンプ管理] フォーム要素 #smp-form が見つかりません');
}



async function loadStamps() {
  var grid = document.getElementById('smp-grid');
  try {
    var j = await fetchJson('/api/chat/stamps', {}, 15000);
    if (!j.ok) throw new Error(j.error || '読み込みに失敗しました');
    document.getElementById('smp-count').textContent = j.stamps.length;
    if (!j.stamps.length) {
      grid.innerHTML = '<div class="smp-empty">まだスタンプが登録されていません。<br>上のフォームから登録してみましょう！</div>';
      return;
    }
    grid.innerHTML = j.stamps.map(function(s) {
      return '<div class="smp-item" id="smp-item-' + s._id + '">' +
        '<button class="smp-del-btn" data-id="' + s._id + '" title="削除">×</button>' +
        '<img src="' + escH(s.url) + '" alt="' + escH(s.name) + '" loading="lazy">' +
        '<div class="smp-item-name">' + escH(s.name) + '</div>' +
        '<div class="smp-item-meta">' + escH(s.category || '') + '</div>' +
        '<div class="smp-item-scope">' + (s.scope === 'personal' ? '🔒 自分のみ' : '👥 チーム') + '</div>' +
        '</div>';
    }).join('');
    grid.querySelectorAll('.smp-del-btn').forEach(function(btn) {
      btn.addEventListener('click', function() { deleteStamp(btn.dataset.id); });
    });
  } catch(e) {
    console.error('[loadStamps]', e);
    grid.innerHTML = '<div class="smp-empty">読み込みに失敗しました<br><small style="color:#a8a29e">' + escH(e.message || '') + '</small><br><button type="button" class="smp-submit-btn" style="margin-top:10px;padding:6px 18px;font-size:.82rem" onclick="loadStamps()">再読み込み</button></div>';
  }
}

async function deleteStamp(id) {
  if (!confirm('このスタンプを削除しますか？')) return;
  try {
    var j = await fetchJson('/api/chat/stamps/' + id, { method: 'DELETE' }, 15000);
    if (!j.ok) throw new Error(j.error || '削除に失敗しました');
    var el = document.getElementById('smp-item-' + id);
    if (el) {
      el.style.opacity = '0'; el.style.transform = 'scale(.85)'; el.style.transition = '.2s';
      setTimeout(function(){ el.remove(); loadStamps(); }, 200);
    }
  } catch(e) {
    console.error('[deleteStamp]', e);
    alert('削除に失敗しました: ' + e.message);
  }
}

loadStamps();
window.loadStamps = loadStamps;
} catch (initErr) {
  // 初期化処理のどこかで想定外のエラーが起きても、原因を画面に表示し、
  // 「読み込み中...」のまま無反応になるのを防ぐ
  console.error('[スタンプ管理] 初期化エラー', initErr);
  var gridEl = document.getElementById('smp-grid');
  if (gridEl) {
    gridEl.innerHTML = '<div class="smp-empty">ページの初期化に失敗しました<br><small style="color:#a8a29e">' +
      String((initErr && initErr.message) || initErr).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;') +
      '</small><br><button type="button" class="smp-submit-btn" style="margin-top:10px;padding:6px 18px;font-size:.82rem" onclick="location.reload()">ページを再読み込み</button></div>';
  }
}
})();
</script>
`;

  return renderPage(
    req,
    res,
    t("chat_page.stamp_management", lang),
    t("chat_page.stamp_management", lang),
    body,
  );
});

function buildStampManagerModal() {
  return `<div class="sc-overlay" id="sc-modal-stamp-manager" style="display:none">
  <div class="sc-modal" style="max-width:440px">
    <div class="sc-modal-hd">
      <h3>スタンプを登録</h3>
      <button onclick="chatApp.closeModal('sc-modal-stamp-manager')">×</button>
    </div>
    <div class="sc-modal-body">
      <div class="sc-form-row">
        <label>画像ファイル（JPG / PNG / GIF / WebP, 最大5MB）</label>
        <input type="file" id="stamp-upload-file" accept=".jpg,.jpeg,.png,.gif,.webp" style="font-size:.84rem">
        <div id="stamp-upload-preview" style="margin-top:8px"></div>
      </div>
      <div class="sc-form-row">
        <label>スタンプ名</label>
        <input type="text" id="stamp-upload-name" placeholder="例：よろしく！" maxlength="30">
      </div>
      <div class="sc-form-row">
        <label>カテゴリ</label>
        <input type="text" id="stamp-upload-category" placeholder="例：あいさつ / 業務 / その他" maxlength="20">
      </div>
      <div class="sc-form-row">
        <label>公開範囲</label>
        <div style="display:flex;gap:16px;margin-top:4px">
          <label style="font-weight:400;display:flex;align-items:center;gap:6px;cursor:pointer">
            <input type="radio" name="stamp-scope" value="team" checked> チーム全員に公開
          </label>
          <label style="font-weight:400;display:flex;align-items:center;gap:6px;cursor:pointer">
            <input type="radio" name="stamp-scope" value="personal"> 自分だけ
          </label>
        </div>
      </div>
    </div>
    <div class="sc-modal-ft">
      <button class="sc-btn-cancel" onclick="chatApp.closeModal('sc-modal-stamp-manager')">キャンセル</button>
      <button class="sc-btn-primary" id="stamp-upload-btn" onclick="chatApp.submitStampUpload()">登録する</button>
    </div>
  </div>
</div>`;
}

module.exports = router;
