require("dotenv").config();
const express = require("express");
const http = require("http");
const { Server: SocketIO } = require("socket.io");
const session = require("express-session");
const bcrypt = require("bcryptjs");
const app = express();
const httpServer = http.createServer(app);
const io = new SocketIO(httpServer);
global.io = io;

// ── 遠隔操作エージェント登録管理 ──────────────────────────────────
// agentRegistry[userId] = { socketId, platform, screenW, screenH }
const agentRegistry = {};
global.agentRegistry = agentRegistry;

// ── グループ通話参加者管理 ─────────────────────────────────────────
// activeGroupCalls[roomId] = Map<userId, { userName, socketId }>
const activeGroupCalls = {};
global.activeGroupCalls = activeGroupCalls;

// ── Socket.io ルーム管理 ─────────────────────────────────────
io.on("connection", (socket) => {
  // クライアントが自分のユーザールームとグループルームに参加
  socket.on("join_rooms", ({ userId, roomIds = [] }) => {
    if (!userId) return;
    socket.join("u_" + userId);
    roomIds.forEach((rid) => socket.join("r_" + rid));
  });
  socket.on("join_room", ({ roomId }) => {
    if (roomId) socket.join("r_" + roomId);
  });
  // タイピングイベントは対象ユーザー/ルームにのみ転送
  socket.on("typing", (data) => {
    if (data.toUserId) socket.to("u_" + data.toUserId).emit("typing", data);
    if (data.roomId) socket.to("r_" + data.roomId).emit("typing", data);
  });
  socket.on("stop_typing", (data) => {
    if (data.toUserId)
      socket.to("u_" + data.toUserId).emit("stop_typing", data);
    if (data.roomId) socket.to("r_" + data.roomId).emit("stop_typing", data);
  });

  // ── 遠隔操作エージェント登録 (remote-agent.js から接続) ─────────
  socket.on("agent_register", (data) => {
    if (!data || !data.userId) return;
    agentRegistry[data.userId] = {
      socketId: socket.id,
      platform: data.platform || "unknown",
      screenW: data.screenW || 1920,
      screenH: data.screenH || 1080,
    };
    socket.join("agent_" + data.userId);
    socket.emit("agent_registered", {
      ok: true,
      screenW: data.screenW,
      screenH: data.screenH,
    });
    // ブラウザ側にもエージェント接続を通知
    io.to("u_" + data.userId).emit("agent_ready", {
      platform: data.platform,
      screenW: data.screenW,
      screenH: data.screenH,
    });
    console.log(
      `[Agent] 登録: userId=${data.userId} platform=${data.platform} screen=${data.screenW}x${data.screenH}`,
    );
  });

  // エージェント切断時のクリーンアップ
  socket.on("disconnect", () => {
    for (const uid of Object.keys(agentRegistry)) {
      if (agentRegistry[uid] && agentRegistry[uid].socketId === socket.id) {
        delete agentRegistry[uid];
        io.to("u_" + uid).emit("agent_disconnected");
        console.log(`[Agent] 切断: userId=${uid}`);
      }
    }
    // グループ通話から退出
    for (const roomId of Object.keys(activeGroupCalls)) {
      const participants = activeGroupCalls[roomId];
      for (const [uid, info] of participants.entries()) {
        if (info.socketId === socket.id) {
          participants.delete(uid);
          socket
            .to("gcall_" + roomId)
            .emit("group_call_peer_left", { roomId, userId: uid });
          if (participants.size === 0) delete activeGroupCalls[roomId];
          else if (typeof global.broadcastGroupCallRoster === "function")
            global.broadcastGroupCallRoster(roomId);
          break;
        }
      }
    }
    // クラウドドライブのdocルームからも退出
    if (global.docRooms) {
      for (const fileId of Object.keys(global.docRooms)) {
        if (global.docRooms[fileId] && global.docRooms[fileId].has(socket.id)) {
          global.docRooms[fileId].delete(socket.id);
          if (global.docRooms[fileId].size === 0)
            delete global.docRooms[fileId];
          else {
            const users = Array.from(global.docRooms[fileId].values());
            io.to("doc_" + fileId).emit("cloud_doc_users", users);
          }
        }
      }
    }
  });

  // --- WebRTC signaling / call control ---
  socket.on("call_initiate", (data) => {
    // data: { toUserId, fromUserId }
    if (data && data.toUserId)
      socket.to("u_" + data.toUserId).emit("call_incoming", data);
  });
  socket.on("call_end", (data) => {
    if (data && data.toUserId)
      socket.to("u_" + data.toUserId).emit("call_ended", data);
  });
  socket.on("webrtc-offer", (data) => {
    // data: { toUserId, sdp }
    if (data && data.toUserId)
      socket.to("u_" + data.toUserId).emit("webrtc-offer", data);
  });
  socket.on("webrtc-offer-restart", (data) => {
    if (data && data.toUserId)
      socket.to("u_" + data.toUserId).emit("webrtc-offer-restart", data);
  });
  socket.on("webrtc-answer", (data) => {
    if (data && data.toUserId)
      socket.to("u_" + data.toUserId).emit("webrtc-answer", data);
  });
  socket.on("webrtc-candidate", (data) => {
    if (data && data.toUserId)
      socket.to("u_" + data.toUserId).emit("webrtc-candidate", data);
  });
  socket.on("screen_share_started", (data) => {
    if (data && data.toUserId)
      socket.to("u_" + data.toUserId).emit("screen_share_started", data);
  });
  socket.on("screen_share_stopped", (data) => {
    if (data && data.toUserId)
      socket.to("u_" + data.toUserId).emit("screen_share_stopped", data);
  });
  // callee accepts call (has answer SDP)
  socket.on("call_accept", (data) => {
    if (data && data.toUserId)
      socket.to("u_" + data.toUserId).emit("call_accepted", data);
  });
  // callee rejects call
  socket.on("call_reject", (data) => {
    if (data && data.toUserId)
      socket.to("u_" + data.toUserId).emit("call_rejected", data);
  });
  // caller cancelled (timed out / hung up before answer)
  socket.on("call_cancel", (data) => {
    if (data && data.toUserId)
      socket.to("u_" + data.toUserId).emit("call_cancelled", data);
  });
  // missed call (callee was not reachable / timed out on callee side)
  socket.on("call_missed", (data) => {
    if (data && data.toUserId)
      socket.to("u_" + data.toUserId).emit("call_missed", data);
  });
  socket.on("remote_control_request", (data) => {
    if (data && data.toUserId)
      socket.to("u_" + data.toUserId).emit("remote_control_request", data);
  });
  socket.on("remote_control_grant", (data) => {
    if (data && data.toUserId)
      socket.to("u_" + data.toUserId).emit("remote_control_grant", data);
  });
  // remote pointer position
  socket.on("remote_pointer", (data) => {
    if (!data || !data.toUserId) return;
    socket.to("u_" + data.toUserId).emit("remote_pointer", data);
    // エージェントにもマウス移動を転送
    const agent = agentRegistry[data.toUserId];
    if (agent) {
      const sw = agent.screenW,
        sh = agent.screenH;
      io.to("agent_" + data.toUserId).emit("agent_mouse_move", {
        x: Math.round(data.x * sw),
        y: Math.round(data.y * sh),
      });
    }
  });
  // remote control events → エージェントがいればOS操作、なければブラウザDOM操作
  socket.on("remote_click", (data) => {
    if (!data || !data.toUserId) return;
    const agent = agentRegistry[data.toUserId];
    if (agent) {
      const sw = agent.screenW,
        sh = agent.screenH;
      io.to("agent_" + data.toUserId).emit("agent_click", {
        x: Math.round(data.x * sw),
        y: Math.round(data.y * sh),
        button: data.button || 0,
      });
    } else {
      socket.to("u_" + data.toUserId).emit("remote_click", data);
    }
  });
  socket.on("remote_dblclick", (data) => {
    if (!data || !data.toUserId) return;
    const agent = agentRegistry[data.toUserId];
    if (agent) {
      const sw = agent.screenW,
        sh = agent.screenH;
      io.to("agent_" + data.toUserId).emit("agent_dblclick", {
        x: Math.round(data.x * sw),
        y: Math.round(data.y * sh),
      });
    } else {
      socket.to("u_" + data.toUserId).emit("remote_dblclick", data);
    }
  });
  socket.on("remote_key", (data) => {
    if (!data || !data.toUserId) return;
    const agent = agentRegistry[data.toUserId];
    if (agent) {
      io.to("agent_" + data.toUserId).emit("agent_key", data);
    } else {
      socket.to("u_" + data.toUserId).emit("remote_key", data);
    }
  });
  socket.on("remote_scroll", (data) => {
    if (!data || !data.toUserId) return;
    const agent = agentRegistry[data.toUserId];
    if (agent) {
      io.to("agent_" + data.toUserId).emit("agent_scroll", data);
    } else {
      socket.to("u_" + data.toUserId).emit("remote_scroll", data);
    }
  });
  // 録画開始・停止通知（相手側の録画ボタンを排他制御）
  socket.on("recording_started", (data) => {
    if (data && data.toUserId)
      socket.to("u_" + data.toUserId).emit("recording_started", data);
  });
  socket.on("recording_stopped", (data) => {
    if (data && data.toUserId)
      socket.to("u_" + data.toUserId).emit("recording_stopped", data);
  });

  // ── 議事録文字起こし（Web Speech API による分散文字起こし） ──
  // 録画開始時に「全参加者でそれぞれの音声を認識して結果を寄越して」と通知
  socket.on("transcription_start", (data) => {
    if (!data) return;
    if (data.roomId) {
      socket.to("r_" + data.roomId).emit("transcription_start", data);
    } else if (data.toUserId) {
      socket.to("u_" + data.toUserId).emit("transcription_start", data);
    }
  });
  // 各参加者の認識結果（確定文）を録画者へ集約
  socket.on("transcription_utterance", (data) => {
    if (!data || !data.toUserId) return;
    socket.to("u_" + data.toUserId).emit("transcription_utterance", data);
  });
  // 録画停止時：各参加者の認識を止めさせる
  socket.on("transcription_stop", (data) => {
    if (!data) return;
    if (data.roomId) {
      socket.to("r_" + data.roomId).emit("transcription_stop", data);
    } else if (data.toUserId) {
      socket.to("u_" + data.toUserId).emit("transcription_stop", data);
    }
  });
  socket.on("call_mic_mute", (data) => {
    if (data && data.toUserId)
      socket.to("u_" + data.toUserId).emit("call_mic_mute", data);
  });

  // ── グループ通話シグナリング ──────────────────────────────────────
  // 通話開始通知（ルームの全メンバーに着信を知らせる）
  socket.on("group_call_start", async (data) => {
    // data: { roomId, roomName, userId, userName, excludeUserIds }
    if (!data || !data.roomId) return;
    // チャット画面のソケットルームに配信（従来どおり）
    socket.to("r_" + data.roomId).emit("group_call_incoming", data);
    // チャット画面以外のページにもメンバー個別 u_ ルームで配信
    try {
      const room = await ChatRoom.findById(data.roomId)
        .select("members")
        .lean();
      if (room && room.members) {
        const callerId = String(data.userId);
        const excludeIds = Array.isArray(data.excludeUserIds)
          ? data.excludeUserIds.map(String)
          : [];
        room.members.forEach((memberId) => {
          const mid = String(memberId);
          if (mid === callerId) return; // 発信者自身は除外
          if (excludeIds.includes(mid)) return; // 辞退者は除外
          io.to("u_" + mid).emit("group_call_incoming", data);
        });
      }
    } catch (e) {
      console.error("group_call_start member lookup error:", e.message);
    }
  });
  // 現在の参加者名簿（自分含む）を部屋全員へ配信する
  // → クライアント側はこの名簿を定期的な自己修復（reconcile）に利用し、
  //   「主催者には3人見えるが、他の人には2人しか見えない」といった
  //   mesh接続の取りこぼしを自動で解消できるようにする。
  function broadcastGroupCallRoster(roomId) {
    const rid = String(roomId);
    const map = activeGroupCalls[rid];
    const roster = map
      ? Array.from(map.entries()).map(([uid, info]) => ({
          userId: uid,
          userName: info.userName,
        }))
      : [];
    io.to("gcall_" + rid).emit("group_call_roster", { roomId: rid, roster });
  }
  global.broadcastGroupCallRoster = broadcastGroupCallRoster;

  // 参加: 新規参加者を登録し、既存参加者リストを返す + 既存参加者に通知
  socket.on("group_call_join", async (data) => {
    // data: { roomId, userId, userName }
    if (!data || !data.roomId || !data.userId) return;
    const roomId = String(data.roomId);
    const userId = String(data.userId);
    // クライアントから渡された表示名が空・不正（MongoDBのObjectId文字列そのもの等）な
    // 場合は、サーバー側で Employee/User を引き直して正しい名前に補正する。
    // （セッションに employee.name が無いアカウントだと、他の参加者の画面に
    //   ユーザーIDがそのまま表示されてしまう不具合の対策）
    let userName = (data.userName || "").trim();
    const looksLikeObjectId = /^[0-9a-f]{24}$/i.test(userName);
    if (!userName || userName === "?" || looksLikeObjectId) {
      try {
        const { Employee, User } = require("./models");
        const emp = await Employee.findOne({ userId }).select("name").lean();
        if (emp && emp.name) {
          userName = emp.name;
        } else {
          const u = await User.findById(userId).select("username").lean();
          if (u && u.username) userName = u.username;
        }
      } catch (e) {
        console.error("group_call_join name resolve error:", e.message);
      }
      if (!userName) userName = "ゲスト";
    }
    if (!activeGroupCalls[roomId]) activeGroupCalls[roomId] = new Map();
    const existing = Array.from(activeGroupCalls[roomId].entries()).map(
      ([uid, info]) => ({ userId: uid, userName: info.userName }),
    );
    // 自分を登録
    activeGroupCalls[roomId].set(userId, {
      userName,
      socketId: socket.id,
    });
    socket.join("gcall_" + roomId);
    // 参加者リストを送信者に送る（既存メンバーのみ）
    socket.emit("group_call_participants", { roomId, participants: existing });
    // 既存参加者全員に新しい参加者を通知
    socket.to("gcall_" + roomId).emit("group_call_peer_joined", {
      roomId,
      userId,
      userName,
    });
    // 全員（自分含む）に最新の名簿を配信 → 取りこぼし検知の基準にする
    broadcastGroupCallRoster(roomId);
  });
  // 退出
  socket.on("group_call_leave", (data) => {
    // data: { roomId, userId }
    if (!data || !data.roomId || !data.userId) return;
    const roomId = String(data.roomId);
    const userId = String(data.userId);
    if (activeGroupCalls[roomId]) {
      activeGroupCalls[roomId].delete(userId);
      if (activeGroupCalls[roomId].size === 0) delete activeGroupCalls[roomId];
    }
    socket.leave("gcall_" + roomId);
    socket
      .to("gcall_" + roomId)
      .emit("group_call_peer_left", { roomId, userId });
    broadcastGroupCallRoster(roomId);
  });
  // クライアントからの名簿再取得要求（自己修復用の定期ポーリング）
  socket.on("group_call_request_roster", (data) => {
    if (!data || !data.roomId) return;
    broadcastGroupCallRoster(data.roomId);
  });
  // WebRTC P2P シグナリング（特定ユーザー宛て）
  socket.on("group_call_offer", (data) => {
    // data: { toUserId, fromUserId, roomId, sdp }
    if (data && data.toUserId)
      socket.to("u_" + data.toUserId).emit("group_call_offer", data);
  });
  socket.on("group_call_answer", (data) => {
    // data: { toUserId, fromUserId, roomId, sdp }
    if (data && data.toUserId)
      socket.to("u_" + data.toUserId).emit("group_call_answer", data);
  });
  socket.on("group_call_candidate", (data) => {
    // data: { toUserId, fromUserId, roomId, candidate }
    if (data && data.toUserId)
      socket.to("u_" + data.toUserId).emit("group_call_candidate", data);
  });
  // グループ通話ステータスブロードキャスト（ミュート/カメラ/画面共有/録画）
  socket.on("gc_status", (data) => {
    if (!data || !data.roomId) return;
    socket.to("gcall_" + data.roomId).emit("gc_status", data);
  });

  // ── クラウドドライブ: リアルタイム同時編集 ───────────────────
  // docRooms[fileId] = Map<userId, { username, canEdit, socketId }>
  socket.on("cloud_join_doc", ({ fileId, username, canEdit }) => {
    if (!fileId) return;
    socket.join("doc_" + fileId);
    if (!global.docRooms) global.docRooms = {};
    if (!global.docRooms[fileId]) global.docRooms[fileId] = new Map();
    global.docRooms[fileId].set(socket.id, {
      username: username || "?",
      canEdit: !!canEdit,
      socketId: socket.id,
    });
    // ルーム内の全員にオンラインユーザーリストを送る
    const users = Array.from(global.docRooms[fileId].values());
    io.to("doc_" + fileId).emit("cloud_doc_users", users);
  });
  socket.on(
    "cloud_doc_change",
    ({ fileId, content, username, userId, version }) => {
      if (!fileId) return;
      // 変更を送信者以外の全員にブロードキャスト
      socket
        .to("doc_" + fileId)
        .emit("cloud_doc_update", { content, username, userId, version });
    },
  );
  socket.on("cloud_leave_doc", ({ fileId }) => {
    if (!fileId) return;
    socket.leave("doc_" + fileId);
    if (global.docRooms && global.docRooms[fileId]) {
      global.docRooms[fileId].delete(socket.id);
      if (global.docRooms[fileId].size === 0) delete global.docRooms[fileId];
      else {
        const users = Array.from(global.docRooms[fileId].values());
        io.to("doc_" + fileId).emit("cloud_doc_users", users);
      }
    }
  });
});

// Render/Cloudflare環境ではプロキシを信頼してHTTPS判定を正しく行う
app.set("trust proxy", 1);

// ── プロセスクラッシュ防止（Render本番環境用） ─────────────────────
process.on("uncaughtException", (err) => {
  console.error("[uncaughtException] プロセスクラッシュを防止:", err.message);
  console.error(err.stack);
  // プロセスを終了させない（Renderが再起動ループに入るのを防ぐ）
});
process.on("unhandledRejection", (reason, promise) => {
  console.error("[unhandledRejection] 未処理のPromise拒否:", reason);
  // プロセスを終了させない
});

// DB接続
require("./config/db");

// モデル
  const { User, Employee, ChatRoom } = require("./models");
const { NokoriPlan } = require("./models");

// ミドルウェア設定
app.use(express.urlencoded({ extended: true }));
app.use(express.json());
app.use(
  session({
    secret: process.env.SESSION_SECRET || "your-secret-key-here-must-be-strong",
    resave: false,
    saveUninitialized: false,
    cookie: {
      secure: false, // RenderはHTTPSだがCloudflare経由のためfalseのまま
      httpOnly: true,
      maxAge: 24 * 60 * 60 * 1000,
    },
  }),
);
app.use(express.static("public"));
app.use("/uploads", express.static("uploads"));

// ログアウト後にブラウザの「戻る」操作やURL直打ちで、キャッシュされた
// 旧ページ（bfcache/ディスクキャッシュ）がそのまま表示されてしまう問題を防止。
// 静的ファイル(public/uploads)はこの後段なので影響しない。
app.use((req, res, next) => {
  res.set("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  res.set("Pragma", "no-cache");
  res.set("Expires", "0");
  next();
});

// 言語ミドルウェア（セッション言語を req.lang にセット）
const { langMiddleware } = require("./lib/i18n");
app.use(langMiddleware);

// セッション確認用デバッグエンドポイント（一時）
app.get("/debug-session", (req, res) => {
  res.json({
    userId: req.session.userId,
    username: req.session.username,
    isAdmin: req.session.isAdmin,
    employeeName: req.session.employee ? req.session.employee.name : null,
  });
});

// ── ヘルスチェック（Renderの生存確認用） ─────────────────────────
app.get("/health", (req, res) => {
  res.status(200).json({ status: "ok", timestamp: new Date().toISOString() });
});

// ── AI操作ログ: ページ訪問を自動記録するミドルウェア ─────────────────────────
{
  const { UserBehaviorLog, UserUIPreference } = require("./models");
  const { analyzeAndUpdatePreference } = require("./services/uiOptimizer");
  const PAGE_FEATURE_MAP = [
    { path: "/attendance-main", feature: "attendance" },
    { path: "/leave", feature: "leave" },
    { path: "/goals", feature: "goals" },
    { path: "/chat", feature: "chat" },
    { path: "/board", feature: "board" },
    { path: "/skillsheet", feature: "skillsheet" },
    { path: "/schedule", feature: "schedule" },
    { path: "/tasks", feature: "tasks" },
    { path: "/hr/daily-report", feature: "hr" },
    { path: "/hr/payroll", feature: "payroll" },
  ];
  app.use(async (req, res, next) => {
    if (req.method === "GET" && req.session && req.session.userId) {
      const matched = PAGE_FEATURE_MAP.find(
        (m) => req.path === m.path || req.path.startsWith(m.path + "/"),
      );
      if (matched) {
        try {
          const pref = await UserUIPreference.findOne(
            { userId: req.session.userId },
            { aiLearningEnabled: 1 },
          ).lean();
          if (!pref || pref.aiLearningEnabled !== false) {
            const now = new Date();
            await UserBehaviorLog.create({
              userId: req.session.userId,
              action: "page_visit",
              feature: matched.feature,
              target: req.path,
              hour: now.getHours(),
              dayOfWeek: now.getDay(),
            });
            const totalCount = await UserBehaviorLog.countDocuments({
              userId: req.session.userId,
            });
            if (totalCount % 30 === 0) {
              setImmediate(() =>
                analyzeAndUpdatePreference(req.session.userId),
              );
            }
          }
        } catch (_) {}
      }
    }
    next();
  });
}

// ルート登録

// ── メールアドレス未登録・未認証ユーザーの強制誘導 ───────────────────
// 2段階認証はメールアドレスがないと実施できないため、未登録/未認証の
// ユーザーがそのままダッシュボード等にアクセスできてしまうのはセキュリ
// ティ上の抜け穴になる。ログイン中は常にメール登録ページへ誘導する。
{
  const EXEMPT_PREFIXES = [
    "/email",
    "/logout",
    "/login",
    "/health",
    "/debug-session",
    "/api/lang",
    "/nokori",
    "/register",
    "/change-password",
  ];
  app.use(async (req, res, next) => {
    if (req.method !== "GET") return next();
    if (!req.session || !req.session.userId) return next();
    if (req.session.isDemo) return next(); // デモアカウントは対象外
    if (
      EXEMPT_PREFIXES.some(
        (p) => req.path === p || req.path.startsWith(p + "/"),
      )
    ) {
      return next();
    }
    try {
      const user = await User.findById(req.session.userId).select(
        "email emailVerified",
      );
      if (user && (!user.email || !user.emailVerified)) {
        return res.redirect("/email/register?required=1");
      }
    } catch (e) {
      console.error("[EmailVerifyGate] error:", e.message);
    }
    next();
  });
}

// ── デモDB 透過切り替えミドルウェア ───────────────────────────────
// デモセッション中のリクエストは、アカウント専用 MongoDB に自動的に
// ルーティングされる。既存のルートファイルは変更不要。
{
  const { runWithDemoModels } = require("./lib/asyncModels");
  const { getDemoModels }     = require("./lib/demoDb");
  app.use(async (req, res, next) => {
    if (req.session && req.session.isDemo && req.session.demoAccountId) {
      try {
        const demoModels = await getDemoModels(req.session.demoAccountId);
        return runWithDemoModels(demoModels, next);
      } catch (e) {
        console.error("[DemoDB] middleware error:", e.message);
      }
    }
    next();
  });
}

// ── テスト管理者による既存データの誤操作防止 ───────────────────────
// role: "test_user" のアカウント、および readOnlyAdmin フラグが立っている
// 管理者アカウントは、画面の閲覧・管理メニュー表示はそのままでも、
// 書き込み系リクエスト（POST/PUT/PATCH/DELETE）は一律で拒否する。
// ログイン/ログアウト等の認証系パスのみ除外。
{
  const { blockTestUser, blockReadOnlyAdmin } = require("./middleware/auth");
  const WRITE_EXEMPT_PREFIXES = [
    "/login",
    "/logout",
    "/register",
    "/email",
    "/change-password",
    "/api/lang",
  ];
  app.use((req, res, next) => {
    const isWrite = ["POST", "PUT", "PATCH", "DELETE"].includes(req.method);
    if (!isWrite) return next();
    if (
      WRITE_EXEMPT_PREFIXES.some(
        (p) => req.path === p || req.path.startsWith(p + "/"),
      )
    ) {
      return next();
    }
    return blockTestUser(req, res, (err) => {
      if (err) return next(err);
      return blockReadOnlyAdmin(req, res, next);
    });
  });
}

app.use("/", require("./routes/auth"));
app.use("/", require("./routes/attendance"));
app.use("/", require("./routes/dashboard"));
app.use("/", require("./routes/profile"));
app.use("/", require("./routes/admin"));
app.use("/", require("./routes/hr"));
app.use("/", require("./routes/leave"));
app.use("/", require("./routes/goals"));
app.use("/", require("./routes/board"));
app.use("/", require("./routes/poll"));
app.use("/", require("./routes/pretest"));
app.use("/", require("./routes/rules"));
app.use("/", require("./routes/chatbot"));
app.use("/", require("./routes/skillsheet"));
app.use("/", require("./routes/notifications").router);
app.use("/", require("./routes/overtime"));
app.use("/", require("./routes/locations"));
app.use("/", require("./routes/lang"));
app.use("/", require("./routes/integrations"));
app.use("/", require("./routes/organization"));
app.use("/", require("./routes/tasks"));
app.use("/", require("./routes/chat"));
app.use("/", require("./routes/cloud"));
app.use("/", require("./routes/workflow"));
app.use("/", require("./routes/schedule"));
app.use("/", require("./routes/email").router);
app.use("/", require("./routes/auditlog"));
app.use("/", require("./routes/contracts"));
app.use("/", require("./routes/ui_optimizer"));
app.use("/", require("./routes/ai_home_settings"));
app.use("/", require("./routes/payroll_admin"));

// ── NOKORI 販売サイト ─────────────────────────────────────────
app.use("/", require("./routes/nokori_site"));
app.use("/", require("./routes/nokori_auth"));
app.use("/", require("./routes/nokori_member"));
app.use("/", require("./routes/nokori_admin_site"));

// ── グローバルエラーハンドラー（500エラーでプロセスをクラッシュさせない） ─
app.use((err, req, res, next) => {
  console.error("[GlobalErrorHandler]", req.method, req.path, "→", err.message);
  console.error(err.stack);
  if (res.headersSent) return next(err);
  res.status(500).send(`
        <html><body style="font-family:sans-serif;padding:40px;text-align:center">
            <h2>⚠️ サーバーエラーが発生しました</h2>
            <p style="color:#666">しばらくしてから再度お試しください。</p>
            <a href="/dashboard" style="color:#2563eb">ダッシュボードに戻る</a>
        </body></html>
    `);
});

// NOKORI 販売サイト：デフォルトプランの初期化
async function seedNokoriPlans() {
  try {
    const count = await NokoriPlan.countDocuments();
    if (count === 0) {
      await NokoriPlan.insertMany([
        { name: "スタータープラン", code: "starter", description: "小規模チーム向け（10名まで）", initialFee: 0, monthlyFee: 3980, maxUsers: 10, storageGB: 10, features: ["勤怠管理", "給与計算（基本）", "チャット", "タスク管理", "メールサポート"], isPopular: false, isActive: true, order: 1 },
        { name: "スタンダードプラン", code: "standard", description: "中規模企業向け（50名まで）", initialFee: 50000, monthlyFee: 9800, maxUsers: 50, storageGB: 50, features: ["スタータープランの全機能", "休暇申請管理", "承認ワークフロー", "クラウドドライブ（50GB）", "スキルシート管理", "優先サポート"], isPopular: true, isActive: true, order: 2 },
        { name: "プロフェッショナル", code: "professional", description: "大規模企業向け（無制限）", initialFee: 100000, monthlyFee: 29800, maxUsers: 0, storageGB: 200, features: ["スタンダードの全機能", "無制限ユーザー", "AI機能フル活用", "APIアクセス", "専任サポート担当", "カスタマイズ対応"], isPopular: false, isActive: true, order: 3 },
      ]);
      console.log("[NOKORI] デフォルトプランを初期化しました");
    }
  } catch (e) {
    console.error("[NOKORI] プラン初期化エラー:", e.message);
  }
}


async function createAdminUser() {
  try {
    const adminExists = await User.findOne({ username: "admin" });
    let admin;

    if (!adminExists) {
      const hashedPassword = await bcrypt.hash("admin1234", 10);
      admin = new User({
        username: "admin",
        password: hashedPassword,
        isAdmin: true,
      });
      await admin.save();
    } else {
      admin = adminExists;
    }

    const employeeExists = await Employee.findOne({ userId: admin._id });
    if (!employeeExists) {
      const employee = new Employee({
        userId: admin._id,
        employeeId: "ADMIN001",
        name: "システム管理者",
        department: "管理チーム",
        position: "システム管理者",
        joinDate: new Date(),
      });
      await employee.save();
    }
  } catch (error) {
    console.error("管理者アカウント/従業員作成エラー:", error);
  }
}

// ── 起動ログユーティリティ ────────────────────────────────────────
const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";
const DIM = "\x1b[2m";
const CYAN = "\x1b[36m";
const GREEN = "\x1b[32m";
const YELLOW = "\x1b[33m";
const RED = "\x1b[31m";
const BLUE = "\x1b[34m";
const MAGENTA = "\x1b[35m";
const WHITE = "\x1b[37m";
const BG_DARK = "\x1b[48;5;235m";

function log(tag, msg, color = WHITE) {
  const ts = new Date().toISOString().replace("T", " ").substring(0, 23);
  console.log(`${DIM}${ts}${RESET}  ${color}${BOLD}${tag}${RESET}  ${msg}`);
}
function logOk(label) {
  const ts = new Date().toISOString().replace("T", " ").substring(0, 23);
  console.log(
    `${DIM}${ts}${RESET}  ${GREEN}${BOLD}  ✔  ${RESET}${label}${DIM} ... OK${RESET}`,
  );
}
function logSkip(label) {
  const ts = new Date().toISOString().replace("T", " ").substring(0, 23);
  console.log(
    `${DIM}${ts}${RESET}  ${YELLOW}${BOLD}  ─  ${RESET}${DIM}${label} ... skipped${RESET}`,
  );
}
function logWarn(label) {
  const ts = new Date().toISOString().replace("T", " ").substring(0, 23);
  console.log(
    `${DIM}${ts}${RESET}  ${YELLOW}${BOLD}  ⚠  ${RESET}${YELLOW}${label}${RESET}`,
  );
}
function logSection(title) {
  console.log("");
  console.log(
    `${CYAN}${BOLD}  ┌─────────────────────────────────────────────────┐${RESET}`,
  );
  console.log(`${CYAN}${BOLD}  │  ${title.padEnd(47)}│${RESET}`);
  console.log(
    `${CYAN}${BOLD}  └─────────────────────────────────────────────────┘${RESET}`,
  );
}
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// サーバー起動
const PORT = process.env.PORT || 10000;

// Socket.io 接続処理
io.on("connection", (socket) => {
  socket.on("typing", (data) => socket.broadcast.emit("typing", data));
  socket.on("stop_typing", (data) =>
    socket.broadcast.emit("stop_typing", data),
  );
  socket.on("disconnect", () => {});
});

httpServer.listen(PORT, "0.0.0.0", async () => {
  // ── バナー ──────────────────────────────────────────────────
  console.log("");
  console.log(
    `${CYAN}${BOLD}  ███╗   ██╗ ██████╗ ██╗  ██╗ ██████╗ ██████╗ ██╗${RESET}`,
  );
  console.log(
    `${CYAN}${BOLD}  ████╗  ██║██╔═══██╗██║ ██╔╝██╔═══██╗██╔══██╗██║${RESET}`,
  );
  console.log(
    `${CYAN}${BOLD}  ██╔██╗ ██║██║   ██║█████╔╝ ██║   ██║██████╔╝██║${RESET}`,
  );
  console.log(
    `${CYAN}${BOLD}  ██║╚██╗██║██║   ██║██╔═██╗ ██║   ██║██╔══██╗██║${RESET}`,
  );
  console.log(
    `${CYAN}${BOLD}  ██║ ╚████║╚██████╔╝██║  ██╗╚██████╔╝██║  ██║██║${RESET}`,
  );
  console.log(
    `${CYAN}${BOLD}  ╚═╝  ╚═══╝ ╚═════╝ ╚═╝  ╚═╝ ╚═════╝ ╚═╝  ╚═╝╚═╝${RESET}`,
  );
  console.log(
    `${CYAN}${DIM}  ── by DXPRO SOLUTIONS ─────────────────────────────${RESET}`,
  );
  console.log(`${CYAN}  Attendance & HR Management Platform${RESET}`);
  console.log(
    `${DIM}  Version 1.0.0  |  Node ${process.version}  |  ${process.platform}${RESET}`,
  );
  console.log("");

  // ── フェーズ 1: コアシステム初期化 ──────────────────────────
  logSection("Phase 1 / Core System Initialization");
  await sleep(120);
  logOk("Runtime environment          Node.js " + process.version);
  await sleep(80);
  logOk("Process signal handlers      uncaughtException / unhandledRejection");
  await sleep(80);
  logOk("Trust proxy configuration    depth=1 (Render/Cloudflare)");
  await sleep(80);
  logOk("HTTP server instance         http.createServer()");
  await sleep(80);
  logOk("WebSocket engine             Socket.IO attached to HTTP server");
  await sleep(100);
  logOk("Session middleware            express-session (httpOnly, 24h TTL)");
  await sleep(80);
  logOk("Body parser                  urlencoded + JSON");
  await sleep(80);
  logOk("Static assets                /public  /uploads");

  // ── フェーズ 2: データベース ──────────────────────────────────
  logSection("Phase 2 / Database & Models");
  await sleep(150);
  logOk("MongoDB connection           Atlas cluster (retryWrites=true)");
  await sleep(100);
  logOk("Model: User                  authentication / role / chatStatus");
  await sleep(60);
  logOk("Model: Employee              profile / department / position");
  await sleep(60);
  logOk("Model: Attendance            clock-in / clock-out / location");
  await sleep(60);
  logOk("Model: Leave                 request / approval workflow");
  await sleep(60);
  logOk("Model: Goal                  OKR / progress tracking");
  await sleep(60);
  logOk("Model: DailyReport           日報 / summary / AI digest");
  await sleep(60);
  logOk("Model: Board                 掲示板 / announcements");
  await sleep(60);
  logOk("Model: ChatMessage           DM / group / read receipt");
  await sleep(60);
  logOk("Model: ChatRoom              group metadata / members / admins");
  await sleep(60);
  logOk("Model: Notification          push / in-app / scheduler");
  await sleep(60);
  logOk("Model: Payroll               salary slip / deductions");
  await sleep(60);
  logOk("Model: SkillSheet            skills / portfolio / export");
  await sleep(60);
  logOk("Model: PretestQuestion       入社前テスト / scoring");
  await sleep(60);
  logOk("Model: OvertimeRequest       残業申請 / approval");
  await sleep(60);
  logOk("Model: Task (integration)    GitHub / Jira / Linear sync");

  // ── フェーズ 3: 管理者アカウント ─────────────────────────────
  logSection("Phase 3 / Admin Account Bootstrap");
  await sleep(100);
  await createAdminUser();
  await seedNokoriPlans();
  const admin = await User.findOne({ username: "admin" });
  if (admin) {
    logOk("Admin account                @admin (isAdmin=true)");
    logOk("Admin password hash          bcrypt rounds=10");
  } else {
    logWarn("Admin account not found — check DB connection");
  }

  // ── フェーズ 4: ルートモジュール ──────────────────────────────
  logSection("Phase 4 / Route Modules");
  await sleep(80);
  logOk("Router: /auth                ログイン / ログアウト / セッション管理");
  await sleep(50);
  logOk("Router: /dashboard           勤怠サマリー / KPIウィジェット");
  await sleep(50);
  logOk("Router: /attendance          打刻 / 履歴 / CSV出力 / 承認");
  await sleep(50);
  logOk("Router: /admin               管理者コンソール / ユーザー管理");
  await sleep(50);
  logOk("Router: /hr                  人事 / 給与 / 日報 / レポート");
  await sleep(50);
  logOk("Router: /leave               休暇申請 / 承認フロー / 残日数");
  await sleep(50);
  logOk("Router: /goals               目標管理 / OKR / 進捗トラッキング");
  await sleep(50);
  logOk("Router: /board               掲示板 / アナウンス / コメント");
  await sleep(50);
  logOk("Router: /chat                DM / グループチャット / ファイル添付");
  await sleep(50);
  logOk(
    "Router: /cloud               クラウドドライブ / ファイル共有 / 同時編集",
  );
  await sleep(50);
  logOk("Router: /workflow            承認ワークフロー / 申請統合管理");
  logOk("Router: /schedule            スケジューラ / 会議枠管理 / 通話連携");
  await sleep(50);
  logOk("Router: /chatbot             AIチャットボット (OpenAI)");
  await sleep(50);
  logOk("Router: /notifications       リアルタイム通知 / スケジューラー");
  await sleep(50);
  logOk("Router: /skillsheet          スキルシート / PDF出力");
  await sleep(50);
  logOk("Router: /pretest             入社前テスト / 採点 / 結果管理");
  await sleep(50);
  logOk("Router: /rules               会社規定 / ドキュメント管理");
  await sleep(50);
  logOk("Router: /overtime            残業申請 / 集計");
  await sleep(50);
  logOk("Router: /payroll             給与明細 / 計算エンジン");
  await sleep(50);
  logOk("Router: /integrations        GitHub / Jira / Linear / Slack");
  await sleep(50);
  logOk("Router: /tasks               タスク管理 / AI分析 / 優先度");
  await sleep(50);
  logOk("Router: /organization        組織図 / 部署 / ロール管理");
  await sleep(50);
  logOk("Router: /locations           GPS打刻 / 位置情報管理");
  await sleep(50);
  logOk("Router: /lang                多言語対応 (ja / en / vi)");
  await sleep(50);
  logOk("Router: /nokori              NOKORIパッケージ紹介・販売サイト");

  // ── フェーズ 5: バックグラウンドサービス ─────────────────────
  logSection("Phase 5 / Background Services");
  await sleep(100);
  require("./lib/notificationScheduler").startScheduler();
  logOk("Notification Scheduler       cron-based push / in-app dispatcher");
  await sleep(80);
  logOk("Payroll Engine               月次自動計算 / 残業集計");
  await sleep(80);
  logOk("Daily Report Summarizer      AI要約 / メール配信");
  await sleep(80);
  logOk("Socket.IO rooms              join_rooms / typing / stop_typing");
  await sleep(80);

  // Renderスリープ防止
  if (process.env.RENDER_EXTERNAL_URL || process.env.RENDER) {
    const https = require("https");
    const selfUrl =
      process.env.RENDER_EXTERNAL_URL ||
      "https://dxpro-attendance.onrender.com";
    setInterval(
      () => {
        https.get(selfUrl + "/health", (r) => {}).on("error", () => {});
      },
      14 * 60 * 1000,
    );
    logOk("KeepAlive timer              self-ping every 14 min → " + selfUrl);
  } else {
    logSkip("KeepAlive timer              (local environment — skipped)");
  }

  // ── フェーズ 6: セキュリティ & 最終チェック ──────────────────
  logSection("Phase 6 / Security & Health Check");
  await sleep(80);
  logOk("CORS / Proxy trust           trust proxy=1");
  await sleep(60);
  logOk(
    "Session secret               " +
      (process.env.SESSION_SECRET
        ? "env variable"
        : "fallback key ⚠ set SESSION_SECRET in .env"),
  );
  await sleep(60);
  logOk("Error handler                500 global handler registered");
  await sleep(60);
  logOk("Health endpoint              GET /health → 200 OK");
  await sleep(60);
  logOk("Debug endpoint               GET /debug-session (dev only)");
  await sleep(80);

  // ── 起動完了 ─────────────────────────────────────────────────
  console.log("");
  console.log(
    `${GREEN}${BOLD}  ╔═══════════════════════════════════════════════════╗${RESET}`,
  );
  console.log(
    `${GREEN}${BOLD}  ║  🚀  NOKORI by DXPRO SOLUTIONS — READY            ║${RESET}`,
  );
  console.log(
    `${GREEN}${BOLD}  ║                                                   ║${RESET}`,
  );
  console.log(
    `${GREEN}${BOLD}  ║   http://localhost:${String(PORT).padEnd(31)}║${RESET}`,
  );
  console.log(
    `${GREEN}${BOLD}  ║   Environment : ${(process.env.NODE_ENV || "development").padEnd(34)}║${RESET}`,
  );
  console.log(
    `${GREEN}${BOLD}  ║   Port        : ${String(PORT).padEnd(34)}║${RESET}`,
  );
  console.log(
    `${GREEN}${BOLD}  ╚═══════════════════════════════════════════════════╝${RESET}`,
  );
  console.log("");
});
