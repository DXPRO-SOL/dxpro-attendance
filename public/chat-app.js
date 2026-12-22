// ==============================
// public/chat-app.js - チャットクライアント全面改版
// DM・グループチャット・ファイル添付・メッセージ編集・既読表示
// ==============================
(function () {
  "use strict";

  // ── 初期データ読み込み ──────────────────────────────────
  const initEl = document.getElementById("sc-init");
  if (!initEl) return;
  const C = JSON.parse(initEl.textContent); // mode, myId, myName, ...

  const MODE = C.mode;
  const MY_ID = C.myId;
  const MY_NAME = C.myName;
  const MY_INIT = C.myInitial;
  const MY_PHOTO = C.myPhoto || "";
  const ALL_USERS = C.allUsers || [];
  const ROOM_IDS = C.roomIds || [];
  // DM用
  const TARGET_ID = C.targetId || null;
  const TARGET_NAME = C.targetName || "";
  const TARGET_PHOTO = C.targetPhoto || "";
  // Room用
  const ROOM_ID = C.roomId || null;
  const ROOM_NAME = C.roomName || "";
  const ROOM_GITHUB_LINK = C.githubLink || null;
  let ROOM_MEMBERS = C.members || [];

  // ── @メンション候補 ──────────────────────────────────────
  // 氏名にスペース（全角含む）が入っている場合でも「@ジョンヘソク」のような
  // スペース無し表記で検索・ハイライトできるようにする
  function expandNameVariants(name) {
    const noSpace = String(name || "").replace(/[\s\u3000]/g, "");
    return noSpace && noSpace !== name ? [name, noSpace] : [name];
  }

  let MENTION_CANDIDATES = [];
  if (MODE === "room") {
    MENTION_CANDIDATES = ROOM_MEMBERS.filter(
      (m) => String(m._id) !== String(MY_ID),
    )
      .map((m) => {
        const name = (m.emp && m.emp.name) || m.username || "";
        if (!name) return null;
        return {
          id: m._id,
          name,
          searchKey: name.replace(/[\s\u3000]/g, "").toLowerCase(),
        };
      })
      .filter(Boolean);
    MENTION_CANDIDATES.push({
      id: "all",
      name: "全員",
      searchKey: "全員all전체everyone",
    });
  } else if (MODE === "dm" && TARGET_ID && TARGET_NAME) {
    MENTION_CANDIDATES = [
      {
        id: TARGET_ID,
        name: TARGET_NAME,
        searchKey: TARGET_NAME.replace(/[\s\u3000]/g, "").toLowerCase(),
      },
    ];
  }
  const MENTION_NAMES = [
    ...new Set(
      MENTION_CANDIDATES.map((c) => c.name)
        .concat([MY_NAME])
        .filter(Boolean)
        .flatMap((n) => expandNameVariants(n)),
    ),
  ];
  // 表示名（スペース無し表記含む）→ 候補オブジェクトの逆引きマップ
  // （既存メッセージのメンション表示をロック済みチップへ変換する際に使用）
  const MENTION_NAME_TO_CAND = {};
  MENTION_CANDIDATES.forEach((c) => {
    expandNameVariants(c.name).forEach((n) => {
      MENTION_NAME_TO_CAND[n] = c;
    });
  });
  if (MY_NAME) {
    expandNameVariants(MY_NAME).forEach((n) => {
      if (!MENTION_NAME_TO_CAND[n])
        MENTION_NAME_TO_CAND[n] = { id: MY_ID, name: MY_NAME };
    });
  }
  function findMentionCandidateByName(name) {
    return MENTION_NAME_TO_CAND[name] || null;
  }

  // アバター丸：登録写真があれば画像、なければイニシャル
  function avatarHtml(name, photo) {
    if (photo) {
      return (
        '<img src="' + esc(photo) + '" alt="' + esc(name || "") + '">'
      );
    }
    return esc((name || "?").charAt(0).toUpperCase());
  }
  // ユーザーIDから写真を解決（自分／DM相手／ルームメンバー）
  function photoForUser(userId) {
    if (String(userId) === String(MY_ID)) return MY_PHOTO;
    if (MODE === "dm") return TARGET_PHOTO;
    if (MODE === "room") {
      const m = ROOM_MEMBERS.find((x) => String(x._id) === String(userId));
      return m && m.emp ? m.emp.photo || "" : "";
    }
    return "";
  }
  // アバターをクリック可能にする属性文字列（プロフィールポップオーバー表示用）
  function avatarClickAttrs(userId) {
    if (!userId) return "";
    return (
      ' data-uid="' +
      esc(String(userId)) +
      '" style="cursor:pointer" onclick="chatApp.showProfilePopover(event,\'' +
      esc(String(userId)) +
      "')\""
    );
  }

  let replyToId = null;
  let editingMsgId = null;
  let emojiForMsgId = null; // null = 入力欄用
  let pendingFiles = []; // { file, dataUrl?, name }
  let pendingSticker = null; // { url, name } 送信待ちスタンプ
  let stampCache = null; // スタンプ一覧キャッシュ
  let typingTimer = null;
  let autoStatusTimer = null;
  let autoBreakTimer = null;
  let curAutoStatus = null; // null = 未送信（ページロード時に必ず送信させる）

  // ── Socket.io ────────────────────────────────────────────
  const socket = io();
  // 接続（および再接続）のたびにルームへ参加
  socket.on("connect", () => {
    socket.emit("join_rooms", { userId: MY_ID, roomIds: ROOM_IDS });
    if (ROOM_ID) socket.emit("join_room", { roomId: ROOM_ID });
  });
  socket.emit("join_rooms", { userId: MY_ID, roomIds: ROOM_IDS });
  if (ROOM_ID) socket.emit("join_room", { roomId: ROOM_ID });

  // Track which message IDs we've already appended locally to avoid duplicates
  // (upload response + socket broadcast racing can insert the same message twice).
  const appendedMsgIds = new Set();

  // ── 他ページ着信「応答」→ チャットページ遷移の自動応答処理 ──────
  // call-listener.js が sessionStorage に SDP を保存して遷移してくる
  if (MODE === "dm" && TARGET_ID) {
    try {
      const _raw = sessionStorage.getItem("cl_auto_accept");
      if (_raw) {
        const _d = JSON.parse(_raw);
        if (_d.fromUserId === TARGET_ID && _d.sdp) {
          sessionStorage.removeItem("cl_auto_accept");
          pendingOffer = { fromUserId: _d.fromUserId, sdp: _d.sdp };
          // ページの準備が整ってから自動応答（1秒待機）
          setTimeout(() => {
            if (pendingOffer) {
              console.log(
                "[call-listener] 自動応答: pendingOffer を復元して acceptCall()",
              );
              acceptCall();
            }
          }, 1000);
        }
      }
    } catch (_) {}
  }

  // ── スケジューラからのワンクリック発信（autoCall=1） ──────────
  if (MODE === "dm" && TARGET_ID) {
    const _autoParams = new URLSearchParams(window.location.search);
    if (_autoParams.get("autoCall") === "1") {
      history.replaceState(null, "", window.location.pathname); // URLをクリーン化
      setTimeout(() => {
        doStartCall(TARGET_ID);
      }, 1500);
    }
  }

  // ── スケジューラからのグループ通話自動起動（autoGroupCall=1） ──
  if (MODE === "room" && ROOM_ID) {
    const _gcParams = new URLSearchParams(window.location.search);
    if (_gcParams.get("autoGroupCall") === "1") {
      // 辞退者IDリストを取得（カンマ区切り）
      const _excludeRaw = _gcParams.get("excludeUserIds") || "";
      const _excludeIds = _excludeRaw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      history.replaceState(null, "", window.location.pathname); // URLをクリーン化
      // chatApp は IIFE 末尾で window.chatApp に代入されるため、
      // スクリプト実行後（2秒待機）で確実に呼び出す
      setTimeout(() => {
        if (window.chatApp && window.chatApp.doStartGroupCall) {
          window.chatApp.doStartGroupCall(_excludeIds);
        }
      }, 2000);
    }
  }

  // ── Socket イベント ───────────────────────────────────────
  socket.on("new_message", (msg) => {
    // DM: 現在開いている相手(TARGET_ID)から自分(MY_ID)宛てのメッセージのみを反映する。
    // 以前は msg.toUserId === MY_ID だけで判定していたため、別の相手から届いた
    // メッセージが今開いている別のDM画面に誤って表示されるバグがあった。
    const relevantDM =
      MODE === "dm" &&
      msg.fromUserId === TARGET_ID &&
      msg.toUserId === MY_ID;
    const relevantDMMy =
      MODE === "dm" && msg.fromUserId === MY_ID && msg.toUserId === TARGET_ID;
    const relevantRoom = MODE === "room" && msg.roomId === ROOM_ID;
    if (!relevantDM && !relevantDMMy && !relevantRoom) return;
    // Prevent duplicates: prefer our appendedMsgIds set (more reliable than DOM queries)
    if (msg._id && appendedMsgIds.has(String(msg._id))) return;
    // Fallback DOM check
    if (msg._id && document.querySelector('[data-id="' + msg._id + '"]')) {
      appendedMsgIds.add(String(msg._id));
      return;
    }
    appendMessage(msg);
    scrollBottom(true);
    // 受信音（他ユーザーからのメッセージのみ）
    if (msg.fromUserId !== MY_ID && window.CallSounds) CallSounds.playReceive();
    // DM受信→既読マーク
    if (MODE === "dm" && msg.fromUserId === TARGET_ID) {
      markRead(msg._id);
    }
  });

  socket.on("msg_edited", ({ _id, content }) => {
    const el = document.querySelector('.sc-msg-text[data-mid="' + _id + '"]');
    if (el) {
      el.dataset.original = content;
      el.innerHTML = renderWithStamps(content);
      // 編集済みバッジ追加
      if (
        !el.nextSibling ||
        !el.nextSibling.classList ||
        !el.nextSibling.classList.contains("sc-edited")
      ) {
        const badge = document.createElement("span");
        badge.className = "sc-edited";
        badge.textContent = "（編集済み）";
        el.parentNode.insertBefore(badge, el.nextSibling);
      }
    }
  });

  socket.on("msg_deleted", ({ _id }) => {
    const el = document.querySelector(
      '.sc-msg[data-id="' + _id + '"],.sc-msg-cont[data-id="' + _id + '"]',
    );
    if (el) {
      el.innerHTML =
        '<span class="sc-del-icon">🗑</span><span class="sc-del-text">このメッセージは削除されました</span>';
      el.className = "sc-msg sc-msg-del";
    }
  });

  socket.on("chat_cleared", ({ fromUserId, toUserId, roomId, adminClear }) => {
    const isRoom = MODE === "room" && roomId && roomId === ROOM_ID;
    const isDM =
      MODE === "dm" && fromUserId === MY_ID && toUserId === TARGET_ID;
    const isAdmin =
      adminClear && (MODE === "dm" || (MODE === "room" && roomId === ROOM_ID));
    if (!isDM && !isRoom && !isAdmin) return;
    const container = document.getElementById("sc-messages");
    if (!container) return;
    container.innerHTML =
      '<div class="sc-no-msg" style="padding:2rem;text-align:center;color:#aaa;">チャット履歴がクリアされました</div>';
  });

  socket.on("msg_reaction", ({ _id, reactions, stampReactions }) => {
    const wrap = document.querySelector(
      '.sc-reactions[data-mid="' + _id + '"]',
    );
    if (!wrap) return;
    wrap.innerHTML = buildReactionsInnerHtml(_id, reactions, stampReactions);
  });

  // ── リアクションチップHTML生成（絵文字／スタンプ共通）────────
  function buildReactionsInnerHtml(msgId, reactions, stampReactions) {
    const emojiHtml = (reactions || [])
      .filter((r) => r.count > 0)
      .map((r) => {
        const usersAttr = esc(JSON.stringify(r.users || []));
        const titleAttr = esc((r.users || []).join("、"));
        return (
          '<button class="sc-react-chip' +
          (r.mine ? " mine" : "") +
          '" data-emoji="' +
          r.emoji +
          '" data-users="' +
          usersAttr +
          '" title="' +
          titleAttr +
          '" onclick="chatApp.toggleReact(\'' +
          msgId +
          "','" +
          r.emoji +
          "',this)\">" +
          r.emoji +
          ' <span class="sc-react-n">' +
          r.count +
          "</span></button>"
        );
      })
      .join("");
    const stampHtml = (stampReactions || [])
      .filter((r) => r.count > 0)
      .map((r) => {
        const safeUrl = (r.stampUrl || "").replace(/'/g, "%27");
        const safeName = (r.stampName || "")
          .replace(/'/g, "&#39;")
          .replace(/"/g, "&quot;");
        const usersAttr = esc(JSON.stringify(r.users || []));
        const titleAttr = esc(
          (r.stampName || "") +
            ((r.users || []).length ? "：" + (r.users || []).join("、") : ""),
        );
        return (
          '<button class="sc-react-chip sc-react-stamp-chip' +
          (r.mine ? " mine" : "") +
          '" title="' +
          titleAttr +
          '" data-users="' +
          usersAttr +
          '" onclick="chatApp.toggleStampReact(\'' +
          msgId +
          "','" +
          safeUrl +
          "','" +
          safeName +
          '\',this)"><img src="' +
          r.stampUrl +
          '" alt="' +
          safeName +
          '"><span class="sc-react-n">' +
          r.count +
          "</span></button>"
        );
      })
      .join("");
    return emojiHtml + stampHtml;
  }

  // ── リアクションを押したユーザー一覧のポップオーバー表示 ──────
  // isHover=true: マウスを乗せている間だけ表示（トグルしない／外クリック監視なし）
  // isHover=false(click時): 外側クリックで閉じる「固定表示」モード
  let _reactPopover = null;
  let _reactPopoverIsHover = false;
  function closeReactUsersPopover() {
    if (_reactPopover) {
      _reactPopover.remove();
      _reactPopover = null;
      document.removeEventListener("click", closeReactUsersPopover, true);
    }
    _reactPopoverIsHover = false;
  }
  function showReactUsersPopover(btnEl, users, isHover) {
    closeReactUsersPopover();
    if (!btnEl || !users || !users.length) return;
    const pop = document.createElement("div");
    pop.className = "sc-react-users-pop";
    pop.innerHTML =
      '<div class="sc-react-users-title">押したユーザー</div>' +
      users.map((n) => '<div class="sc-react-users-item">' + esc(n) + "</div>").join("");
    document.body.appendChild(pop);
    const rect = btnEl.getBoundingClientRect();
    const popW = 180;
    let left = rect.left;
    if (left + popW > window.innerWidth - 8) left = window.innerWidth - popW - 8;
    pop.style.position = "fixed";
    pop.style.left = Math.max(8, left) + "px";
    pop.style.top = rect.bottom + 4 + "px";
    pop.style.zIndex = 9999;
    _reactPopover = pop;
    _reactPopoverIsHover = !!isHover;
    if (!isHover) {
      setTimeout(() => {
        document.addEventListener("click", closeReactUsersPopover, true);
      }, 0);
    }
  }

  // ── リアクションチップにマウスを乗せている間、常に押したユーザー一覧を表示 ──
  // （クリックしなくても誰が押したか確認できるようにする）
  document.addEventListener("mouseover", (e) => {
    const chip = e.target.closest(".sc-react-chip");
    if (!chip || chip._hoverActive) return;
    let users = [];
    try {
      users = JSON.parse(chip.dataset.users || "[]");
    } catch (_) {
      users = [];
    }
    if (!users.length) return;
    chip._hoverActive = true;
    showReactUsersPopover(chip, users, true);
  });
  document.addEventListener("mouseout", (e) => {
    const chip = e.target.closest(".sc-react-chip");
    if (!chip) return;
    if (e.relatedTarget && chip.contains(e.relatedTarget)) return;
    chip._hoverActive = false;
    if (_reactPopoverIsHover) closeReactUsersPopover();
  });

  socket.on("read_receipt", ({ msgId, count }) => {
    const badge = document.querySelector('.sc-read[data-read="' + msgId + '"]');
    if (!badge) return;
    if (count !== undefined) {
      // グループ
      badge.textContent = count > 0 ? "既読 " + count : "";
      badge.className = "sc-read" + (count > 0 ? " read" : " unread");
    } else {
      // DM
      badge.textContent = "✓✓ 既読";
      badge.className = "sc-read read";
    }
  });

  socket.on("typing", ({ fromUserId, toUserId, roomId }) => {
    const relevant =
      (MODE === "dm" && fromUserId === TARGET_ID && toUserId === MY_ID) ||
      (MODE === "room" && roomId === ROOM_ID && fromUserId !== MY_ID);
    if (!relevant) return;
    const name = getUserName(fromUserId);
    const bar = document.getElementById("sc-typing");
    if (bar) {
      bar.textContent = (name || "相手") + " が入力中...";
    }
    clearTimeout(typingTimer);
    typingTimer = setTimeout(() => {
      if (bar) bar.textContent = "";
    }, 3000);
  });

  socket.on("stop_typing", ({ fromUserId }) => {
    if (fromUserId === TARGET_ID || (MODE === "room" && fromUserId !== MY_ID)) {
      const bar = document.getElementById("sc-typing");
      if (bar) bar.textContent = "";
    }
  });

  socket.on("status_change", ({ userId, status }) => {
    updatePips(userId, status);
    if (userId === TARGET_ID) {
      const lbl = document.getElementById("target-sub");
      if (lbl) {
        lbl.textContent =
          { online: "オンライン", break: "休憩中", offline: "オフライン" }[
            status
          ] || status;
      }
    }
  });

  socket.on("room_created", ({ roomId, name }) => {
    // サイドバーに新ルーム追加（リロードなしで反映）
    const list = document.getElementById("sc-room-list");
    if (!list) return;
    const empty = list.querySelector(".sc-empty-row");
    if (empty) empty.remove();
    const a = document.createElement("a");
    a.href = "/chat/room/" + roomId;
    a.className = "sc-nav-row";
    a.innerHTML =
      '<div class="sc-room-icon">💬</div><div class="sc-nav-info"><span class="sc-nav-name">' +
      esc(name) +
      '</span><span class="sc-nav-sub">1人</span></div>';
    list.prepend(a);
  });

  // ── メッセージ追加（リアルタイム受信用） ──────────────────
  function appendMessage(msg) {
    const container = document.getElementById("sc-messages");
    const bottom = document.getElementById("sc-msg-bottom");
    if (!container || !bottom) return;

    // Avoid inserting the same message twice
    if (msg && msg._id && appendedMsgIds.has(String(msg._id))) return;

    // 不在着信メッセージの専用表示
    if (msg.isMissedCall) {
      const isMine2 = msg.fromUserId === MY_ID;
      const dt2 = new Date(msg.createdAt);
      const time2 = dt2.toLocaleTimeString("ja-JP", {
        hour: "2-digit",
        minute: "2-digit",
        timeZone: "Asia/Tokyo",
      });
      const el2 = document.createElement("div");
      el2.className = "sc-missed-call";
      el2.dataset.id = msg._id;
      el2.innerHTML =
        '<span class="sc-missed-icon">📵</span>' +
        (isMine2 ? "不在着信（発信）" : "不在着信") +
        '<span class="sc-missed-time">' +
        time2 +
        "</span>";
      container.insertBefore(el2, bottom);
      scrollBottom(true);
      return;
    }

    // 通話履歴メッセージの専用表示
    if (msg.isCallHistory) {
      const dt2 = new Date(msg.createdAt);
      const time2 = dt2.toLocaleTimeString("ja-JP", {
        hour: "2-digit",
        minute: "2-digit",
        timeZone: "Asia/Tokyo",
      });
      const mins = Math.floor((msg.callDuration || 0) / 60);
      const secs = (msg.callDuration || 0) % 60;
      const durStr = mins > 0 ? mins + "分" + secs + "秒" : secs + "秒";
      const el2 = document.createElement("div");
      el2.className = "sc-call-history";
      el2.dataset.id = msg._id;
      el2.dataset.at = msg.createdAt;
      el2.innerHTML =
        "<span>📞</span> 通話 — " +
        durStr +
        '<span class="sc-missed-time">' +
        time2 +
        "</span>";
      container.insertBefore(el2, bottom);
      scrollBottom(true);
      return;
    }

    // スタンプメッセージの専用表示
    if (msg.isSticker && msg.stickerUrl) {
      const isMineS = msg.fromUserId === MY_ID;
      const senderNameS = isMineS
        ? MY_NAME
        : msg.senderName || TARGET_NAME || "ユーザー";
      const colorIdxS = isMineS
        ? 0
        : MODE === "room"
          ? ([...String(msg.fromUserId)].reduce(
              (a, c) => a + c.charCodeAt(0),
              0,
            ) %
              5) +
            1
          : 1;
      const dtS = new Date(msg.createdAt);
      const timeStrS = dtS.toLocaleTimeString("ja-JP", {
        hour: "2-digit",
        minute: "2-digit",
        timeZone: "Asia/Tokyo",
      });
      const elS = document.createElement("div");
      elS.className = "sc-msg" + (isMineS ? " sc-msg-mine" : "");
      elS.dataset.id = msg._id;
      elS.dataset.at = msg.createdAt;
      elS.innerHTML =
        '<div class="sc-av sc-av-c' +
        colorIdxS +
        '"' +
        avatarClickAttrs(msg.fromUserId) +
        '>' +
        avatarHtml(senderNameS, photoForUser(msg.fromUserId)) +
        "</div>" +
        '<div class="sc-msg-right"><div class="sc-msg-meta"><span class="sc-sender">' +
        esc(senderNameS) +
        '</span><span class="sc-ts">' +
        timeStrS +
        "</span></div>" +
        (msg.content && msg.content.trim()
          ? '<div class="sc-msg-text">' +
            escAndMention(msg.content, MENTION_NAMES) +
            "</div>"
          : "") +
        '<div class="sc-sticker-wrap"><img class="sc-sticker-img" src="' +
        esc(msg.stickerUrl) +
        '" alt="' +
        esc(msg.stickerName || "スタンプ") +
        '" title="' +
        esc(msg.stickerName || "スタンプ") +
        '" loading="lazy"></div></div>';
      container.insertBefore(elS, bottom);
      if (msg._id) appendedMsgIds.add(String(msg._id));
      scrollBottom(true);
      if (msg.fromUserId !== MY_ID && window.CallSounds)
        CallSounds.playReceive();
      return;
    }

    const isMine = msg.fromUserId === MY_ID;
    const senderName = isMine
      ? MY_NAME
      : msg.senderName || TARGET_NAME || "ユーザー";
    const colorIdx = isMine
      ? 0
      : MODE === "room"
        ? ([...String(msg.fromUserId)].reduce(
            (a, c) => a + c.charCodeAt(0),
            0,
          ) %
            5) +
          1
        : 1;
    const dt = new Date(msg.createdAt);
    const timeStr = dt.toLocaleTimeString("ja-JP", {
      hour: "2-digit",
      minute: "2-digit",
      timeZone: "Asia/Tokyo",
    });

    const replyBlock = msg.replyPreview
      ? '<div class="sc-reply-quote"><div class="sc-reply-stripe"></div><span>' +
        esc(msg.replyPreview.slice(0, 60)) +
        "…</span></div>"
      : "";
    const attachHtml = buildAttachHtml(msg.attachments || [], msg._id);
    const readBadge = isMine
      ? '<span class="sc-read unread" data-read="' +
        msg._id +
        '">' +
        (MODE === "dm" ? "✓ 未読" : "") +
        "</span>"
      : "";
    const toolbar = buildToolbar(msg._id, isMine, msg.content || "");

    const el = document.createElement("div");
    el.dataset.id = msg._id;
    el.dataset.at = msg.createdAt;

    // 継続チェック（簡易：直前のメッセージと同じ送信者か）
    const lastMsg = container.querySelector(
      ".sc-msg[data-id]:not(.sc-msg-del):last-of-type,.sc-msg-cont[data-id]:last-of-type",
    );
    let isCont = false;
    if (lastMsg) {
      const lastFrom = lastMsg.querySelector(".sc-sender");
      if (!lastFrom)
        isCont = true; // sc-msg-cont
      else if (lastFrom.textContent === senderName) isCont = true;
    }

    if (isCont) {
      el.className = "sc-msg sc-msg-cont" + (isMine ? " sc-msg-mine" : "");
      el.innerHTML =
        toolbar +
        '<div class="sc-ts-hover">' +
        timeStr +
        "</div>" +
        '<div class="sc-body-wrap2">' +
        replyBlock +
        '<div class="sc-msg-text" data-mid="' +
        msg._id +
        '">' +
        renderWithStamps(msg.content || "") +
        "</div>" +
        attachHtml +
        '<div class="sc-reactions" data-mid="' +
        msg._id +
        '"></div>' +
        readBadge +
        "</div>";
    } else {
      el.className = "sc-msg" + (isMine ? " sc-msg-mine" : "");
      el.innerHTML =
        toolbar +
        '<div class="sc-av sc-av-c' +
        colorIdx +
        '"' +
        avatarClickAttrs(msg.fromUserId) +
        '>' +
        avatarHtml(senderName, photoForUser(msg.fromUserId)) +
        "</div>" +
        '<div class="sc-msg-right"><div class="sc-msg-meta"><span class="sc-sender">' +
        esc(senderName) +
        '</span><span class="sc-ts">' +
        timeStr +
        "</span></div>" +
        replyBlock +
        '<div class="sc-msg-text" data-mid="' +
        msg._id +
        '">' +
        renderWithStamps(msg.content || "") +
        "</div>" +
        attachHtml +
        '<div class="sc-reactions" data-mid="' +
        msg._id +
        '"></div>' +
        readBadge +
        "</div>";
    }
    container.insertBefore(el, bottom);
    if (msg && msg._id) appendedMsgIds.add(String(msg._id));
  }

  function buildToolbar(msgId, isMine, content) {
    const safe = esc(content).replace(/'/g, "\\x27").slice(0, 60);
    return (
      '<div class="sc-toolbar">' +
      '<button class="sc-tb" onclick="chatApp.startReply(\'' +
      msgId +
      "','" +
      safe +
      '\')" title="返信">↩</button>' +
      '<button class="sc-tb sc-emoji-trig" data-mid="' +
      msgId +
      '" title="リアクション">😊</button>' +
      (isMine
        ? '<button class="sc-tb" onclick="chatApp.startEdit(\'' +
          msgId +
          '\')" title="編集">✏️</button>'
        : "") +
      (isMine
        ? '<button class="sc-tb sc-tb-del" onclick="chatApp.deleteMsg(\'' +
          msgId +
          '\')" title="削除">🗑</button>'
        : "") +
      (ROOM_GITHUB_LINK
        ? '<button class="sc-tb sc-tb-gh" onclick="chatApp.sendToGithub(\'' +
          msgId +
          '\')" title="このメッセージをGitHubにコメント投稿"><i class="fa-brands fa-github"></i></button>'
        : "") +
      "</div>"
    );
  }

  // ── チャットメッセージをGitHub Issue/PRへコメント投稿 ──────────
  function sendToGithub(msgId) {
    if (!ROOM_GITHUB_LINK) return;
    const btn = document.querySelector(
      '.sc-tb-gh[onclick*="' + msgId + '"]',
    );
    if (btn) btn.disabled = true;
    fetch("/api/chat/message/" + msgId + "/send-to-github", {
      method: "POST",
    })
      .then((r) => r.json())
      .then((d) => {
        if (d.ok) {
          alert("✅ GitHubへ投稿しました" + (d.url ? "\n" + d.url : ""));
        } else {
          alert("❌ 投稿に失敗しました: " + (d.error || "不明なエラー"));
        }
      })
      .catch((e) => alert("❌ 通信エラー: " + e.message))
      .finally(() => {
        if (btn) btn.disabled = false;
      });
  }

  function buildAttachHtml(attachments, msgId) {
    if (!attachments.length) return "";
    return (
      '<div class="sc-atts">' +
      attachments
        .map((a) => {
          if (/^image\//.test(a.mimeType || "")) {
            return (
              '<a href="' +
              a.url +
              '" target="_blank" class="sc-att-img-wrap"><img src="' +
              a.url +
              '" class="sc-att-img" loading="lazy"></a>'
            );
          }
          // 動画ファイルはインライン再生プレイヤーで表示
          if (
            /^video\//.test(a.mimeType || "") ||
            /\.webm$/i.test(a.url || "")
          ) {
            const sz = a.size
              ? a.size > 1048576
                ? (a.size / 1048576).toFixed(1) + "MB"
                : Math.ceil(a.size / 1024) + "KB"
              : "";
            const aiBtn = msgId
              ? '<button class="sc-att-ai-btn" onclick="chatApp.openCallSummaryModal(\'' +
                msgId +
                '\')" title="AI議事録を開く">📋 AI議事録</button>'
              : "";
            return (
              '<div class="sc-att-video">' +
              '<video src="' +
              a.url +
              '" controls preload="metadata" class="sc-att-video-player"></video>' +
              '<div class="sc-att-video-info"><span class="sc-att-icon">🎬</span>' +
              '<div><div class="sc-att-name">' +
              esc(a.name) +
              '</div><div class="sc-att-size">' +
              sz +
              "</div></div>" +
              '<a href="' +
              a.url +
              '" download="' +
              esc(a.name) +
              '" class="sc-att-dl-btn" title="ダウンロード">⬇</a>' +
              aiBtn +
              "</div></div>"
            );
          }
          const icon = a.mimeType === "application/pdf" ? "📄" : "📎";
          const sz = a.size
            ? a.size > 1048576
              ? (a.size / 1048576).toFixed(1) + "MB"
              : Math.ceil(a.size / 1024) + "KB"
            : "";
          return (
            '<a href="' +
            a.url +
            '" target="_blank" download="' +
            esc(a.name) +
            '" class="sc-att-file"><span class="sc-att-icon">' +
            icon +
            '</span><div><div class="sc-att-name">' +
            esc(a.name) +
            '</div><div class="sc-att-size">' +
            sz +
            "</div></div></a>"
          );
        })
        .join("") +
      "</div>"
    );
  }

  // ── メッセージ送信 ────────────────────────────────────────
  async function send() {
    const input = document.getElementById("sc-msg-input");
    const sendBtn = document.getElementById("sc-send-btn");
    if (!input) return;

    const content = serializeInput(input);

    if (!content && !pendingFiles.length) return;

    closeMentionDropdown();
    input.innerHTML = "";
    if (sendBtn) sendBtn.disabled = true;

    // ファイルアップロード
    let attachments = [];
    if (pendingFiles.length) {
      const fd = new FormData();
      pendingFiles.forEach((pf) => fd.append("files", pf.file));
      try {
        const r = await fetch("/api/chat/upload", { method: "POST", body: fd });
        const j = await r.json();
        if (j.ok) attachments = j.files;
      } catch (e) {
        console.error("Upload error", e);
      }
      pendingFiles = [];
      const preview = document.getElementById("sc-file-preview");
      if (preview) preview.innerHTML = "";
    }

    const body = {
      content,
      attachments,
      replyToId: replyToId || undefined,
    };
    if (MODE === "dm") body.toUserId = TARGET_ID;
    if (MODE === "room") body.roomId = ROOM_ID;

    cancelReply();
    socket.emit("stop_typing", {
      fromUserId: MY_ID,
      toUserId: TARGET_ID,
      roomId: ROOM_ID,
    });

    await fetch("/api/chat/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    // 送信音
    if (window.CallSounds) CallSounds.playSend();
  }

  // ── 既読マーク ────────────────────────────────────────────
  function markRead(msgId) {
    fetch("/api/chat/read", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ msgId }),
    }).catch(() => {});
  }

  // ページ表示時に未読メッセージを既読化（最後のメッセージ）
  if (MODE !== "home") {
    const msgs = document.querySelectorAll(
      ".sc-msg[data-id],.sc-msg-cont[data-id]",
    );
    if (msgs.length) {
      const lastId = msgs[msgs.length - 1].dataset.id;
      if (lastId) markRead(lastId);
    }
  }

  // ── 入力イベント ──────────────────────────────────────────
  function onInput() {
    const ta = document.getElementById("sc-msg-input");
    const btn = document.getElementById("sc-send-btn");
    if (!ta) return;
    const hasStamp = !!ta.querySelector("img[data-stamp-url]");
    if (btn)
      btn.disabled = !(ta.innerText.trim() || pendingFiles.length || hasStamp);
    // タイピング通知
    if (MODE === "dm" || MODE === "room") {
      socket.emit("typing", {
        fromUserId: MY_ID,
        toUserId: TARGET_ID,
        roomId: ROOM_ID,
      });
    }
    updateMentionDropdown();
  }

  // ── @メンション自動補完（Slack/Teams 風） ──────────────────
  // 新規投稿の入力欄・既存メッセージの編集欄のどちらでも動作するよう、
  // 「現在フォーカス中のメンション対応入力欄」を都度判定して処理する。
  let mentionRange = null; // { containerEl, node, start, query }
  let mentionCurrentList = [];
  let mentionActiveIndex = 0;

  // メンション入力を許可する要素かどうか判定（新規投稿欄 or 編集中のメッセージ）
  function isMentionInputEl(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.id === "sc-msg-input") return true;
    if (
      el.classList &&
      el.classList.contains("sc-msg-text") &&
      el.contentEditable === "true"
    )
      return true;
    return false;
  }

  // フォーカス中の要素から、最も近いメンション対応入力欄を取得
  function getActiveMentionInputEl() {
    const sel = window.getSelection();
    let node = sel && sel.focusNode;
    while (node) {
      if (node.nodeType === 1 && isMentionInputEl(node)) return node;
      node = node.parentNode;
    }
    const ae = document.activeElement;
    return isMentionInputEl(ae) ? ae : null;
  }

  function getMentionDropdownEl() {
    let dd = document.getElementById("sc-mention-dd");
    if (!dd) {
      dd = document.createElement("div");
      dd.id = "sc-mention-dd";
      dd.className = "sc-mention-dd";
      document.body.appendChild(dd);
    }
    return dd;
  }

  // キャレット直前の "@クエリ" をテキストノード跨ぎでも検出する
  function getMentionQuery(containerEl) {
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount || !containerEl) return null;
    const range = sel.getRangeAt(0);
    if (!containerEl.contains(range.endContainer)) return null;
    let preText;
    try {
      const preRange = range.cloneRange();
      preRange.selectNodeContents(containerEl);
      preRange.setEnd(range.endContainer, range.endOffset);
      preText = preRange.toString();
    } catch (e) {
      return null;
    }
    const m = preText.match(/(^|[\s\u3000])@([^\s\u3000@]{0,30})$/);
    if (!m) return null;
    // 実際の削除・置換はキャレットがあるテキストノード内で行う
    const node = range.endContainer;
    if (node.nodeType !== Node.TEXT_NODE) return null; // チップ直後などは次回の入力で再評価
    const offset = range.endOffset;
    const localText = node.textContent.slice(0, offset);
    if (!new RegExp("@" + m[2].replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$").test(localText))
      return null;
    return {
      containerEl,
      node,
      start: offset - m[2].length - 1,
      query: m[2],
    };
  }

  function closeMentionDropdown() {
    const dd = document.getElementById("sc-mention-dd");
    if (dd) dd.style.display = "none";
    mentionRange = null;
  }

  function updateMentionDropdown() {
    if (!MENTION_CANDIDATES.length) return;
    const inputEl = getActiveMentionInputEl();
    if (!inputEl) {
      closeMentionDropdown();
      return;
    }
    const info = getMentionQuery(inputEl);
    if (!info) {
      closeMentionDropdown();
      return;
    }
    const q = info.query.toLowerCase().replace(/[\s\u3000]/g, "");
    const list = MENTION_CANDIDATES.filter((c) =>
      (c.searchKey || c.name.toLowerCase()).includes(q),
    );
    if (!list.length) {
      closeMentionDropdown();
      return;
    }
    mentionCurrentList = list;
    mentionActiveIndex = 0;
    mentionRange = info;
    const dd = getMentionDropdownEl();
    dd.innerHTML = list
      .map(
        (c, i) =>
          '<div class="sc-mention-item' +
          (i === 0 ? " active" : "") +
          (c.id === "all" ? " sc-mention-item-all" : "") +
          '" data-idx="' +
          i +
          '"><span class="sc-mention-item-ava">' +
          (c.id === "all" ? "📢" : esc((c.name || "?").charAt(0))) +
          "</span><span>" +
          esc(c.name) +
          "</span></div>",
      )
      .join("");
    dd.querySelectorAll(".sc-mention-item").forEach((el) => {
      el.addEventListener("mousedown", (e) => {
        e.preventDefault();
        selectMention(parseInt(el.dataset.idx, 10));
      });
    });
    try {
      const sel = window.getSelection();
      const range = sel.getRangeAt(0).cloneRange();
      range.collapse(true);
      const rect = range.getClientRects()[0] || range.getBoundingClientRect();
      const inputRect = inputEl.getBoundingClientRect();
      const left = (rect && rect.left) || inputRect.left;
      const top = (rect && rect.top) || inputRect.top;
      dd.style.left = left + "px";
      dd.style.visibility = "hidden";
      dd.style.display = "block";
      requestAnimationFrame(() => {
        // 画面下にはみ出る場合は入力欄の下側に表示する
        const ddH = dd.offsetHeight;
        let placedTop = top + window.scrollY - ddH - 6;
        if (placedTop < window.scrollY + 4) {
          placedTop = (rect && rect.bottom) || inputRect.bottom;
          placedTop += window.scrollY + 6;
        }
        dd.style.top = placedTop + "px";
        dd.style.visibility = "visible";
      });
    } catch (e) {
      dd.style.display = "none";
    }
  }

  function moveMentionActive(delta) {
    if (!mentionCurrentList.length) return;
    mentionActiveIndex =
      (mentionActiveIndex + delta + mentionCurrentList.length) %
      mentionCurrentList.length;
    const dd = document.getElementById("sc-mention-dd");
    if (!dd) return;
    dd.querySelectorAll(".sc-mention-item").forEach((el, i) => {
      el.classList.toggle("active", i === mentionActiveIndex);
    });
    const activeEl = dd.querySelector(".sc-mention-item.active");
    if (activeEl && activeEl.scrollIntoView)
      activeEl.scrollIntoView({ block: "nearest" });
  }

  // Slack/Teams のように、確定したメンションは編集不可の「チップ」として挿入する。
  // バックスペース1回で丸ごと消え、途中編集で壊れることがない。
  function buildMentionChip(cand) {
    const chip = document.createElement("span");
    chip.className = "sc-mention-chip" + (cand.id === "all" ? " sc-mention-chip-all" : "");
    chip.contentEditable = "false";
    chip.dataset.userId = cand.id;
    chip.dataset.mentionName = cand.name;
    chip.textContent = "@" + cand.name;
    return chip;
  }

  function selectMention(idx) {
    if (!mentionRange || !mentionCurrentList[idx]) {
      closeMentionDropdown();
      return;
    }
    const cand = mentionCurrentList[idx];
    const node = mentionRange.node;
    const containerEl = mentionRange.containerEl;
    const fullText = node.textContent;
    const before = fullText.slice(0, mentionRange.start);
    const afterCaret = fullText.slice(
      mentionRange.start + 1 + mentionRange.query.length,
    );

    const chip = buildMentionChip(cand);
    const spaceNode = document.createTextNode("\u00A0");
    const afterNode = document.createTextNode(afterCaret);
    node.textContent = before;
    const parent = node.parentNode;
    const refNode = node.nextSibling;
    parent.insertBefore(chip, refNode);
    parent.insertBefore(spaceNode, refNode);
    parent.insertBefore(afterNode, refNode);

    const sel = window.getSelection();
    const range = document.createRange();
    range.setStart(spaceNode, spaceNode.length);
    range.collapse(true);
    sel.removeAllRanges();
    sel.addRange(range);
    closeMentionDropdown();
    if (containerEl && containerEl.focus) containerEl.focus();
    // フォーカス直後にキャレット位置を復元
    try {
      const sel2 = window.getSelection();
      const range2 = document.createRange();
      range2.setStart(spaceNode, spaceNode.length);
      range2.collapse(true);
      sel2.removeAllRanges();
      sel2.addRange(range2);
    } catch (e) {}
    if (containerEl && containerEl.id === "sc-msg-input") onInput();
  }

  function handleMentionKeydown(e) {
    const dd = document.getElementById("sc-mention-dd");
    if (!dd || dd.style.display !== "block") return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      moveMentionActive(1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      moveMentionActive(-1);
    } else if (e.key === "Enter" || e.key === "Tab") {
      e.preventDefault();
      selectMention(mentionActiveIndex);
    } else if (e.key === "Escape") {
      closeMentionDropdown();
    }
  }

  // #sc-msg-input / 編集中の .sc-msg-text は後からDOMに現れるため、
  // document へのイベント委譲にして、DOM生成タイミングに依存しないようにする。
  (function initMentionInput() {
    document.addEventListener("keydown", (e) => {
      if (isMentionInputEl(e.target)) {
        handleMentionKeydown(e);
      }
    });
    document.addEventListener(
      "input",
      (e) => {
        if (isMentionInputEl(e.target)) updateMentionDropdown();
      },
      true,
    );
    document.addEventListener("click", (e) => {
      const dd = document.getElementById("sc-mention-dd");
      if (dd && !dd.contains(e.target) && !isMentionInputEl(e.target)) {
        closeMentionDropdown();
      }
    });
  })();

  // ── 返信 ──────────────────────────────────────────────────
  function startReply(msgId, preview) {
    replyToId = msgId;
    const bar = document.getElementById("sc-reply-bar");
    const text = document.getElementById("sc-reply-text");
    if (bar) bar.style.display = "";
    if (text) text.textContent = preview + "…";
    const ta = document.getElementById("sc-msg-input");
    if (ta) ta.focus();
  }

  function cancelReply() {
    replyToId = null;
    const bar = document.getElementById("sc-reply-bar");
    if (bar) bar.style.display = "none";
  }

  // ── メッセージ編集 ────────────────────────────────────────
  // 既存メッセージ中の「ハイライト表示用 span.sc-mention」を、
  // 編集中は入力欄と同じ「編集不可のメンションチップ」へ置き換える。
  // → 編集中に文字が差し込まれてメンション表示が壊れる／消えるのを防ぐ。
  function lockMentionsForEdit(el) {
    el.querySelectorAll("span.sc-mention").forEach((span) => {
      const name = span.textContent.replace(/^@/, "");
      const cand = findMentionCandidateByName(name) || { id: "", name };
      const chip = buildMentionChip(cand);
      span.replaceWith(chip);
    });
  }

  function startEdit(msgId) {
    // クリックイベントのバブリングで即キャンセルされないよう遅延実行
    setTimeout(() => {
      const el = document.querySelector(
        '.sc-msg-text[data-mid="' + msgId + '"]',
      );
      if (!el) return;
      if (editingMsgId) finishEdit(false); // 前の編集をキャンセル
      editingMsgId = msgId;
      const original = serializeInput(el);
      el.dataset.original = original;
      lockMentionsForEdit(el);
      el.contentEditable = "true";
      el.focus();
      // カーソルを末尾に
      const range = document.createRange();
      range.selectNodeContents(el);
      range.collapse(false);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);

      // Enter で確定、Escape でキャンセル
      el.addEventListener("keydown", editKeyHandler);
    }, 0);
  }

  function editKeyHandler(e) {
    const dd = document.getElementById("sc-mention-dd");
    if (dd && dd.style.display === "block") return; // メンション候補選択を優先
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      finishEdit(true);
    }
    if (e.key === "Escape") {
      finishEdit(false);
    }
  }

  function finishEdit(save) {
    if (!editingMsgId) return;
    const el = document.querySelector(
      '.sc-msg-text[data-mid="' + editingMsgId + '"]',
    );
    if (!el) {
      editingMsgId = null;
      return;
    }
    closeMentionDropdown();
    el.removeEventListener("keydown", editKeyHandler);
    el.contentEditable = "false";
    if (save) {
      const newContent = serializeInput(el);
      if (newContent && newContent !== el.dataset.original) {
        fetch("/api/chat/msg/" + editingMsgId, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ content: newContent }),
        });
        // サーバーからの msg_edited イベントを待たず、即座にハイライト表示へ戻す
        el.innerHTML = renderWithStamps(newContent);
      } else {
        el.innerHTML = renderWithStamps(el.dataset.original);
      }
    } else {
      el.innerHTML = renderWithStamps(el.dataset.original);
    }
    editingMsgId = null;
  }

  // ── メッセージ削除 ────────────────────────────────────────
  function deleteMsg(msgId) {
    if (!confirm("このメッセージを削除しますか？")) return;
    fetch("/api/chat/msg/" + msgId, { method: "DELETE" });
  }

  // ── リアクション ──────────────────────────────────────────
  function toggleReact(msgId, emoji, btnEl) {
    fetch("/api/chat/react", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ msgId, emoji }),
    })
      .then((r) => r.json())
      .then((j) => {
        if (!j || !j.ok) return;
        const wrap = document.querySelector(
          '.sc-reactions[data-mid="' + msgId + '"]',
        );
        if (wrap)
          wrap.innerHTML = buildReactionsInnerHtml(
            msgId,
            j.reactions,
            j.stampReactions,
          );
        const r = (j.reactions || []).find((x) => x.emoji === emoji);
        if (r && r.users && r.users.length) {
          const newBtn = wrap
            ? wrap.querySelector('[data-emoji="' + emoji + '"]')
            : null;
          showReactUsersPopover(newBtn || btnEl, r.users);
        } else {
          closeReactUsersPopover();
        }
      })
      .catch(() => {});
  }

  function toggleStampReact(msgId, stampUrl, stampName, btnEl) {
    fetch("/api/chat/stamp-react", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ msgId, stampUrl, stampName }),
    })
      .then((r) => r.json())
      .then((j) => {
        if (!j || !j.ok) return;
        const wrap = document.querySelector(
          '.sc-reactions[data-mid="' + msgId + '"]',
        );
        if (wrap)
          wrap.innerHTML = buildReactionsInnerHtml(
            msgId,
            j.reactions,
            j.stampReactions,
          );
        const r = (j.stampReactions || []).find(
          (x) => x.stampUrl === stampUrl,
        );
        if (r && r.users && r.users.length) {
          const newBtn = wrap
            ? wrap.querySelector('.sc-react-stamp-chip[title="' + (stampName || "").replace(/"/g, '\\"') + '"]')
            : null;
          showReactUsersPopover(newBtn || btnEl, r.users);
        } else {
          closeReactUsersPopover();
        }
      })
      .catch(() => {});
  }

  // ── 絵文字ピッカー ────────────────────────────────────────
  function _positionPicker(picker, trigRect) {
    const PICKER_W = 300;
    const PICKER_H = 360;
    // 横位置: ボタンの左に合わせるが右端にはみ出る場合は右揃え
    let left = trigRect.left;
    if (left + PICKER_W > window.innerWidth - 8) {
      left = trigRect.right - PICKER_W;
    }
    if (left < 8) left = 8;
    // 縦位置: ボタンの上に表示、上にはみ出る場合は下に
    let bottom = window.innerHeight - trigRect.top + 6;
    if (trigRect.top - PICKER_H < 8) {
      // 上に収まらない場合はボタンの下に表示
      picker.style.bottom = "auto";
      picker.style.top = trigRect.bottom + 6 + "px";
    } else {
      picker.style.top = "auto";
      picker.style.bottom = bottom + "px";
    }
    picker.style.left = left + "px";
    picker.style.right = "auto";
  }

  function toggleInputEmoji() {
    emojiForMsgId = null;
    const picker = document.getElementById("sc-emoji-picker");
    if (!picker) return;
    if (picker.style.display === "none" || !picker.style.display) {
      const btn = document.querySelector(
        '.sc-tool-btn[title="絵文字・スタンプ"]',
      );
      if (btn) _positionPicker(picker, btn.getBoundingClientRect());
      picker.style.display = "flex";
    } else {
      picker.style.display = "none";
    }
  }

  function switchEmojiTab(catId, btn) {
    const picker = document.getElementById("sc-emoji-picker");
    if (!picker) return;
    picker
      .querySelectorAll(".sc-ep-tab")
      .forEach((t) => t.classList.remove("active"));
    picker
      .querySelectorAll(".sc-ep-panel")
      .forEach((p) => p.classList.add("sc-ep-hidden"));
    if (btn) btn.classList.add("active");
    const panel = picker.querySelector('[data-panel="' + catId + '"]');
    if (panel) panel.classList.remove("sc-ep-hidden");
    if (catId === "stamp") loadEmojiPickerStamps();
  }

  async function loadEmojiPickerStamps() {
    const panel = document.getElementById("sc-ep-stamp-panel");
    if (!panel) return;
    if (stampCache) {
      renderEmojiPickerStamps(stampCache);
      return;
    }
    panel.innerHTML = '<div class="sc-ep-stamp-loading">読み込み中...</div>';
    try {
      const r = await fetch("/api/chat/stamps");
      const j = await r.json();
      if (!j.ok) throw new Error(j.error);
      stampCache = j.stamps;
      renderEmojiPickerStamps(stampCache);
    } catch (e) {
      panel.innerHTML =
        '<div class="sc-ep-stamp-loading">読み込みに失敗しました</div>';
    }
  }

  function renderEmojiPickerStamps(stamps) {
    const panel = document.getElementById("sc-ep-stamp-panel");
    if (!panel) return;
    const addBtn =
      '<div style="text-align:right;padding:2px 2px 6px"><button class="sc-ep-stamp-add" onclick="chatApp.openStampManager()">＋ 登録</button></div>';
    if (!stamps || !stamps.length) {
      panel.innerHTML =
        addBtn + '<div class="sc-ep-stamp-loading">スタンプがありません</div>';
      return;
    }
    function makeItem(s) {
      const u = s.url.replace(/'/g, "%27");
      const n = (s.name || "").replace(/'/g, "&#39;").replace(/"/g, "&quot;");
      return `<div class="sc-ep-stamp-item" onclick="chatApp.pickStampFromPicker('${u}','${n}')" title="${n}"><img src="${s.url}" alt="${n}" loading="lazy"><span>${n}</span></div>`;
    }
    function groupByCategory(items) {
      const map = {};
      items.forEach((s) => {
        const cat = s.category || "その他";
        if (!map[cat]) map[cat] = [];
        map[cat].push(s);
      });
      return map;
    }
    function makeScopeSection(scopeLabel, items) {
      if (!items.length) return "";
      const catMap = groupByCategory(items);
      const catHTML = Object.keys(catMap)
        .sort()
        .map(
          (cat) =>
            `<div class="sc-ep-stamp-cat-label">${cat}</div><div class="sc-ep-stamp-grid">${catMap[cat].map(makeItem).join("")}</div>`,
        )
        .join("");
      return `<div class="sc-ep-stamp-section-label">${scopeLabel}</div>${catHTML}`;
    }
    const team = stamps.filter((s) => s.scope !== "personal");
    const personal = stamps.filter((s) => s.scope === "personal");
    panel.innerHTML =
      addBtn +
      makeScopeSection("👥 チーム全員", team) +
      makeScopeSection("🔒 自分だけ", personal);
  }

  function pickStampFromPicker(url, name) {
    if (emojiForMsgId) {
      // リアクションモード：スタンプをリアクションとして付ける
      const picker = document.getElementById("sc-emoji-picker");
      if (picker) picker.style.display = "none";
      toggleStampReact(emojiForMsgId, url, name);
      emojiForMsgId = null;
    } else {
      // 通常モード：絵文字と同様にプレビューエリアへ入力
      // ピッカーは開いたままにして、複数のスタンプを連続で追加できるようにする
      pickStamp(url, name);
    }
  }

  function pickEmoji(emoji) {
    const picker = document.getElementById("sc-emoji-picker");
    if (picker) picker.style.display = "none";
    if (emojiForMsgId) {
      toggleReact(emojiForMsgId, emoji);
      emojiForMsgId = null;
    } else {
      const ta = document.getElementById("sc-msg-input");
      if (ta) {
        ta.focus();
        document.execCommand("insertText", false, emoji);
        const btn = document.getElementById("sc-send-btn");
        if (btn) btn.disabled = false;
      }
    }
  }

  // メッセージホバー絵文字ボタン
  document.addEventListener("click", (e) => {
    const trig = e.target.closest(".sc-emoji-trig");
    if (trig) {
      emojiForMsgId = trig.dataset.mid;
      const picker = document.getElementById("sc-emoji-picker");
      if (!picker) return;
      _positionPicker(picker, trig.getBoundingClientRect());
      picker.style.display = "flex";
      return;
    }
    // ピッカー外クリックで閉じる
    if (
      !e.target.closest("#sc-emoji-picker") &&
      !e.target.closest('.sc-tool-btn[title="絵文字・スタンプ"]')
    ) {
      const picker = document.getElementById("sc-emoji-picker");
      if (picker) picker.style.display = "none";
    }
    // 編集中に外をクリックしたら確定
    if (
      editingMsgId &&
      !e.target.closest('[contenteditable="true"]') &&
      !e.target.closest(".sc-toolbar")
    ) {
      finishEdit(true);
    }
  });

  // ── ファイル選択・ドロップ ────────────────────────────────
  function handleFileSelect(input) {
    addFiles(Array.from(input.files));
    input.value = "";
  }

  function handleDrop(e) {
    e.preventDefault();
    const box = document.getElementById("sc-input-box");
    if (box) box.classList.remove("drag-over");
    addFiles(Array.from(e.dataTransfer.files));
  }

  function addFiles(files) {
    files.slice(0, 5 - pendingFiles.length).forEach((file) => {
      const entry = { file, name: file.name };
      pendingFiles.push(entry);
      renderFilePreview(entry);
    });
    const btn = document.getElementById("sc-send-btn");
    if (btn) btn.disabled = false;
  }

  function renderFilePreview(entry) {
    const area = document.getElementById("sc-file-preview");
    if (!area) return;
    const wrap = document.createElement("div");
    wrap.className = "sc-fp";
    const rm =
      '<button class="sc-fp-rm" onclick="chatApp.removeFile(\'' +
      entry.name +
      "')\">×</button>";
    if (entry.file.type.startsWith("image/")) {
      const reader = new FileReader();
      reader.onload = (ev) => {
        wrap.innerHTML =
          '<img src="' +
          ev.target.result +
          '" alt="' +
          esc(entry.name) +
          '">' +
          rm;
      };
      reader.readAsDataURL(entry.file);
    } else {
      wrap.innerHTML =
        '<div class="sc-fp-card">📎 ' + esc(entry.name) + "</div>" + rm;
    }
    wrap.dataset.fname = entry.name;
    area.appendChild(wrap);
  }

  function removeFile(name) {
    pendingFiles = pendingFiles.filter((f) => f.name !== name);
    const area = document.getElementById("sc-file-preview");
    if (!area) return;
    const el = area.querySelector('[data-fname="' + CSS.escape(name) + '"]');
    if (el) el.remove();
    const btn = document.getElementById("sc-send-btn");
    const ta = document.getElementById("sc-msg-input");
    const hasStamp = ta && !!ta.querySelector("img[data-stamp-url]");
    if (btn)
      btn.disabled = !(
        pendingFiles.length ||
        (ta && ta.innerText.trim()) ||
        hasStamp
      );
  }

  // ── 検索 ──────────────────────────────────────────────────
  function filterMessages(q) {
    const lower = (q || "").toLowerCase();
    document
      .querySelectorAll(".sc-msg[data-id],.sc-msg-cont[data-id]")
      .forEach((el) => {
        if (!lower) {
          el.style.display = "";
          return;
        }
        const body = el.querySelector(".sc-msg-text");
        el.style.display =
          body && body.textContent.toLowerCase().includes(lower) ? "" : "none";
      });
  }

  async function clearChat() {
    if (!MODE) return;
    const nameEl = document.getElementById("target-name");
    const label =
      MODE === "room"
        ? `グループ「${nameEl ? nameEl.textContent : "このグループ"}」`
        : `${nameEl ? nameEl.textContent : "この相手"}さんとの`;
    if (
      !confirm(
        `${label}チャット履歴をすべて削除しますか？\nこの操作は元に戻せません。`,
      )
    )
      return;
    const body =
      MODE === "room" ? { roomId: ROOM_ID } : { toUserId: TARGET_ID };
    const res = await fetch("/api/chat/clear", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      alert("削除失敗: " + (err.error || res.status));
    }
  }

  // ── サイドバー検索 ────────────────────────────────────────
  const SC_CLS = {
    online: "pip-online",
    break: "pip-break",
    offline: "pip-offline",
  };

  function filterSidebar(q) {
    const dmList = document.getElementById("sc-dm-list");
    const searchList = document.getElementById("sc-search-list");
    q = (q || "").trim().toLowerCase();
    if (!q) {
      if (dmList) dmList.style.display = "";
      if (searchList) searchList.style.display = "none";
      return;
    }
    const filtered = ALL_USERS.filter((u) => {
      const name = (u.emp ? u.emp.name : u.username) || "";
      const dept = (u.emp ? u.emp.department : "") || "";
      return (
        name.toLowerCase().includes(q) ||
        dept.toLowerCase().includes(q) ||
        u.username.toLowerCase().includes(q)
      );
    });
    if (searchList) {
      searchList.innerHTML = filtered.length
        ? filtered
            .map((u) => {
              const name = u.emp ? u.emp.name : u.username;
              const dept = u.emp ? u.emp.department || "" : "";
              const scls = SC_CLS[u.chatStatus || "offline"];
              return (
                '<a href="/chat/dm/' +
                u._id +
                '" class="sc-nav-row">' +
                '<div class="sc-av-wrap sm"><div class="sc-av sm">' +
                avatarHtml(name, u.emp && u.emp.photo) +
                "</div>" +
                '<span class="sc-pip ' +
                scls +
                '" data-uid="' +
                u._id +
                '"></span></div>' +
                '<div class="sc-nav-info"><span class="sc-nav-name">' +
                esc(name) +
                "</span>" +
                (dept
                  ? '<span class="sc-nav-sub">' + esc(dept) + "</span>"
                  : "") +
                "</div></a>"
              );
            })
            .join("")
        : '<div class="sc-empty-row">見つかりません</div>';
      searchList.style.display = "";
    }
    if (dmList) dmList.style.display = "none";
  }

  // ── ステータス ────────────────────────────────────────────
  function setStatus(status, btn) {
    fetch("/api/chat/status", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status }),
    })
      .then((r) => r.json())
      .then(() => {
        curAutoStatus = status; // 手動変更を自動タイマーに反映
        document
          .querySelectorAll(".sc-st-btn")
          .forEach((b) => b.classList.remove("active"));
        if (btn) btn.classList.add("active");
        const pip = document.getElementById("my-pip");
        if (pip) pip.className = "sc-pip " + SC_CLS[status];
      });
  }

  function updatePips(userId, status) {
    document
      .querySelectorAll('[data-uid="' + userId + '"].sc-pip')
      .forEach((el) => {
        el.className = "sc-pip " + (SC_CLS[status] || "pip-offline");
      });
  }

  // ── 自動ステータス管理 ────────────────────────────────────
  (function setupAutoStatus() {
    let manualOverride = false; // 手動設定中はタイマーで上書きしない

    function applyAuto(s) {
      if (curAutoStatus === s) return;
      curAutoStatus = s;
      fetch("/api/chat/status", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: s }),
      }).catch(() => {});
      document
        .querySelectorAll(".sc-st-btn")
        .forEach((b) => b.classList.remove("active"));
      const b = document.querySelector('.sc-st-btn[data-st="' + s + '"]');
      if (b) b.classList.add("active");
      const pip = document.getElementById("my-pip");
      if (pip) pip.className = "sc-pip " + SC_CLS[s];
    }
    function resetTimer() {
      clearTimeout(autoStatusTimer);
      clearTimeout(autoBreakTimer);
      applyAuto("online");
      autoBreakTimer = setTimeout(() => {
        applyAuto("break");
        autoStatusTimer = setTimeout(() => applyAuto("offline"), 2 * 60000); // 休憩から2分後(合計5分)でオフライン
      }, 3 * 60000); // 3分無操作で休憩中
    }
    [
      "mousemove",
      "mousedown",
      "keydown",
      "touchstart",
      "scroll",
      "click",
    ].forEach((ev) =>
      document.addEventListener(ev, resetTimer, { passive: true }),
    );
    resetTimer();
    window.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        resetTimer(); // タブに戻ったらオンラインに
      }
    });
    window.addEventListener("beforeunload", () =>
      navigator.sendBeacon(
        "/api/chat/status",
        new Blob([JSON.stringify({ status: "offline" })], {
          type: "application/json",
        }),
      ),
    );
  })();

  // ── グループ作成 ──────────────────────────────────────────
  function openCreateRoom() {
    document.getElementById("room-name") &&
      (document.getElementById("room-name").value = "");
    document.getElementById("room-desc") &&
      (document.getElementById("room-desc").value = "");
    document.getElementById("room-icon") &&
      (document.getElementById("room-icon").value = "💬");
    document.getElementById("modal-user-search") &&
      (document.getElementById("modal-user-search").value = "");
    document
      .querySelectorAll("#sc-modal-user-list .sc-member-cb")
      .forEach((cb) => (cb.checked = false));
    const cnt = document.getElementById("sc-sel-count");
    if (cnt) cnt.style.display = "none";
    filterModalUsers("");
    openModal("sc-modal-create");
  }

  async function createRoom() {
    const name = (document.getElementById("room-name") || {}).value || "";
    if (!name.trim()) {
      alert("グループ名を入力してください");
      return;
    }
    const desc = (document.getElementById("room-desc") || {}).value || "";
    const icon = (document.getElementById("room-icon") || {}).value || "💬";
    const memberIds = [
      ...document.querySelectorAll(
        '#sc-modal-user-list input[name="member"]:checked',
      ),
    ].map((cb) => cb.value);
    const r = await fetch("/api/chat/room", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: name.trim(),
        description: desc.trim(),
        icon,
        memberIds,
      }),
    });
    const j = await r.json();
    if (j.ok) {
      closeModal("sc-modal-create");
      location.href = "/chat/room/" + j.roomId;
    } else alert("作成に失敗しました: " + (j.error || ""));
  }

  function filterModalUsers(q) {
    q = (q || "").toLowerCase();
    document.querySelectorAll(".sc-member-row").forEach((row) => {
      const name =
        (row.querySelector(".sc-member-name") || {}).textContent || "";
      const dept =
        (row.querySelector(".sc-member-dept") || {}).textContent || "";
      row.style.display =
        !q || name.toLowerCase().includes(q) || dept.toLowerCase().includes(q)
          ? ""
          : "none";
    });
  }

  function updateSelCount() {
    setTimeout(() => {
      const count = document.querySelectorAll(
        "#sc-modal-user-list .sc-member-cb:checked",
      ).length;
      const el = document.getElementById("sc-sel-count");
      if (!el) return;
      if (count > 0) {
        el.style.display = "inline";
        el.textContent = count + "人を選択中";
      } else {
        el.style.display = "none";
      }
    }, 0);
  }

  // ── グループ設定 ──────────────────────────────────────────
  function openRoomSettings() {
    if (!ROOM_ID) return;
    const nameEl = document.getElementById("room-edit-name");
    const descEl = document.getElementById("room-edit-desc");
    const iconEl = document.getElementById("room-edit-icon");
    if (nameEl)
      nameEl.value = document.querySelector(".sc-hd-name")
        ? document.querySelector(".sc-hd-name").textContent
        : "";
    if (descEl) descEl.value = "";
    if (iconEl) iconEl.value = "💬";
    openModal("sc-modal-room-settings");
  }

  async function saveRoomSettings() {
    if (!ROOM_ID) return;
    const name = (document.getElementById("room-edit-name") || {}).value || "";
    const desc = (document.getElementById("room-edit-desc") || {}).value || "";
    const icon =
      (document.getElementById("room-edit-icon") || {}).value || "💬";
    const r = await fetch("/api/chat/room/" + ROOM_ID, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, description: desc, icon }),
    });
    const j = await r.json();
    if (j.ok) {
      closeModal("sc-modal-room-settings");
      location.reload();
    } else alert("保存に失敗しました");
  }

  // ── メンバーパネル ────────────────────────────────────────
  function toggleMemberPanel() {
    const panel = document.getElementById("sc-member-panel");
    if (!panel) return;
    panel.style.display = panel.style.display === "none" ? "" : "none";
  }

  async function kickMember(userId, name) {
    if (!ROOM_ID) return;
    if (!confirm(name + " をグループから除外しますか？")) return;
    await fetch("/api/chat/room/" + ROOM_ID + "/members/" + userId, {
      method: "DELETE",
    });
    location.reload();
  }

  function openAddMember() {
    if (!ROOM_ID) return;
    const existingIds = new Set(ROOM_MEMBERS.map((m) => m._id));
    const candidates = ALL_USERS.filter((u) => !existingIds.has(u._id));
    const listEl = document.getElementById("sc-modal-add-member-list");
    if (!listEl) return;
    if (candidates.length === 0) {
      listEl.innerHTML =
        '<div style="padding:16px;text-align:center;color:#9ca3af;font-size:13px">追加できるユーザーがいません</div>';
    } else {
      listEl.innerHTML = candidates
        .map((u) => {
          const name = u.emp ? u.emp.name : u.username;
          const dept = u.emp ? u.emp.department || "" : "";
          return (
            '<label class="sc-member-row">' +
            '<input type="checkbox" name="add-member" class="sc-member-cb" value="' +
            u._id +
            '" onchange="chatApp.updateAddSelCount()">' +
            '<div class="sc-member-avatar">' +
            avatarHtml(name, u.emp && u.emp.photo) +
            "</div>" +
            '<div class="sc-member-info">' +
            '<div class="sc-member-name">' +
            esc(name) +
            "</div>" +
            (dept
              ? '<div class="sc-member-dept">' + esc(dept) + "</div>"
              : "") +
            "</div>" +
            '<span class="sc-member-check"><i class="fa-solid fa-check"></i></span>' +
            "</label>"
          );
        })
        .join("");
    }
    const searchEl = document.getElementById("add-member-search");
    if (searchEl) searchEl.value = "";
    const cnt = document.getElementById("sc-add-sel-count");
    if (cnt) cnt.style.display = "none";
    openModal("sc-modal-add-member");
  }

  function filterAddMemberUsers(q) {
    q = (q || "").toLowerCase();
    const list = document.getElementById("sc-modal-add-member-list");
    if (!list) return;
    list.querySelectorAll(".sc-member-row").forEach((row) => {
      const name =
        (row.querySelector(".sc-member-name") || {}).textContent || "";
      const dept =
        (row.querySelector(".sc-member-dept") || {}).textContent || "";
      row.style.display =
        !q || name.toLowerCase().includes(q) || dept.toLowerCase().includes(q)
          ? ""
          : "none";
    });
  }

  function updateAddSelCount() {
    setTimeout(() => {
      const count = document.querySelectorAll(
        "#sc-modal-add-member-list .sc-member-cb:checked",
      ).length;
      const el = document.getElementById("sc-add-sel-count");
      if (!el) return;
      if (count > 0) {
        el.style.display = "inline";
        el.textContent = count + "人を選択中";
      } else {
        el.style.display = "none";
      }
    }, 0);
  }

  async function submitAddMember() {
    if (!ROOM_ID) return;
    const ids = [
      ...document.querySelectorAll(
        "#sc-modal-add-member-list .sc-member-cb:checked",
      ),
    ].map((cb) => cb.value);
    if (ids.length === 0) {
      alert("追加するメンバーを選択してください");
      return;
    }
    try {
      const r = await fetch("/api/chat/room/" + ROOM_ID + "/members", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userIds: ids }),
      });
      const j = await r.json();
      if (j.ok) {
        closeModal("sc-modal-add-member");
        location.reload();
      } else {
        alert("追加に失敗しました: " + (j.error || ""));
      }
    } catch (e) {
      alert("追加に失敗しました");
    }
  }

  // ── モーダル ──────────────────────────────────────────────
  function openModal(id) {
    const el = document.getElementById(id);
    if (el) el.style.display = "flex";
  }

  function closeModal(id) {
    const el = document.getElementById(id);
    if (el) el.style.display = "none";
  }

  // ── スタンプピッカー ──────────────────────────────────────
  function openStampPicker() {
    openModal("sc-modal-stamp-picker");
    loadStamps();
  }

  async function loadStamps() {
    const loading = document.getElementById("stamp-picker-loading");
    const catTabs = document.getElementById("stamp-cat-tabs");
    const grid = document.getElementById("stamp-grid");
    if (!catTabs || !grid) return;
    if (loading) loading.style.display = "";
    catTabs.innerHTML = "";
    grid.innerHTML = "";
    try {
      const r = await fetch("/api/chat/stamps");
      const j = await r.json();
      if (!j.ok) throw new Error(j.error);
      stampCache = j.stamps;
    } catch (e) {
      if (loading) loading.textContent = "読み込みに失敗しました";
      return;
    }
    if (loading) loading.style.display = "none";
    renderStampPicker(stampCache, "all");
  }

  function renderStampPicker(stamps, activeCategory) {
    const catTabs = document.getElementById("stamp-cat-tabs");
    const grid = document.getElementById("stamp-grid");
    if (!catTabs || !grid) return;
    const categories = ["all", ...new Set(stamps.map((s) => s.category))];
    catTabs.innerHTML = categories
      .map((cat) => {
        const label = cat === "all" ? "すべて" : esc(cat);
        return (
          '<button class="sc-stamp-cat-tab' +
          (cat === activeCategory ? " active" : "") +
          '" onclick="chatApp.filterStampCat(\'' +
          esc(cat) +
          "',this)\">" +
          label +
          "</button>"
        );
      })
      .join("");
    const filtered =
      activeCategory === "all"
        ? stamps
        : stamps.filter((s) => s.category === activeCategory);
    if (!filtered.length) {
      grid.innerHTML =
        '<div style="color:#9ca3af;font-size:.8rem;padding:16px;text-align:center">\u30b9\u30bf\u30f3\u30d7\u304c\u3042\u308a\u307e\u305b\u3093</div>';
      return;
    }
    grid.innerHTML = filtered
      .map(
        (s) =>
          '<div class="sc-stamp-item" onclick="chatApp.pickStamp(\'' +
          esc(s.url) +
          "','" +
          esc(s.name) +
          '\')" title="' +
          esc(s.name) +
          '">' +
          '<img src="' +
          esc(s.url) +
          '" alt="' +
          esc(s.name) +
          '" loading="lazy">' +
          '<span class="sc-stamp-name">' +
          esc(s.name) +
          "</span>" +
          (s.isOwn
            ? '<button class="sc-stamp-del-btn own" onclick="event.stopPropagation();chatApp.deleteStamp(\'' +
              s._id +
              '\',this)" title="\u524a\u9664">\u00d7</button>'
            : "") +
          "</div>",
      )
      .join("");
  }

  function filterStampCat(cat, btn) {
    if (!stampCache) return;
    document
      .querySelectorAll(".sc-stamp-cat-tab")
      .forEach((b) => b.classList.remove("active"));
    if (btn) btn.classList.add("active");
    renderStampPicker(stampCache, cat);
  }

  function pickStamp(url, name) {
    closeModal("sc-modal-stamp-picker");
    const ta = document.getElementById("sc-msg-input");
    if (!ta) return;
    // inline stamp img を生成
    const img = document.createElement("img");
    img.src = url;
    img.alt = name;
    img.title = name;
    img.className = "sc-input-stamp-inline";
    img.dataset.stampUrl = url;
    img.dataset.stampName = name;
    img.contentEditable = "false";
    // カーソル位置に挿入
    ta.focus();
    const sel = window.getSelection();
    if (
      sel &&
      sel.rangeCount > 0 &&
      ta.contains(sel.getRangeAt(0).commonAncestorContainer)
    ) {
      const range = sel.getRangeAt(0);
      range.deleteContents();
      range.insertNode(img);
      range.setStartAfter(img);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
    } else {
      ta.appendChild(img);
    }
    const btn = document.getElementById("sc-send-btn");
    if (btn) btn.disabled = false;
  }

  function removeSticker() {
    pendingSticker = null;
    const ta = document.getElementById("sc-msg-input");
    if (ta) {
      const img = ta.querySelector("img[data-stamp-url]");
      if (img) img.remove();
    }
    const btn = document.getElementById("sc-send-btn");
    if (btn) {
      const hasContent = (ta && ta.innerText.trim()) || pendingFiles.length;
      btn.disabled = !hasContent;
    }
  }

  function openStampManager() {
    window.location.href = "/chat/stamps";
  }

  async function submitStampUpload() {
    const fi = document.getElementById("stamp-upload-file");
    const ni = document.getElementById("stamp-upload-name");
    const ci = document.getElementById("stamp-upload-category");
    const si = document.querySelector('input[name="stamp-scope"]:checked');
    const btn = document.getElementById("stamp-upload-btn");
    if (!fi || !fi.files[0]) {
      alert("画像ファイルを選択してください");
      return;
    }
    const name = (ni && ni.value.trim()) || fi.files[0].name;
    if (btn) {
      btn.disabled = true;
      btn.textContent = "登録中...";
    }
    const fd = new FormData();
    fd.append("image", fi.files[0]);
    fd.append("name", name);
    fd.append("category", (ci && ci.value.trim()) || "その他");
    fd.append("scope", si ? si.value : "team");
    try {
      const r = await fetch("/api/chat/stamps", { method: "POST", body: fd });
      const j = await r.json();
      if (!j.ok) throw new Error(j.error || "登録に失敗しました");
      stampCache = null;
      closeModal("sc-modal-stamp-manager");
    } catch (e) {
      alert("登録エラー: " + e.message);
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = "登録する";
      }
    }
  }

  async function deleteStamp(stampId, el) {
    if (!confirm("このスタンプを削除しますか？")) return;
    try {
      const r = await fetch("/api/chat/stamps/" + stampId, {
        method: "DELETE",
      });
      const j = await r.json();
      if (!j.ok) throw new Error(j.error);
      stampCache = null;
      if (el) el.closest(".sc-stamp-item").remove();
      loadStamps();
    } catch (e) {
      alert("削除エラー: " + e.message);
    }
  }

  // ── ユーティリティ ────────────────────────────────────────
  function esc(s) {
    return String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // @名前 のメンション部分をハイライト表示するspanで囲む（esc済みテキストを返す）
  function escAndMention(text, names) {
    const escaped = esc(text);
    const list = (names || []).filter(Boolean).sort((a, b) => b.length - a.length);
    if (!list.length) return escaped;
    const pattern = list
      .map((n) => esc(n).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join("|");
    if (!pattern) return escaped;
    const re = new RegExp("@(" + pattern + ")(?![\\w])", "g");
    return escaped.replace(re, function (match, name) {
      const isMe = name === MY_NAME;
      return (
        '<span class="sc-mention' +
        (isMe ? " sc-mention-me" : "") +
        '">@' +
        name +
        "</span>"
      );
    });
  }

  // [stamp:URL:NAME] をインライン <img> に変換（絵文字と同じインライン表示）
  function renderWithStamps(text) {
    if (!text) return "";
    const parts = text.split(/(\[stamp:[^\]]+\])/g);
    return parts
      .map(function (part) {
        const m = part.match(/^\[stamp:([^:\]]+):([^\]]*)\]$/);
        if (m) {
          const url = m[1];
          const name = m[2];
          return (
            '<img class="sc-inline-stamp" src="' +
            esc(url) +
            '" alt="' +
            esc(name || "スタンプ") +
            '" title="' +
            esc(name || "スタンプ") +
            '" loading="lazy">'
          );
        }
        return escAndMention(part, MENTION_NAMES);
      })
      .join("");
  }

  // contenteditable の内容をシリアライズ（img[data-stamp-url] は [stamp:URL:NAME] に変換、
  // メンションチップは "@名前" のプレーンテキストに変換）
  function serializeInput(el) {
    let result = "";
    for (const node of el.childNodes) {
      if (node.nodeType === Node.TEXT_NODE) {
        result += node.textContent;
      } else if (
        node.nodeName === "IMG" &&
        node.dataset &&
        node.dataset.stampUrl
      ) {
        const url = node.dataset.stampUrl;
        const name = (node.dataset.stampName || "").replace(/\]/g, "");
        result += "[stamp:" + url + ":" + name + "]";
      } else if (node.nodeName === "BR") {
        result += "\n";
      } else if (
        node.classList &&
        node.classList.contains("sc-mention-chip")
      ) {
        result += "@" + (node.dataset.mentionName || node.textContent.slice(1));
      } else {
        result += node.innerText || node.textContent || "";
      }
    }
    return result.replace(/\u00A0/g, " ").trim();
  }

  function getUserName(userId) {
    if (userId === MY_ID) return MY_NAME;
    const u = ALL_USERS.find((u) => u._id === userId);
    if (!u) return null;
    return u.emp ? u.emp.name : u.username;
  }

  // ── 過去メッセージ読み込み ────────────────────────────────
  let _loadingMore = false;
  async function loadMore() {
    if (_loadingMore) return;
    _loadingMore = true;
    const btn = document.getElementById("sc-load-more-btn");
    if (btn) {
      btn.disabled = true;
      btn.innerHTML =
        '<i class="fa-solid fa-spinner fa-spin"></i> 読み込み中...';
    }
    try {
      // 現在表示中の一番古いメッセージのcreatedAtを取得
      const container = document.getElementById("sc-messages");
      const oldestEl = container
        ? container.querySelector(
            ".sc-msg[data-id],.sc-msg-cont[data-id],.sc-missed-call[data-id],.sc-call-history[data-id],.sc-msg-del[data-id]",
          )
        : null;
      const before = oldestEl ? oldestEl.dataset.at : null;
      if (!before) {
        hideLoadMore();
        return;
      }

      const params = new URLSearchParams({ before });
      if (TARGET_ID) params.set("toUserId", TARGET_ID);
      else if (ROOM_ID) params.set("roomId", ROOM_ID);
      const r = await fetch("/api/chat/messages?" + params);
      const j = await r.json();
      if (!j.ok || !j.messages || !j.messages.length) {
        hideLoadMore();
        return;
      }

      // スクロール位置を維持するために現在の高さを記録
      const wrap = document.getElementById("sc-messages");
      const prevH = wrap ? wrap.scrollHeight : 0;
      const prevTop = wrap ? wrap.scrollTop : 0;

      // 古いメッセージ専用エリアの先頭に挿入
      const olderDiv = document.getElementById("sc-older-messages");
      if (!olderDiv) {
        hideLoadMore();
        return;
      }
      const html = buildOlderMessagesHtml(j.messages);
      olderDiv.insertAdjacentHTML("afterbegin", html);

      // data-at 属性を付与（次のload moreで使用）
      olderDiv.querySelectorAll("[data-id]:not([data-at])").forEach((el) => {
        const id = el.dataset.id;
        const msg = j.messages.find((m) => m._id === id);
        if (msg) el.dataset.at = msg.createdAt;
      });

      // スクロール位置を復元（ページが飛ばないように）
      if (wrap) wrap.scrollTop = prevTop + (wrap.scrollHeight - prevH);

      if (!j.hasMore) hideLoadMore();
      else if (btn) {
        btn.disabled = false;
        btn.innerHTML =
          '<i class="fa-solid fa-clock-rotate-left"></i> 過去のメッセージを読み込む';
      }
    } catch (e) {
      console.error("loadMore error", e);
      if (btn) {
        btn.disabled = false;
        btn.innerHTML =
          '<i class="fa-solid fa-clock-rotate-left"></i> 過去のメッセージを読み込む';
      }
    }
    _loadingMore = false;
  }

  function hideLoadMore() {
    const wrap = document.getElementById("sc-load-more-wrap");
    if (wrap) wrap.style.display = "none";
  }

  function buildOlderMessagesHtml(messages) {
    let html = "";
    for (const m of messages) {
      const id = esc(m._id);
      const at = m.createdAt;
      if (m.deleted) {
        html += `<div class="sc-msg sc-msg-del" data-id="${id}" data-at="${at}"><span class="sc-del-icon">🗑</span><span class="sc-del-text">このメッセージは削除されました</span></div>`;
        continue;
      }
      if (m.isMissedCall) {
        const t = new Date(m.createdAt).toLocaleTimeString("ja-JP", {
          hour: "2-digit",
          minute: "2-digit",
          timeZone: "Asia/Tokyo",
        });
        html += `<div class="sc-missed-call" data-id="${id}" data-at="${at}"><span class="sc-missed-icon">📵</span>不在着信<span class="sc-missed-time">${t}</span></div>`;
        continue;
      }
      if (m.isCallHistory) {
        const t = new Date(m.createdAt).toLocaleTimeString("ja-JP", {
          hour: "2-digit",
          minute: "2-digit",
          timeZone: "Asia/Tokyo",
        });
        const dur = m.callDuration || 0;
        const mins = Math.floor(dur / 60),
          secs = dur % 60;
        const ds = mins > 0 ? `${mins}分${secs}秒` : `${secs}秒`;
        html += `<div class="sc-call-history" data-id="${id}" data-at="${at}"><span>📞</span> 通話 — ${ds}<span class="sc-missed-time">${t}</span></div>`;
        continue;
      }
      if (m.isSticker && m.stickerUrl) {
        const isMineS = m.fromUserId === MY_ID;
        const senderNameS =
          m.senderName || (isMineS ? MY_NAME : TARGET_NAME) || "?";
        const colorIdxS = isMineS ? 0 : 1;
        const dtS = new Date(m.createdAt);
        const dateStrS = dtS.toLocaleDateString("ja-JP", {
          month: "long",
          day: "numeric",
          weekday: "short",
          timeZone: "Asia/Tokyo",
        });
        const timeStrS = dtS.toLocaleTimeString("ja-JP", {
          hour: "2-digit",
          minute: "2-digit",
          timeZone: "Asia/Tokyo",
        });
        html += `<div class="sc-date-div"><span>${dateStrS}</span></div>`;
        html += `<div class="sc-msg${isMineS ? " sc-msg-mine" : ""}" data-id="${id}" data-at="${at}">`;
        html += `<div class="sc-av sc-av-c${colorIdxS}">${avatarHtml(senderNameS, photoForUser(m.fromUserId))}</div>`;
        html += `<div class="sc-msg-right"><div class="sc-msg-meta"><span class="sc-sender">${esc(senderNameS)}</span><span class="sc-ts">${timeStrS}</span></div>`;
        html += `<div class="sc-sticker-wrap"><img class="sc-sticker-img" src="${esc(m.stickerUrl)}" alt="${esc(m.stickerName || "スタンプ")}" title="${esc(m.stickerName || "スタンプ")}" loading="lazy"></div>`;
        html += `</div></div>`;
        continue;
      }
      const isMine = m.fromUserId === MY_ID;
      const senderName =
        m.senderName || (isMine ? MY_NAME : TARGET_NAME) || "?";
      const colorIdx = isMine ? 0 : 1;
      const dt = new Date(m.createdAt);
      const dateStr = dt.toLocaleDateString("ja-JP", {
        month: "long",
        day: "numeric",
        weekday: "short",
        timeZone: "Asia/Tokyo",
      });
      const timeStr = dt.toLocaleTimeString("ja-JP", {
        hour: "2-digit",
        minute: "2-digit",
        timeZone: "Asia/Tokyo",
      });
      const content = esc(m.content || "");
      const attHtml = buildAttachHtml(m.attachments || [], id);
      const reactHtml =
        '<div class="sc-reactions" data-mid="' +
        id +
        '">' +
        buildReactionsInnerHtml(id, m.reactions || [], m.stampReactions || []) +
        "</div>";
      html += `<div class="sc-date-div"><span>${dateStr}</span></div>`;
      html += `<div class="sc-msg" data-id="${id}" data-at="${at}">`;
      html += `<div class="sc-av sc-av-c${colorIdx}">${avatarHtml(senderName, photoForUser(m.fromUserId))}</div>`;
      html += `<div class="sc-msg-right"><div class="sc-msg-meta"><span class="sc-sender">${senderName}</span><span class="sc-ts">${timeStr}</span></div>`;
      html += `<div class="sc-msg-text">${content}</div>${attHtml}${reactHtml}</div></div>`;
    }
    return html;
  }

  function scrollBottom(smooth) {
    const el = document.getElementById("sc-msg-bottom");
    if (el) el.scrollIntoView({ behavior: smooth ? "smooth" : "instant" });
  }

  // ── 初期スクロール ────────────────────────────────────────
  if (MODE !== "home") scrollBottom(false);

  // --- WebRTC / call ─────────────────────────────────────────
  // 変数
  let localStream = null; // カメラ・マイク
  let screenStream = null; // 画面共有ストリーム
  let autoFullscreenForScreenShare = false; // 画面共有時に自動全画面した場合のフラグ
  let callPC = null; // RTCPeerConnection
  let isMicOn = true;
  let isCamOn = true;
  let isRemoteCtrl = false; // 遠隔操作モード（自分が操作者）
  let pendingOffer = null; // 着信時に保存する offer { fromUserId, sdp }
  let callTimeoutTimer = null; // 発信側 30秒タイムアウトタイマー
  let incomingTimer = null; // 着信側 30秒タイムアウトタイマー（無視された場合）
  let callStartTime = null; // 通話開始時刻（ms）
  let mediaRecorder = null; // 録画用 MediaRecorder
  let recordChunks = []; // 録画データバッファ
  let speechRecognizer = null; // Web Speech API SpeechRecognition インスタンス
  let speechRecognizerStopRequested = false; // 明示的に停止要求したかどうか
  // 議事録用：参加者全員分の発言をタイムスタンプ付きで蓄積
  let transcriptUtterances = []; // { ts:number(ms), userId, name, text }
  let transcriptionSessionId = null; // 録画議事録セッションID
  let transcriptionRecorderId = null; // 現進行議事録の録画者 userId（参加者用）
  let callTargetId = null; // 現在通話中の相手 userId（doHangup で参照）
  let pendingCandidates = []; // setRemoteDescription 前に届いた ICE キャンディデートのバッファ
  let remoteScreenInfo = null; // 相手の画面情報 { screenW, screenH, windowX, windowY, viewportW, viewportH }

  // ─ UI helpers ───────────────────────────────────────────────
  function showCallOverlay(label) {
    const ov = document.getElementById("call-overlay");
    const bar = document.getElementById("call-mini-bar");
    const tl = document.getElementById("call-target-name");
    const sl = document.getElementById("call-status-label");
    const mn = document.getElementById("call-mini-name");
    const ms = document.getElementById("call-mini-status");
    if (tl) tl.textContent = TARGET_NAME || "";
    if (sl) sl.textContent = label || "通話中";
    if (mn) mn.textContent = TARGET_NAME || "";
    if (ms) ms.textContent = label || "通話中";
    // 最小化中はバーのステータスのみ更新し、パネルは開かない
    if (bar && bar.style.display === "flex") return;
    if (ov) ov.style.display = "flex";
    if (bar) bar.style.display = "none";
    // beforeunload は削除 — 通話はポップアップで管理するため
  }
  function hideCallOverlay() {
    const ov = document.getElementById("call-overlay");
    const bar = document.getElementById("call-mini-bar");
    if (ov) ov.style.display = "none";
    if (bar) bar.style.display = "none";
  }
  function _callBeforeUnload(e) {
    e.preventDefault();
    e.returnValue = "通話中です。このページを離れると通話が終了します。";
  }
  // 最小化：パネルを畳んでミニバーに
  function minimizeCall() {
    const ov = document.getElementById("call-overlay");
    const bar = document.getElementById("call-mini-bar");
    if (ov) ov.style.display = "none";
    if (bar) bar.style.display = "flex";
  }
  // 展開：ミニバーからパネルを再表示
  function expandCall() {
    const ov = document.getElementById("call-overlay");
    const bar = document.getElementById("call-mini-bar");
    if (ov) ov.style.display = "flex";
    if (bar) bar.style.display = "none";
  }
  function showIncomingModal(name) {
    const m = document.getElementById("call-incoming-modal");
    const n = document.getElementById("call-incoming-name");
    if (m) m.style.display = "flex";
    if (n) n.textContent = (name || "不明") + " から";
  }
  function hideIncomingModal() {
    const m = document.getElementById("call-incoming-modal");
    if (m) m.style.display = "none";
  }

  // ─ メディア取得 ──────────────────────────────────────────────
  async function getLocalStream() {
    if (localStream) return localStream;
    try {
      localStream = await navigator.mediaDevices.getUserMedia({
        audio: true,
        video: true,
      });
    } catch (e) {
      // カメラが使えない場合は音声のみにフォールバック
      try {
        localStream = await navigator.mediaDevices.getUserMedia({
          audio: true,
          video: false,
        });
      } catch (e2) {
        throw new Error(
          "マイクへのアクセスが拒否されました。ブラウザの設定をご確認ください。",
        );
      }
    }
    const lv = document.getElementById("local-video");
    if (lv) {
      lv.srcObject = localStream;
      lv.play().catch(() => {});
    }
    return localStream;
  }

  // ─ RTCPeerConnection 作成 ─────────────────────────────────────
  let _cachedIceServers = null; // ICE設定キャッシュ（ページ内で1回だけ取得）

  async function getIceServers() {
    if (_cachedIceServers) return _cachedIceServers;
    try {
      const r = await fetch("/api/webrtc/ice");
      const j = await r.json();
      _cachedIceServers = j.iceServers;
      console.log(
        "[WebRTC] ICE servers loaded:",
        _cachedIceServers.length,
        "件",
      );
    } catch (e) {
      console.warn("[WebRTC] ICE設定の取得失敗。デフォルトSTUNを使用:", e);
      _cachedIceServers = [
        { urls: "stun:stun.l.google.com:19302" },
        { urls: "stun:stun1.l.google.com:19302" },
      ];
    }
    return _cachedIceServers;
  }

  async function createPC(targetId) {
    if (callPC) return callPC;
    const iceServers = await getIceServers();
    const ICE = { iceServers };
    // ★ ローカル変数 pc に保持 → 古い PC のハンドラが新しい callPC に干渉しない
    const pc = new RTCPeerConnection(ICE);
    callPC = pc;
    let iceRestartCount = 0;

    pc.onicecandidate = (ev) => {
      if (callPC !== pc) return; // このPCがもう使われていなければ無視
      if (ev.candidate) {
        // 候補タイプをログ（host=ローカル, srflx=STUN公開IP, relay=TURN中継）
        const c = ev.candidate;
        console.log(
          `[ICE candidate] type=${c.type || "unknown"} proto=${c.protocol} addr=${c.address || "?"} port=${c.port}`,
        );
        socket.emit("webrtc-candidate", {
          toUserId: targetId,
          fromUserId: MY_ID,
          candidate: c.toJSON(),
        });
      } else {
        console.log("[ICE gathering] 完了（null candidate）");
      }
    };
    pc.ontrack = (ev) => {
      if (callPC !== pc) return;
      console.log(
        "[WebRTC] ontrack fired, track:",
        ev.track.kind,
        "streams:",
        ev.streams.length,
      );
      const rv = document.getElementById("remote-video");
      if (!rv) return;
      if (ev.streams && ev.streams[0]) {
        // ストリームが同じなら srcObject を再セットしない（AbortError 防止）
        if (rv.srcObject !== ev.streams[0]) {
          rv.srcObject = ev.streams[0];
        }
      } else {
        // Firefox 等で ev.streams が空の場合は手動でストリームに追加
        if (!(rv.srcObject instanceof MediaStream)) {
          rv.srcObject = new MediaStream();
        }
        rv.srcObject.addTrack(ev.track);
      }
      // autoplay 属性で自動再生されるが、念のため paused の場合だけ play()
      if (rv.paused) {
        rv.play().catch(() => {}); // 失敗しても無視（autoplay が処理する）
      }
    };
    pc.onconnectionstatechange = () => {
      if (callPC !== pc) return; // 古いPCのイベントは無視
      const s = pc.connectionState;
      console.log("[WebRTC] connectionState:", s);
      if (s === "connected") {
        iceRestartCount = 0;
        showCallOverlay("通話中");
      }
      // 'failed' は oniceconnectionstatechange 側で ICE Restart してから処理
      // ここでは doHangup しない（二重起動防止）
      if (s === "disconnected") {
        setTimeout(() => {
          if (callPC === pc && pc.connectionState === "disconnected")
            doHangup();
        }, 5000);
      }
    };
    pc.onicegatheringstatechange = () => {
      console.log("[WebRTC] iceGatheringState:", pc.iceGatheringState);
    };
    pc.oniceconnectionstatechange = () => {
      if (callPC !== pc) return;
      const s = pc.iceConnectionState;
      console.log("[WebRTC] iceConnectionState:", s);
      // オーバーレイにICE状態を表示（デバッグ用）
      const sl = document.getElementById("call-status-label");
      if (sl && s !== "connected" && s !== "completed") {
        const labels = {
          checking: "接続確認中...",
          disconnected: "再接続中...",
          failed: "接続失敗",
          closed: "終了",
        };
        if (labels[s]) sl.textContent = labels[s];
      }
      if (s === "connected" || s === "completed") showCallOverlay("通話中");
      if (s === "failed") {
        // ICE Restart を試みる（最大2回）
        if (iceRestartCount < 2) {
          iceRestartCount++;
          console.warn(
            `[WebRTC] ICE 失敗 → ICE Restart 試行 (${iceRestartCount}/2)`,
          );
          showCallOverlay("再接続中...");
          pc.restartIce();
          // 発信側の場合は新しい offer を再作成して送信
          if (pc.localDescription && pc.localDescription.type === "offer") {
            pc.createOffer({ iceRestart: true })
              .then((offer) => {
                if (callPC !== pc) return; // すでに hangup 済みなら中止
                return pc.setLocalDescription(offer).then(() => {
                  socket.emit("webrtc-offer-restart", {
                    toUserId: targetId,
                    fromUserId: MY_ID,
                    sdp: offer.sdp,
                    type: offer.type,
                  });
                });
              })
              .catch((e) =>
                console.error("[WebRTC] ICE restart offer 失敗", e),
              );
          }
        } else {
          console.error(
            "[WebRTC] ICE 接続に失敗しました（再試行上限）。通話を終了します。",
          );
          doHangup();
        }
      }
    };
    return pc;
  }

  // ─ 発信（正しいフロー） ────────────────────────────────────────
  // 1. ローカルメディア取得
  // 2. offer SDP 作成
  // 3. call_initiate に offer SDP を同梱して送信
  // 4. 相手の call_accepted（answer SDP あり）または call_rejected を待つ
  // ─ 発信 — ポップアップウィンドウで完結 ──────────────────────────────
  async function doStartCall(targetId) {
    // Teams方式: 通話はポップアップウィンドウで完結。メインウィンドウは自由にナビゲート可能
    try {
      localStorage.setItem(
        "dxpro_call_init",
        JSON.stringify({
          type: "outgoing",
          toUserId: targetId,
          toName: TARGET_NAME || targetId,
          fromName: MY_NAME || MY_ID,
        }),
      );
      const _callPopup = window.open(
        "/chat/call-popup",
        "dxpro_call",
        "width=440,height=580,resizable=yes,scrollbars=no",
      );
      if (!_callPopup)
        alert(
          "ポップアップがブロックされています。\nブラウザの設定でこのサイトのポップアップを許可してください。",
        );
    } catch (e) {
      console.error("startCall error", e);
      alert("通話を開始できませんでした: " + (e.message || e));
    }
    return; // ポップアップ方式: ここで終了（以下は未使用）
    // eslint-disable-next-line no-unreachable
    try {
      showCallOverlay("発信中... 📞");
      callTargetId = targetId;

      // 発信音を開始
      if (window.CallSounds) CallSounds.startDialing();

      // メディア取得（カメラなしでも音声のみで継続）
      await getLocalStream();

      // RTCPeerConnection を作成してトラック追加
      await createPC(targetId);
      localStream.getTracks().forEach((t) => callPC.addTrack(t, localStream));

      // Offer 作成 → 相手に送信
      const offer = await callPC.createOffer();
      await callPC.setLocalDescription(offer);
      socket.emit("call_initiate", {
        toUserId: targetId,
        fromUserId: MY_ID,
        fromName: MY_NAME,
        sdp: offer.sdp,
        type: offer.type,
      });

      // ── 30秒タイムアウト ────────────────────────────────────
      clearTimeout(callTimeoutTimer);
      callTimeoutTimer = setTimeout(async () => {
        if (!callPC || callPC.connectionState === "connected") return;
        if (window.CallSounds) CallSounds.stopDialing();
        socket.emit("call_cancel", { toUserId: targetId, fromUserId: MY_ID });
        await fetch("/api/chat/missed-call", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ toUserId: targetId }),
        }).catch(() => {});
        doHangup();
        const bar = document.getElementById("sc-typing");
        if (bar) {
          bar.textContent = TARGET_NAME + " が応答しませんでした";
          setTimeout(() => {
            if (bar) bar.textContent = "";
          }, 5000);
        }
      }, 30000);
    } catch (e) {
      console.error("startCall error", e);
      if (window.CallSounds) CallSounds.stopDialing();
      hideCallOverlay();
      alert("通話を開始できませんでした: " + (e.message || e));
      doHangup();
    }
  }

  // ── グループ通話 ─────────────────────────────────────────────────
  function doStartGroupCall(excludeUserIds) {
    // グループルームでのみ有効
    if (!ROOM_ID || MODE !== "room") return;
    try {
      localStorage.setItem(
        "dxpro_group_call_init",
        JSON.stringify({
          roomId: ROOM_ID,
          roomName: ROOM_NAME || ROOM_ID,
          myId: MY_ID,
          myName: MY_NAME,
        }),
      );
      // 全メンバーに着信通知を送信（辞退者は除外）
      socket.emit("group_call_start", {
        roomId: ROOM_ID,
        roomName: ROOM_NAME || ROOM_ID,
        userId: MY_ID,
        userName: MY_NAME,
        excludeUserIds: Array.isArray(excludeUserIds) ? excludeUserIds : [],
      });
      const popup = window.open(
        "/chat/group-call-popup",
        "dxpro_group_call_" + ROOM_ID,
        "width=900,height=620,resizable=yes,scrollbars=no",
      );
      if (!popup)
        alert(
          "ポップアップがブロックされています。\nブラウザの設定でこのサイトのポップアップを許可してください。",
        );
    } catch (e) {
      console.error("doStartGroupCall error", e);
    }
  }

  function joinGroupCall(roomId, roomName) {
    dismissGroupCallBanner();
    try {
      localStorage.setItem(
        "dxpro_group_call_init",
        JSON.stringify({
          roomId: roomId,
          roomName: roomName || (String(roomId) === String(ROOM_ID) ? ROOM_NAME : "") || roomId,
          myId: MY_ID,
          myName: MY_NAME,
        }),
      );
      const popup = window.open(
        "/chat/group-call-popup",
        "dxpro_group_call_" + roomId,
        "width=900,height=620,resizable=yes,scrollbars=no",
      );
      if (!popup)
        alert(
          "ポップアップがブロックされています。\nブラウザの設定でこのサイトのポップアップを許可してください。",
        );
    } catch (e) {
      console.error("joinGroupCall error", e);
    }
  }

  // ─ 着信応答 — ポップアップウィンドウで完結 ──────────────────
  async function acceptCall() {
    clearTimeout(incomingTimer);
    incomingTimer = null;
    hideIncomingModal();
    if (window.CallSounds) {
      CallSounds.stopIncoming();
      CallSounds.stopDialing();
    }
    if (!pendingOffer) {
      console.warn("[acceptCall] pendingOffer が null です");
      return;
    }
    const { fromUserId, sdp } = pendingOffer;
    const fromName = pendingOffer.fromName || TARGET_NAME || fromUserId;
    const candidates = pendingCandidates.slice();
    pendingCandidates = [];
    pendingOffer = null;
    try {
      localStorage.setItem(
        "dxpro_call_init",
        JSON.stringify({
          type: "incoming",
          fromUserId,
          fromName,
          sdp,
          candidates,
        }),
      );
    } catch (_) {}
    const popup = window.open(
      "/chat/call-popup",
      "dxpro_call",
      "width=440,height=580,resizable=yes,scrollbars=no",
    );
    if (!popup) {
      alert(
        "ポップアップがブロックされています。\nブラウザの設定でこのサイトのポップアップを許可してください。",
      );
    }
  }

  function rejectCall() {
    clearTimeout(incomingTimer);
    incomingTimer = null;
    hideIncomingModal();
    if (window.CallSounds) {
      CallSounds.stopIncoming();
      CallSounds.playReject();
    }
    if (!pendingOffer) return;
    const { fromUserId } = pendingOffer;
    pendingOffer = null;
    socket.emit("call_reject", { toUserId: fromUserId, fromUserId: MY_ID });
  }

  // ─ 終話 ─────────────────────────────────────────────────────
  let _hangingUp = false;
  // silent=true: 相手側から call_ended を受け取った場合 → 音を鳴らさず、call_end も再送しない
  function doHangup(silent) {
    if (_hangingUp) return;
    _hangingUp = true;
    setTimeout(() => {
      _hangingUp = false;
    }, 2000); // 2秒クールダウン（二重呼び出し防止）
    try {
      clearTimeout(callTimeoutTimer);
      callTimeoutTimer = null;
      clearTimeout(incomingTimer);
      incomingTimer = null;
      if (window.CallSounds) {
        CallSounds.stopDialing();
        CallSounds.stopIncoming();
        if (!silent) CallSounds.playHangup(); // 自分側からの終話のみ音を鳴らす
      }
      if (callPC) {
        const _pc = callPC;
        callPC = null;
        _pc.close();
      }
      if (localStream) {
        localStream.getTracks().forEach((t) => t.stop());
        localStream = null;
      }
      if (screenStream) {
        screenStream.getTracks().forEach((t) => t.stop());
        screenStream = null;
      }
      isMicOn = true;
      isCamOn = true;
      isRemoteCtrl = false;
      pendingCandidates = [];
      hideCallOverlay();
      hideIncomingModal();
      hideNoticeBar();
      pendingOffer = null;
      clearPointerCanvas();
      const rb = document.getElementById("remote-ctrl-bar");
      if (rb) rb.style.display = "none";

      // 通話履歴を保存（自分から切った側だけが保存 → 重複防止）
      const target = callTargetId || TARGET_ID;
      if (!silent && callStartTime && target) {
        const duration = Math.round((Date.now() - callStartTime) / 1000);
        callStartTime = null;
        fetch("/api/chat/call-history", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ toUserId: target, duration }),
        }).catch(() => {});
      }
      callStartTime = null;
      const _savedTarget = callTargetId || TARGET_ID; // onstopより先にnullになるため退避
      callTargetId = null;

      // 録画停止（録画中であれば）
      if (mediaRecorder && mediaRecorder.state !== "inactive") {
        // targetを退避した値でonstop内で使えるようにする
        mediaRecorder._target = _savedTarget;
        mediaRecorder.stop();
      }

      // silent=false（自分側終話）のときのみ相手に通知 → 無限ループ防止
      if (!silent && target)
        socket.emit("call_end", { toUserId: target, fromUserId: MY_ID });
    } catch (e) {
      console.error("hangup error", e);
    }
  }

  // ─ マイク / カメラ ON/OFF ─────────────────────────────────────
  function toggleMic(btn) {
    if (!localStream) return;
    isMicOn = !isMicOn;
    localStream.getAudioTracks().forEach((t) => {
      t.enabled = isMicOn;
    });
    if (btn) {
      btn.classList.toggle("muted", !isMicOn);
      btn.innerHTML = isMicOn
        ? '<i class="fa-solid fa-microphone"></i>'
        : '<i class="fa-solid fa-microphone-slash"></i>';
      btn.title = isMicOn ? "マイク OFF" : "マイク ON";
    }
    const _target = callTargetId || TARGET_ID;
    if (socket && _target)
      socket.emit("call_mic_mute", { toUserId: _target, muted: !isMicOn });
  }

  function toggleCam(btn) {
    if (!localStream) return;
    isCamOn = !isCamOn;
    localStream.getVideoTracks().forEach((t) => {
      t.enabled = isCamOn;
    });
    if (btn) {
      btn.classList.toggle("muted", !isCamOn);
      btn.innerHTML = isCamOn
        ? '<i class="fa-solid fa-video"></i>'
        : '<i class="fa-solid fa-video-slash"></i>';
      btn.title = isCamOn ? "カメラ OFF" : "カメラ ON";
    }
  }

  // ─ 画面共有 ────────────────────────────────────────────────────
  // 通話中でなければ先に通話を開始してから画面共有に切り替える
  async function doShareScreen() {
    if (!TARGET_ID) return alert("相手が選択されていません");
    try {
      // 画面共有ストリーム取得
      screenStream = await navigator.mediaDevices.getDisplayMedia({
        video: { cursor: "always" },
        audio: false,
      });

      // 通話がなければ先に発信
      if (!callPC) {
        await doStartCall(TARGET_ID);
        // offer 送信後、callPC は確立されている
      }

      // 映像トラックを画面共有に切り替え
      const sender =
        callPC &&
        callPC.getSenders().find((s) => s.track && s.track.kind === "video");
      if (sender) await sender.replaceTrack(screenStream.getVideoTracks()[0]);

      const btn = document.getElementById("ctrl-screen");
      if (btn) {
        btn.classList.add("ctrl-sharing");
        btn.classList.remove("active-feature");
        btn.innerHTML =
          '<i class="fa-solid fa-desktop"></i><i class="fa-solid fa-circle" style="font-size:.45em;position:absolute;bottom:8px;right:8px"></i>';
        btn.style.position = "relative";
        btn.title = "画面共有停止";
      }

      socket.emit("screen_share_started", {
        toUserId: TARGET_ID,
        fromUserId: MY_ID,
        screenW: window.screen.width,
        screenH: window.screen.height,
        windowX: window.screenX || 0,
        windowY: window.screenY || 0,
        viewportW: window.innerWidth,
        viewportH: window.innerHeight,
      });
      showCallOverlay("画面共有中");

      // 画面共有モード: パネルを拡大して見やすく
      const box = document.getElementById("call-box");
      if (box) box.classList.add("call-screen-sharing");
      if (
        box &&
        !box.classList.contains("call-fullscreen") &&
        !document.fullscreenElement
      ) {
        autoFullscreenForScreenShare = true;
        _toggleCSSFullscreen(box, document.getElementById("fullscreen-icon"));
      }

      // 共有停止時（ブラウザの共有停止ボタンも含む）
      screenStream.getVideoTracks()[0].addEventListener("ended", async () => {
        await stopScreenShare();
      });
    } catch (e) {
      if (e.name !== "NotAllowedError") console.error("screen share failed", e);
      if (screenStream) {
        screenStream.getTracks().forEach((t) => t.stop());
        screenStream = null;
      }
    }
  }

  async function stopScreenShare() {
    if (screenStream) {
      screenStream.getTracks().forEach((t) => t.stop());
      screenStream = null;
    }
    // カメラに戻す
    if (localStream && callPC) {
      const camTrack = localStream.getVideoTracks()[0];
      const sender = callPC
        .getSenders()
        .find((s) => s.track && s.track.kind === "video");
      if (sender && camTrack) await sender.replaceTrack(camTrack);
    }
    const btn = document.getElementById("ctrl-screen");
    if (btn) {
      btn.classList.remove("ctrl-sharing", "active-feature");
      btn.innerHTML = '<i class="fa-solid fa-desktop"></i>';
      btn.style.position = "";
      btn.title = "画面共有";
    }
    socket.emit("screen_share_stopped", {
      toUserId: TARGET_ID,
      fromUserId: MY_ID,
    });
    showCallOverlay("通話中");

    // 画面共有モード解除: パネルをノーマル状態に戻す
    const box = document.getElementById("call-box");
    if (box) box.classList.remove("call-screen-sharing");
    if (autoFullscreenForScreenShare) {
      autoFullscreenForScreenShare = false;
      if (box && box.classList.contains("call-fullscreen")) {
        _toggleCSSFullscreen(box, document.getElementById("fullscreen-icon"));
      } else if (document.fullscreenElement) {
        document.exitFullscreen().catch(() => {});
      }
    }
  }

  // ─ 遠隔操作（ポインタ共有） ────────────────────────────────────
  // ブラウザの制限により、相手のOSを直接操作することはできません。
  // 代わりに「自分のマウス位置をリアルタイムで相手の画面に表示する」ポインタ共有を実装します。
  let remotePointerHandler = null;
  let remoteClickHandler = null;
  let remoteDblHandler = null;
  let remoteScrollHandler = null;
  let remoteKeyHandler = null;

  // ビデオ要素内の実際のコンテンツ領域を計算（object-fit:containのレターボックス補正）
  function getVideoContentRect(rv) {
    const elW = rv.offsetWidth || rv.clientWidth || 1;
    const elH = rv.offsetHeight || rv.clientHeight || 1;
    const vW = rv.videoWidth || elW;
    const vH = rv.videoHeight || elH;
    const elAR = elW / elH;
    const vAR = vW / vH;
    let cW, cH;
    if (vAR > elAR) {
      cW = elW;
      cH = elW / vAR;
    } else {
      cH = elH;
      cW = elH * vAR;
    }
    return { left: (elW - cW) / 2, top: (elH - cH) / 2, width: cW, height: cH };
  }

  // ビデオ要素上のクライアント座標 → 正規化(0-1)変換（レターボックス補正済み）
  function videoNormCoords(rv, clientX, clientY) {
    const rvRect = rv.getBoundingClientRect();
    const content = getVideoContentRect(rv);
    const relX = clientX - rvRect.left - content.left;
    const relY = clientY - rvRect.top - content.top;
    return {
      x: +(relX / content.width).toFixed(4),
      y: +(relY / content.height).toFixed(4),
    };
  }

  function requestRemote() {
    if (!TARGET_ID) return alert("相手が選択されていません");
    if (!callPC) return alert("通話中でないと遠隔操作できません");

    // エージェント説明モーダルを表示してから送信
    const modal = document.getElementById("agent-setup-modal");
    const cmdEl = document.getElementById("agent-cmd-text");
    if (modal && cmdEl) {
      const serverUrl = location.origin;
      cmdEl.textContent = `node remote-agent.js ${TARGET_ID} ${serverUrl}`;
      modal.style.display = "flex";
    }

    socket.emit("remote_control_request", {
      toUserId: TARGET_ID,
      fromUserId: MY_ID,
      fromName: MY_NAME,
    });
    showNoticeBar(
      "遠隔操作リクエストを送信しました。相手の許可を待っています...",
      5000,
    );
  }

  function startRemoteControl() {
    if (isRemoteCtrl) return;
    isRemoteCtrl = true;
    const rv = document.getElementById("remote-video");
    const rb = document.getElementById("remote-ctrl-bar");
    if (rb) rb.style.display = "flex";
    const btn = document.getElementById("ctrl-remote");
    if (btn) btn.classList.add("active-feature");

    // ── 遠隔操作開始時は自動でフルスクリーン（大きく見やすく）────────
    const box = document.getElementById("call-box");
    if (box && !box.classList.contains("call-fullscreen")) {
      box.classList.add("call-fullscreen");
      const icon = document.getElementById("fullscreen-icon");
      if (icon) {
        icon.classList.remove("fa-expand");
        icon.classList.add("fa-compress");
      }
    }

    // カーソルをクロスヘアに変更
    if (rv) rv.style.cursor = "crosshair";

    // ─ マウスムーブ（ポインタ位置共有）───────────────────────────
    remotePointerHandler = (ev) => {
      if (!rv) return;
      const { x, y } = videoNormCoords(rv, ev.clientX, ev.clientY);
      if (x < 0 || x > 1 || y < 0 || y > 1) return;
      socket.emit("remote_pointer", {
        toUserId: TARGET_ID,
        fromUserId: MY_ID,
        x,
        y,
        screenInfo: remoteScreenInfo,
      });
    };

    // ─ クリック ─────────────────────────────────────────────────
    remoteClickHandler = (ev) => {
      if (!rv) return;
      ev.preventDefault();
      const { x, y } = videoNormCoords(rv, ev.clientX, ev.clientY);
      if (x < 0 || x > 1 || y < 0 || y > 1) return;
      socket.emit("remote_click", {
        toUserId: TARGET_ID,
        fromUserId: MY_ID,
        x,
        y,
        button: ev.button,
        screenInfo: remoteScreenInfo,
      });
    };

    // ─ ダブルクリック ────────────────────────────────────────────
    remoteDblHandler = (ev) => {
      if (!rv) return;
      ev.preventDefault();
      const { x, y } = videoNormCoords(rv, ev.clientX, ev.clientY);
      if (x < 0 || x > 1 || y < 0 || y > 1) return;
      socket.emit("remote_dblclick", {
        toUserId: TARGET_ID,
        fromUserId: MY_ID,
        x,
        y,
        screenInfo: remoteScreenInfo,
      });
    };

    // ─ スクロール ────────────────────────────────────────────────
    remoteScrollHandler = (ev) => {
      if (!rv) return;
      ev.preventDefault();
      socket.emit("remote_scroll", {
        toUserId: TARGET_ID,
        fromUserId: MY_ID,
        deltaX: ev.deltaX,
        deltaY: ev.deltaY,
      });
    };

    // ─ キーボード（遠隔操作中はページ全体から拾う）────────────────
    remoteKeyHandler = (ev) => {
      const tag = (document.activeElement || {}).tagName || "";
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      ev.preventDefault();
      socket.emit("remote_key", {
        toUserId: TARGET_ID,
        fromUserId: MY_ID,
        type: ev.type,
        key: ev.key,
        code: ev.code,
        shiftKey: ev.shiftKey,
        ctrlKey: ev.ctrlKey,
        altKey: ev.altKey,
        metaKey: ev.metaKey,
      });
    };

    if (rv) {
      rv.addEventListener("mousemove", remotePointerHandler);
      rv.addEventListener("click", remoteClickHandler);
      rv.addEventListener("dblclick", remoteDblHandler);
      rv.addEventListener("wheel", remoteScrollHandler, { passive: false });
    }
    document.addEventListener("keydown", remoteKeyHandler);
    document.addEventListener("keyup", (ev) => {
      const tag = (document.activeElement || {}).tagName || "";
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      socket.emit("remote_key", {
        toUserId: TARGET_ID,
        fromUserId: MY_ID,
        type: "keyup",
        key: ev.key,
        code: ev.code,
        shiftKey: ev.shiftKey,
        ctrlKey: ev.ctrlKey,
        altKey: ev.altKey,
        metaKey: ev.metaKey,
      });
    });
  }

  function stopRemote() {
    if (!isRemoteCtrl) return;
    isRemoteCtrl = false;
    const rv = document.getElementById("remote-video");
    if (rv) {
      rv.style.cursor = "";
      if (remotePointerHandler)
        rv.removeEventListener("mousemove", remotePointerHandler);
      if (remoteClickHandler)
        rv.removeEventListener("click", remoteClickHandler);
      if (remoteDblHandler)
        rv.removeEventListener("dblclick", remoteDblHandler);
      if (remoteScrollHandler)
        rv.removeEventListener("wheel", remoteScrollHandler);
    }
    if (remoteKeyHandler)
      document.removeEventListener("keydown", remoteKeyHandler);
    remotePointerHandler = null;
    remoteClickHandler = null;
    remoteDblHandler = null;
    remoteScrollHandler = null;
    remoteKeyHandler = null;
    const rb = document.getElementById("remote-ctrl-bar");
    if (rb) rb.style.display = "none";
    const btn = document.getElementById("ctrl-remote");
    if (btn) btn.classList.remove("active-feature");
    clearPointerCanvas();
  }

  // ─ Web Speech API (録画と同時に動かす無料の文字起こし) ──────────
  // mode: "recorder" = 自分が録画者。自分の発話を直接 transcriptUtterances に追加
  //       "participant" = 他人の録画に協力。発話をソケットで録画者に送る
  // recorderUserId: participant モード時に発話送信先となる録画者 userId
  function startSpeechRecognitionForRecording(mode, recorderUserId) {
    try {
      const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
      if (!SR) {
        console.warn(
          "[SpeechRecognition] このブラウザは Web Speech API に対応していません",
        );
        return;
      }
      // 多重起動防止
      stopSpeechRecognitionForRecording();
      speechRecognizerStopRequested = false;
      const rec = new SR();
      rec.lang = "ja-JP";
      rec.continuous = true;
      rec.interimResults = false; // 確定結果のみ蓄積
      rec.maxAlternatives = 1;
      rec.onresult = (e) => {
        for (let i = e.resultIndex; i < e.results.length; i++) {
          const r = e.results[i];
          if (!r.isFinal) continue;
          const txt = ((r[0] && r[0].transcript) || "").trim();
          if (!txt) continue;
          const ts = Date.now();
          if (mode === "recorder") {
            transcriptUtterances.push({
              ts,
              userId: String(MY_ID),
              name: MY_NAME || "自分",
              text: txt,
            });
          } else if (mode === "participant" && recorderUserId) {
            socket.emit("transcription_utterance", {
              sessionId: transcriptionSessionId,
              toUserId: recorderUserId,
              fromUserId: String(MY_ID),
              fromName: MY_NAME || "参加者",
              ts,
              text: txt,
            });
          }
        }
      };
      rec.onerror = (ev) => {
        if (
          ev &&
          ev.error &&
          ev.error !== "no-speech" &&
          ev.error !== "aborted"
        ) {
          console.warn("[SpeechRecognition] error:", ev.error);
        }
      };
      rec.onend = () => {
        // 自動で止まった場合は再開（録画中 or 参加者モードで停止要求が来ていない場合）
        if (speechRecognizerStopRequested) return;
        const stillRecording =
          mode === "recorder"
            ? mediaRecorder && mediaRecorder.state === "recording"
            : transcriptionRecorderId != null;
        if (stillRecording) {
          try {
            rec.start();
          } catch (_) {}
        }
      };
      try {
        rec.start();
      } catch (e) {
        console.warn("[SpeechRecognition] start error:", e);
      }
      speechRecognizer = rec;
    } catch (e) {
      console.warn("[SpeechRecognition] init error:", e);
    }
  }

  function stopSpeechRecognitionForRecording() {
    speechRecognizerStopRequested = true;
    if (speechRecognizer) {
      try {
        speechRecognizer.stop();
      } catch (_) {}
      speechRecognizer = null;
    }
  }

  // 発話配列を時系列でソートし、議事録形式のテキストに整形する
  function buildTranscriptText() {
    if (!transcriptUtterances.length) return "";
    const sorted = transcriptUtterances.slice().sort((a, b) => a.ts - b.ts);
    return sorted
      .map((u) => {
        const d = new Date(u.ts);
        const hh = String(d.getHours()).padStart(2, "0");
        const mm = String(d.getMinutes()).padStart(2, "0");
        const ss = String(d.getSeconds()).padStart(2, "0");
        return `[${hh}:${mm}:${ss}] ${u.name}: ${u.text}`;
      })
      .join("\n");
  }

  // ─ 録画 ──────────────────────────────────────────────────────
  async function toggleRecord(btn) {
    if (mediaRecorder && mediaRecorder.state === "recording") {
      // 停止
      mediaRecorder.stop();
      return;
    }
    if (!callPC) return showNoticeBar("通話中でないと録画できません", 3000);

    // 録画対象ストリームを組み立て（リモート映像 + ローカル音声）
    const tracks = [];
    const rv = document.getElementById("remote-video");
    if (rv && rv.srcObject)
      rv.srcObject.getTracks().forEach((t) => tracks.push(t));
    if (localStream)
      localStream.getAudioTracks().forEach((t) => tracks.push(t));
    if (tracks.length === 0)
      return showNoticeBar("録画できるストリームがありません", 3000);

    const stream = new MediaStream(tracks);
    const mimeType = MediaRecorder.isTypeSupported("video/webm;codecs=vp9,opus")
      ? "video/webm;codecs=vp9,opus"
      : "video/webm";
    recordChunks = [];
    mediaRecorder = new MediaRecorder(stream, { mimeType });

    // ─ Web Speech API で録画と同時に文字赳こし (参加者全員の声を集約) ─
    transcriptUtterances = [];
    transcriptionSessionId =
      "tr_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8);
    // 参加者に「あなたのマイクも認識して送るよ」と依頼
    {
      const startPayload = {
        sessionId: transcriptionSessionId,
        recorderUserId: String(MY_ID),
        recorderName: MY_NAME || "",
      };
      if (ROOM_ID) startPayload.roomId = ROOM_ID;
      else if (callTargetId || TARGET_ID)
        startPayload.toUserId = callTargetId || TARGET_ID;
      socket.emit("transcription_start", startPayload);
    }
    // 録画者自身のマイクも認識
    startSpeechRecognitionForRecording("recorder");

    // 相手に録画開始を通知（相手側の録画ボタンを無効化させる）
    const recTarget = callTargetId || TARGET_ID;
    if (recTarget)
      socket.emit("recording_started", {
        toUserId: recTarget,
        fromUserId: MY_ID,
      });

    // 録画タイマー
    let recSeconds = 0;
    const recTimerInterval = setInterval(() => {
      recSeconds++;
      const h = Math.floor(recSeconds / 3600);
      const m = Math.floor((recSeconds % 3600) / 60);
      const s = recSeconds % 60;
      const timeStr =
        h > 0
          ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
          : `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
      if (btn)
        btn.innerHTML = `<i class="fa-solid fa-stop"></i> <span class="call-record-dot">●</span> ${timeStr}`;
      showNoticeBar(`🔴 録画中 ${timeStr}`, 0);
    }, 1000);

    mediaRecorder.ondataavailable = (e) => {
      if (e.data.size > 0) recordChunks.push(e.data);
    };
    mediaRecorder.onstop = async () => {
      clearInterval(recTimerInterval);
      // 録画と同期して出ていた Speech Recognition も停止
      stopSpeechRecognitionForRecording();
      // 参加者にも認識停止を通知
      {
        const stopPayload = { sessionId: transcriptionSessionId };
        if (ROOM_ID) stopPayload.roomId = ROOM_ID;
        else if (recTarget) stopPayload.toUserId = recTarget;
        socket.emit("transcription_stop", stopPayload);
      }
      // 相手に録画停止を通知（相手側の録画ボタンを再有効化）
      if (recTarget)
        socket.emit("recording_stopped", {
          toUserId: recTarget,
          fromUserId: MY_ID,
        });
      if (btn) {
        btn.classList.remove("ctrl-recording");
        btn.innerHTML = '<i class="fa-solid fa-circle-dot"></i>';
        btn.disabled = false;
      }
      showNoticeBar("🎥 録画を保存中...", 0);
      const blob = new Blob(recordChunks, { type: mimeType });
      recordChunks = [];
      const target =
        (mediaRecorder && mediaRecorder._target) || recTarget || TARGET_ID;
      mediaRecorder = null;
      if (blob.size === 0) {
        hideNoticeBar();
        return;
      }
      if (!target && !ROOM_ID) {
        showNoticeBar("⚠️ 録画の保存先が不明のため保存できませんでした", 3000);
        return;
      }
      const fd = new FormData();
      fd.append("recording", blob, `recording_${Date.now()}.webm`);
      fd.append("duration", recSeconds);
      // Web Speech API で取得した文字赳こしを一緒に送る（空のときもOK）
      // 遅て届く参加者の発言も取りこぼさないよう短いグレースを取る
      await new Promise((r) => setTimeout(r, 800));
      const transcriptText = buildTranscriptText();
      if (transcriptText) {
        fd.append("transcript", transcriptText);
      }
      transcriptUtterances = [];
      transcriptionSessionId = null;
      // roomId がある場合はグループ室宛て。toUserId は送らない（二重保存防止）
      if (ROOM_ID) {
        fd.append("roomId", ROOM_ID);
      } else {
        fd.append("toUserId", target);
      }
      try {
        const res = await fetch("/api/chat/recording", {
          method: "POST",
          body: fd,
        });
        const ct = (res.headers.get("content-type") || "").toLowerCase();
        let data = null;
        if (ct.includes("application/json")) {
          try {
            data = await res.json();
          } catch (parseErr) {
            const txt = await res.text().catch(() => "<no body>");
            console.error(
              "録画アップロード: JSON パースエラー",
              parseErr,
              txt.slice(0, 200),
            );
            showNoticeBar(
              "⚠️ 録画アップロードエラー: サーバーが不正なJSONを返しました",
              5000,
            );
            return;
          }
        } else {
          // 非JSONレスポンス（HTML やログインページなど）
          const txt = await res.text().catch(() => "<no body>");
          console.error(
            "録画アップロード: application/json 以外を返却:",
            res.status,
            ct,
            txt.slice(0, 200),
          );
          showNoticeBar(
            "⚠️ 録画アップロードエラー: サーバーがJSONを返しませんでした（HTML等）",
            5000,
          );
          return;
        }
        if (!res.ok || !data || !data.ok) {
          showNoticeBar(
            "⚠️ 録画の保存に失敗しました: " +
              (data && data.error ? data.error : res.status),
            4000,
          );
          return;
        }
        showNoticeBar("✅ 録画をチャットに保存しました", 3000);
        // Socket.IO の new_message が届かない場合のフォールバック：
        // サーバーから返却されたメッセージをそのまま画面に追加する
        if (data.message) {
          appendMessage(data.message);
          scrollBottom(true);
        }
      } catch (e) {
        showNoticeBar("⚠️ 録画の保存に失敗しました", 3000);
        console.error("録画アップロードエラー:", e);
      }
    };
    mediaRecorder.start(1000); // 1秒ごとにデータを収集
    if (btn) {
      btn.classList.add("ctrl-recording");
      btn.innerHTML =
        '<i class="fa-solid fa-stop"></i> <span class="call-record-dot">●</span> 00:00';
    }
    showNoticeBar("🔴 録画中 00:00", 0);
  }

  // 相手のポインタをキャンバスに描画
  function drawRemotePointer(xRatio, yRatio) {
    const canvas = document.getElementById("remote-pointer-canvas");
    if (!canvas) return;
    const rv = document.getElementById("remote-video");
    if (!rv) return;
    // レターボックス補正：実際のコンテンツ領域に描画
    const content = getVideoContentRect(rv);
    canvas.width = rv.offsetWidth || rv.clientWidth;
    canvas.height = rv.offsetHeight || rv.clientHeight;
    const ctx = canvas.getContext("2d");
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    const cx = content.left + xRatio * content.width;
    const cy = content.top + yRatio * content.height;
    // ポインタ描画
    ctx.strokeStyle = "#ef4444";
    ctx.fillStyle = "rgba(239,68,68,0.2)";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(cx, cy, 14, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    // 十字線
    ctx.strokeStyle = "#ef4444";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(cx - 20, cy);
    ctx.lineTo(cx + 20, cy);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(cx, cy - 20);
    ctx.lineTo(cx, cy + 20);
    ctx.stroke();
  }

  function clearPointerCanvas() {
    const canvas = document.getElementById("remote-pointer-canvas");
    if (!canvas) return;
    canvas.getContext("2d").clearRect(0, 0, canvas.width, canvas.height);
  }

  // ─ 通知バナー（通話オーバーレイ内 or 画面下部） ────────────────
  let _noticeBannerEl = null;
  let _noticeBannerTimer = null;
  function showNoticeBar(html, duration) {
    // 通話オーバーレイが表示中なら内部バナーを使う
    const inner = document.getElementById("call-inner-notice");
    if (inner) {
      inner.innerHTML = html;
      inner.style.display = "flex";
      clearTimeout(_noticeBannerTimer);
      if (duration)
        _noticeBannerTimer = setTimeout(() => hideNoticeBar(), duration);
      return;
    }
    // 通話外のとき：画面下部フローティングバナー
    if (!_noticeBannerEl) {
      _noticeBannerEl = document.createElement("div");
      _noticeBannerEl.id = "call-notice-bar";
      _noticeBannerEl.style.cssText =
        "position:fixed;bottom:80px;left:50%;transform:translateX(-50%);" +
        "background:#1e293b;color:#f1f5f9;padding:10px 18px;border-radius:10px;" +
        "font-size:13px;z-index:700;box-shadow:0 4px 16px rgba(0,0,0,.4);" +
        "display:flex;align-items:center;gap:10px;max-width:480px;";
      document.body.appendChild(_noticeBannerEl);
    }
    _noticeBannerEl.innerHTML = html;
    _noticeBannerEl.style.display = "flex";
    clearTimeout(_noticeBannerTimer);
    if (duration)
      _noticeBannerTimer = setTimeout(() => hideNoticeBar(), duration);
  }
  function hideNoticeBar() {
    const inner = document.getElementById("call-inner-notice");
    if (inner) {
      inner.style.display = "none";
      inner.innerHTML = "";
    }
    if (_noticeBannerEl) _noticeBannerEl.style.display = "none";
  }

  // ─ Socket イベント（通話シグナリング） ──────────────────────────
  socket.on("call_incoming", (data) => {
    // call_initiate → server → call_incoming
    // offer SDP が同梱されているので pendingOffer に保存
    if (!data) return;
    pendingOffer = { fromUserId: data.fromUserId, sdp: data.sdp };
    showIncomingModal(data.fromName || TARGET_NAME || "不明");
    if (window.CallSounds) CallSounds.startIncoming();

    // 着信側も 30秒無視したら自動的に「不在着信」として処理
    clearTimeout(incomingTimer);
    incomingTimer = setTimeout(() => {
      if (!pendingOffer) return; // すでに応答・拒否済み
      const { fromUserId } = pendingOffer;
      pendingOffer = null;
      hideIncomingModal();
      // 発信側に「不在」を通知
      socket.emit("call_missed", { toUserId: fromUserId, fromUserId: MY_ID });
    }, 30000);
  });

  // 発信側がキャンセル（タイムアウト or 手動キャンセル）→ 着信モーダルを閉じる
  socket.on("call_cancelled", () => {
    clearTimeout(incomingTimer);
    incomingTimer = null;
    pendingOffer = null;
    if (window.CallSounds) CallSounds.stopIncoming();
    hideIncomingModal();
    // 不在着信をチャットに表示（着信側）
    const bar = document.getElementById("sc-typing");
    if (bar) {
      bar.textContent = TARGET_NAME + " からの着信がありました（不在着信）";
      setTimeout(() => {
        if (bar) bar.textContent = "";
      }, 6000);
    }
  });

  // 発信側：相手が無視してタイムアウト → 「応答なし」
  socket.on("call_missed", () => {
    clearTimeout(callTimeoutTimer);
    callTimeoutTimer = null;
    // doHangup より先に退避（doHangup 内で callTargetId = null になるため）
    const _missedTarget = callTargetId || TARGET_ID;
    doHangup();
    // 不在着信をDBに保存（受信側タイムアウトによる不在着信）
    if (_missedTarget) {
      fetch("/api/chat/missed-call", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ toUserId: _missedTarget }),
      }).catch(() => {});
    }
    const bar = document.getElementById("sc-typing");
    if (bar) {
      bar.textContent = TARGET_NAME + " は応答しませんでした";
      setTimeout(() => {
        if (bar) bar.textContent = "";
      }, 5000);
    }
  });

  socket.on("call_accepted", async (data) => {
    // 相手が着信を応答した。answer SDP が届く
    clearTimeout(callTimeoutTimer);
    callTimeoutTimer = null; // タイムアウト解除
    if (window.CallSounds) CallSounds.stopDialing(); // 発信音を止める
    callStartTime = Date.now(); // 通話開始時刻を記録
    try {
      if (!callPC) {
        console.warn("[call_accepted] callPC が null");
        return;
      }
      if (!data || !data.sdp) {
        console.warn("[call_accepted] sdp がない", data);
        return;
      }
      console.log("[call_accepted] answer SDP をセット中...");
      await callPC.setRemoteDescription(
        new RTCSessionDescription({
          type: data.type || "answer",
          sdp: data.sdp,
        }),
      );
      // バッファされていた ICE キャンディデートを追加
      for (const c of pendingCandidates) {
        try {
          await callPC.addIceCandidate(new RTCIceCandidate(c));
        } catch (_) {}
      }
      pendingCandidates = [];
      console.log(
        "[call_accepted] setRemoteDescription 完了。ICE ネゴシエーション開始...",
      );
      // connectionstatechange で '通話中' に変わる
    } catch (e) {
      console.error("call_accepted error", e);
    }
  });

  socket.on("call_rejected", () => {
    clearTimeout(callTimeoutTimer);
    callTimeoutTimer = null;
    if (window.CallSounds) {
      CallSounds.stopDialing();
      CallSounds.playReject();
    }
    doHangup();
    const n = TARGET_NAME || "相手";
    const bar = document.getElementById("sc-typing");
    if (bar) {
      bar.textContent = n + " が通話を拒否しました";
      setTimeout(() => {
        if (bar) bar.textContent = "";
      }, 4000);
    }
  });

  socket.on("webrtc-candidate", async (data) => {
    try {
      if (!data || !data.candidate) return;
      // callPC がない、または remoteDescription がまだ設定されていない場合はバッファに積む
      if (!callPC || !callPC.remoteDescription) {
        pendingCandidates.push(data.candidate);
        return;
      }
      await callPC.addIceCandidate(new RTCIceCandidate(data.candidate));
    } catch (e) {
      /* ignore benign candidate errors */
    }
  });

  socket.on("call_ended", () => {
    doHangup(true);
  }); // silent=true: 音なし・再送なし

  // ICE Restart: 相手から再発信 offer が届いた場合に answer を返す
  socket.on("webrtc-offer-restart", async (data) => {
    if (!data || !data.sdp || !callPC) return;
    try {
      showCallOverlay("再接続中...");
      await callPC.setRemoteDescription(
        new RTCSessionDescription({
          type: data.type || "offer",
          sdp: data.sdp,
        }),
      );
      const answer = await callPC.createAnswer();
      await callPC.setLocalDescription(answer);
      socket.emit("call_accept", {
        toUserId: data.fromUserId,
        fromUserId: MY_ID,
        sdp: answer.sdp,
        type: answer.type,
      });
      console.log("[WebRTC] ICE Restart: answer 送信完了");
    } catch (e) {
      console.error("[WebRTC] ICE restart answer 失敗", e);
    }
  });

  socket.on("screen_share_started", (data) => {
    if (data) remoteScreenInfo = data; // 相手の画面情報を保存
    const sl = document.getElementById("call-status-label");
    if (sl) sl.textContent = "相手が画面共有中";
    // 受信側: パネルを自動拡大して見やすく
    const box = document.getElementById("call-box");
    if (box) box.classList.add("call-screen-sharing");
    if (
      box &&
      !box.classList.contains("call-fullscreen") &&
      !document.fullscreenElement
    ) {
      autoFullscreenForScreenShare = true;
      _toggleCSSFullscreen(box, document.getElementById("fullscreen-icon"));
    }
  });
  socket.on("screen_share_stopped", (data) => {
    const sl = document.getElementById("call-status-label");
    if (sl) sl.textContent = "通話中";
    // 受信側: 自動拡大を解除
    const box = document.getElementById("call-box");
    if (box) box.classList.remove("call-screen-sharing");
    if (autoFullscreenForScreenShare) {
      autoFullscreenForScreenShare = false;
      if (box && box.classList.contains("call-fullscreen")) {
        _toggleCSSFullscreen(box, document.getElementById("fullscreen-icon"));
      } else if (document.fullscreenElement) {
        document.exitFullscreen().catch(() => {});
      }
    }
  });

  // ─ エージェント接続/切断通知 ────────────────────────────────
  socket.on("agent_ready", (data) => {
    const ind = document.getElementById("agent-indicator");
    if (ind) {
      ind.style.display = "";
      ind.title = `遠隔操作エージェント接続中 (${data.platform || ""} ${data.screenW || ""}x${data.screenH || ""})`;
    }
    const btn = document.getElementById("ctrl-remote");
    if (btn)
      btn.title = "遠隔操作リクエスト（エージェント接続済み・OS操作可能）";
    showNoticeBar(
      "🖥 遠隔操作エージェントが接続されました。OS全体の操作が可能です。",
      4000,
    );
  });
  socket.on("agent_disconnected", () => {
    const ind = document.getElementById("agent-indicator");
    if (ind) ind.style.display = "none";
    const btn = document.getElementById("ctrl-remote");
    if (btn) btn.title = "遠隔操作リクエスト";
  });

  socket.on("remote_control_request", (data) => {
    if (!data) return;
    const fromUserId = data.fromUserId || "";
    const fromName = data.fromName || "相手";
    // 入力欄を破壊しないよう専用バナーに表示
    showNoticeBar(
      "<span>" +
        fromName +
        " が遠隔操作（ポインタ共有）を求めています</span>" +
        "<button onclick=\"window._chat_webrtc._grantRemote('" +
        fromUserId +
        "',true)\"" +
        ' style="padding:3px 10px;background:#22c55e;color:#fff;border:none;border-radius:5px;cursor:pointer;white-space:nowrap">許可</button>' +
        "<button onclick=\"window._chat_webrtc._grantRemote('" +
        fromUserId +
        "',false)\"" +
        ' style="padding:3px 10px;background:#ef4444;color:#fff;border:none;border-radius:5px;cursor:pointer;white-space:nowrap">拒否</button>',
    );
  });

  socket.on("remote_control_grant", (data) => {
    if (!data) return;
    hideNoticeBar();
    if (data.granted) {
      showNoticeBar(
        "✅ 遠隔操作が許可されました。映像上でマウスを動かしてください。",
        4000,
      );
      startRemoteControl();
    } else {
      showNoticeBar("❌ 遠隔操作リクエストが拒否されました", 3000);
    }
  });

  socket.on("remote_pointer", (data) => {
    if (!data) return;
    drawRemotePointer(data.x, data.y);
  });

  // ─ リモート操作受信（操作される側） ─────────────────────────────

  // 正規化座標(0-1) → ビューポート座標に変換
  // screenInfoがある場合（フルデスクトップ共有）はウィンドウオフセットを考慮
  function normToViewport(x, y, si) {
    if (si && si.screenW && si.viewportW) {
      // フルスクリーン共有: スクリーン座標→ビューポート座標
      const absX = x * si.screenW;
      const absY = y * si.screenH;
      return {
        vx: absX - (si.windowX || 0),
        vy: absY - (si.windowY || 0),
      };
    }
    // タブ共有 or 情報なし: そのままビューポート倍率
    return { vx: x * window.innerWidth, vy: y * window.innerHeight };
  }

  // クリック：座標からDOM要素を特定してクリック実行
  socket.on("remote_click", (data) => {
    if (!data) return;
    const { vx, vy } = normToViewport(data.x, data.y, data.screenInfo);
    const el = document.elementFromPoint(vx, vy);
    if (!el) return;
    el.focus();
    ["mousedown", "mouseup", "click"].forEach((type) => {
      el.dispatchEvent(
        new MouseEvent(type, {
          bubbles: true,
          cancelable: true,
          clientX: vx,
          clientY: vy,
          button: data.button || 0,
        }),
      );
    });
    if (el.tagName === "A" && el.href) {
      try {
        el.click();
      } catch (e) {}
    }
    if (
      el.tagName === "INPUT" ||
      el.tagName === "TEXTAREA" ||
      el.tagName === "SELECT"
    )
      el.focus();
  });

  // ダブルクリック
  socket.on("remote_dblclick", (data) => {
    if (!data) return;
    const { vx, vy } = normToViewport(data.x, data.y, data.screenInfo);
    const el = document.elementFromPoint(vx, vy);
    if (!el) return;
    el.dispatchEvent(
      new MouseEvent("dblclick", {
        bubbles: true,
        cancelable: true,
        clientX: vx,
        clientY: vy,
      }),
    );
  });

  // キーボード：アクティブ要素に送信 + テキスト入力も反映
  socket.on("remote_key", (data) => {
    if (!data) return;
    const el = document.activeElement || document.body;
    const opts = {
      key: data.key,
      code: data.code,
      shiftKey: !!data.shiftKey,
      ctrlKey: !!data.ctrlKey,
      altKey: !!data.altKey,
      metaKey: !!data.metaKey,
      bubbles: true,
      cancelable: true,
    };
    el.dispatchEvent(new KeyboardEvent(data.type, opts));

    if (
      data.type === "keydown" &&
      (el.tagName === "INPUT" || el.tagName === "TEXTAREA")
    ) {
      if (data.key === "Backspace") {
        const s = el.selectionStart || 0,
          e2 = el.selectionEnd || s;
        if (s === e2 && s > 0) {
          el.value = el.value.slice(0, s - 1) + el.value.slice(s);
          el.setSelectionRange(s - 1, s - 1);
        } else if (s !== e2) {
          el.value = el.value.slice(0, s) + el.value.slice(e2);
          el.setSelectionRange(s, s);
        }
        el.dispatchEvent(new Event("input", { bubbles: true }));
      } else if (data.key === "Delete") {
        const s = el.selectionStart || 0,
          e2 = el.selectionEnd || s;
        if (s === e2 && s < el.value.length) {
          el.value = el.value.slice(0, s) + el.value.slice(s + 1);
          el.setSelectionRange(s, s);
        }
        el.dispatchEvent(new Event("input", { bubbles: true }));
      } else if (data.key === "Enter") {
        if (el.tagName === "TEXTAREA") {
          const s = el.selectionStart || 0;
          el.value =
            el.value.slice(0, s) + "\n" + el.value.slice(el.selectionEnd || s);
          el.setSelectionRange(s + 1, s + 1);
          el.dispatchEvent(new Event("input", { bubbles: true }));
        } else {
          el.form && el.form.requestSubmit && el.form.requestSubmit();
        }
      } else if (
        data.key.length === 1 &&
        !data.ctrlKey &&
        !data.altKey &&
        !data.metaKey
      ) {
        const s = el.selectionStart || 0,
          e2 = el.selectionEnd || s;
        const ch = data.shiftKey ? data.key.toUpperCase() : data.key;
        el.value = el.value.slice(0, s) + ch + el.value.slice(e2);
        el.setSelectionRange(s + 1, s + 1);
        el.dispatchEvent(new Event("input", { bubbles: true }));
      }
    }
  });

  // スクロール
  socket.on("remote_scroll", (data) => {
    if (!data) return;
    window.scrollBy({
      left: data.deltaX || 0,
      top: data.deltaY || 0,
      behavior: "auto",
    });
  });

  // 相手が録画開始 → こちらの録画ボタンを無効化
  socket.on("recording_started", (data) => {
    const recBtn = document.getElementById("ctrl-record");
    if (recBtn) {
      recBtn.disabled = true;
      recBtn.title = "相手が録画中です";
      recBtn.style.opacity = "0.4";
    }
    const badge = document.getElementById("call-remote-rec-badge");
    if (badge) badge.style.display = "block";
    showNoticeBar("🔴 相手が録画中です", 0);
  });

  // 相手が録画停止 → こちらの録画ボタンを再有効化
  socket.on("recording_stopped", (data) => {
    const recBtn = document.getElementById("ctrl-record");
    if (recBtn) {
      recBtn.disabled = false;
      recBtn.title = "録画";
      recBtn.style.opacity = "";
    }
    const badge = document.getElementById("call-remote-rec-badge");
    if (badge) badge.style.display = "none";
    hideNoticeBar();
  });

  // ── AI議事録：他の参加者からの「文字起こし協力依頼」 ──
  // 録画者から受け取る：自分のマイクを認識して結果をその録画者に送る
  socket.on("transcription_start", (data) => {
    if (!data || !data.recorderUserId) return;
    // 録画者自身は participant モードに入らない
    if (String(data.recorderUserId) === String(MY_ID)) return;
    transcriptionSessionId = data.sessionId || null;
    transcriptionRecorderId = String(data.recorderUserId);
    startSpeechRecognitionForRecording("participant", transcriptionRecorderId);
  });
  // 録画者側：参加者からの発話結果を受信して蓄積
  socket.on("transcription_utterance", (data) => {
    if (!data || !data.fromUserId) return;
    // セッションIDが一致するもののみ採用（古いセッションの遅延配送を防ぐ）
    if (
      transcriptionSessionId &&
      data.sessionId &&
      data.sessionId !== transcriptionSessionId
    )
      return;
    transcriptUtterances.push({
      ts: Number(data.ts) || Date.now(),
      userId: String(data.fromUserId),
      name: data.fromName || "参加者",
      text: String(data.text || ""),
    });
  });
  // 参加者側：録画者から停止指示を受け取って認識を止める
  socket.on("transcription_stop", (data) => {
    // 録画者自身は無視（自分は mediaRecorder.onstop 内で停止済み）
    if (transcriptionRecorderId == null) return;
    if (
      data &&
      data.sessionId &&
      transcriptionSessionId &&
      data.sessionId !== transcriptionSessionId
    )
      return;
    stopSpeechRecognitionForRecording();
    transcriptionRecorderId = null;
    transcriptionSessionId = null;
  });

  // 相手のマイクミュー状態を表示
  socket.on("call_mic_mute", (data) => {
    const el = document.getElementById("call-remote-mute-badge");
    if (el) el.style.display = data.muted ? "block" : "none";
  });

  // ── グループ通話 着信バナー ──────────────────────────────────────
  socket.on("group_call_incoming", ({ roomId, roomName, userName, excludeUserIds }) => {
    // チャット画面を開いている間は、どのルームを表示中でも必ず通知する
    // （以前は現在表示中のルームと一致する場合のみ通知しており、
    //   別のチャットを見ている間は着信に気づけないという不具合があった）
    // スケジュールで「辞退」回答済みのユーザーには通知しない
    if (
      Array.isArray(excludeUserIds) &&
      excludeUserIds.map(String).includes(String(MY_ID))
    )
      return;
    showGroupCallBanner(userName, roomId, roomName);
  });

  function showGroupCallBanner(callerName, roomId, roomName) {
    const _esc = (s) =>
      String(s || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
    // 既存バナーを削除
    dismissGroupCallBanner();
    // 着信音（他ページの call-listener.js と同様、ずっと見逃さないよう鳴らす）
    if (window.CallSounds) CallSounds.startIncoming();
    const banner = document.createElement("div");
    banner.id = "group-call-banner";
    banner.style.cssText =
      "position:fixed;top:16px;right:16px;z-index:9999;background:#1e293b;color:#f1f5f9;" +
      "border:1px solid rgba(99,102,241,.5);border-radius:12px;padding:14px 18px;min-width:260px;" +
      "box-shadow:0 8px 32px rgba(0,0,0,.4);display:flex;flex-direction:column;gap:10px;" +
      "animation:gc-banner-in .25s ease";
    banner.innerHTML =
      "<style>@keyframes gc-banner-in{from{opacity:0;transform:translateY(-12px)}to{opacity:1;transform:none}}</style>" +
      '<div style="display:flex;align-items:center;gap:10px">' +
      '<span style="font-size:1.3rem">📹</span>' +
      '<div><div style="font-size:.85rem;font-weight:700">' +
      _esc(callerName) +
      " がグループ通話を開始しました</div>" +
      '<div style="font-size:.73rem;color:#94a3b8">' +
      (roomName ? _esc(roomName) + " ・ " : "") +
      "参加しますか？</div></div></div>" +
      '<div style="display:flex;gap:8px">' +
      "<button onclick=\"chatApp.joinGroupCall('" +
      String(roomId) +
      "','" +
      _esc(roomName || "").replace(/'/g, "\\'") +
      "')\" " +
      'style="flex:1;padding:7px;background:#6366f1;color:#fff;border:none;border-radius:8px;cursor:pointer;font-weight:600">参加する</button>' +
      '<button onclick="chatApp.dismissGroupCallBanner()" ' +
      'style="flex:0 0 auto;padding:7px 12px;background:rgba(255,255,255,.08);color:#94a3b8;border:none;border-radius:8px;cursor:pointer">×</button>' +
      "</div>";
    document.body.appendChild(banner);
    // 30秒で自動消去
    banner._gcBannerTimer = setTimeout(dismissGroupCallBanner, 30000);
  }

  function dismissGroupCallBanner() {
    if (window.CallSounds) CallSounds.stopIncoming();
    const b = document.getElementById("group-call-banner");
    if (b) {
      clearTimeout(b._gcBannerTimer);
      b.remove();
    }
  }

  // ─ 公開API（HTMLのonclick / _chat_webrtc 経由） ──────────────
  // ─ フルスクリーン切り替え ──────────────────────────────────────
  function toggleFullscreen() {
    const box = document.getElementById("call-box");
    const icon = document.getElementById("fullscreen-icon");
    if (!box) return;

    // ネイティブ Fullscreen API を優先（より完全な全画面）
    const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
    if (!fsEl) {
      // 全画面に入る
      const req = box.requestFullscreen || box.webkitRequestFullscreen;
      if (req) {
        req.call(box).catch(() => _toggleCSSFullscreen(box, icon));
      } else {
        _toggleCSSFullscreen(box, icon);
      }
    } else {
      // 全画面を抜ける
      const exit = document.exitFullscreen || document.webkitExitFullscreen;
      if (exit) exit.call(document);
    }
  }

  function _toggleCSSFullscreen(box, icon) {
    // Fullscreen API が使えないブラウザ向け CSS フォールバック
    const isFull = box.classList.toggle("call-fullscreen");
    if (icon)
      icon.className = isFull ? "fa-solid fa-compress" : "fa-solid fa-expand";
  }

  // ネイティブ Fullscreen 変化を CSS アイコンに反映
  document.addEventListener("fullscreenchange", _onFsChange);
  document.addEventListener("webkitfullscreenchange", _onFsChange);
  function _onFsChange() {
    const icon = document.getElementById("fullscreen-icon");
    const inFs = !!(
      document.fullscreenElement || document.webkitFullscreenElement
    );
    if (icon)
      icon.className = inFs ? "fa-solid fa-compress" : "fa-solid fa-expand";
  }

  // 映像エリアをダブルクリックしても全画面切り替え
  document.addEventListener("dblclick", (e) => {
    if (e.target.closest("#call-videos")) toggleFullscreen();
  });

  // ─ 通話パネル ドラッグ対応 ─────────────────────────────────
  (function initCallDraggable() {
    const el = document.getElementById("call-overlay");
    const handle = document.getElementById("call-drag-handle");
    if (!el || !handle) return;
    let dragging = false,
      startX,
      startY,
      startRight,
      startBottom;

    handle.addEventListener("mousedown", (e) => {
      if (e.target.closest("button")) return; // ボタンクリック時は無視
      dragging = true;
      startX = e.clientX;
      startY = e.clientY;
      // 現在位置を right/bottom の数値として取得
      const rect = el.getBoundingClientRect();
      startRight = window.innerWidth - rect.right;
      startBottom = window.innerHeight - rect.bottom;
      el.style.right = startRight + "px";
      el.style.bottom = startBottom + "px";
      el.style.left = "auto";
      el.style.top = "auto";
      e.preventDefault();
    });
    document.addEventListener("mousemove", (e) => {
      if (!dragging) return;
      const dr = startRight - (e.clientX - startX);
      const db = startBottom + (e.clientY - startY);
      el.style.right = Math.max(0, dr) + "px";
      el.style.bottom = Math.max(0, db) + "px";
    });
    document.addEventListener("mouseup", () => {
      dragging = false;
    });
  })();

  window._chat_webrtc = {
    hangupCall: doHangup,
    toggleMic,
    toggleCam,
    shareScreen: () => {
      if (screenStream) {
        stopScreenShare();
      } else {
        doShareScreen();
      }
    },
    requestRemote,
    stopRemote,
    acceptCall,
    rejectCall,
    toggleRecord,
    toggleFullscreen,
    minimizeCall,
    expandCall,
    _grantRemote: (fromUserId, granted) => {
      hideNoticeBar();
      socket.emit("remote_control_grant", {
        toUserId: fromUserId,
        fromUserId: MY_ID,
        granted,
      });
      if (granted) {
        // 許可した側に「エージェント起動が必要」を大きく表示
        const serverUrl = location.origin;
        const uid = MY_ID;
        const modal = document.getElementById("agent-setup-modal");
        const cmdEl = document.getElementById("agent-cmd-text");
        if (modal && cmdEl) {
          cmdEl.textContent = `node remote-agent.js ${uid} ${serverUrl}`;
          modal.style.display = "flex";
        }
      }
    },
  };

  // ─ ヘッダーボタン の紐付け ────────────────────────────────────
  function wireCallButtons() {
    const callBtn = document.getElementById("call-btn");
    const screenBtn = document.getElementById("screen-btn");
    const remoteBtn = document.getElementById("remote-btn");
    if (callBtn && !callBtn._wired) {
      callBtn._wired = true;
      callBtn.addEventListener("click", () => {
        if (!TARGET_ID) return;
        if (callPC) {
          doHangup();
        } else {
          doStartCall(TARGET_ID);
        }
      });
    }
    if (screenBtn && !screenBtn._wired) {
      screenBtn._wired = true;
      screenBtn.addEventListener("click", () => {
        if (screenStream) {
          stopScreenShare();
        } else {
          doShareScreen();
        }
      });
    }
    if (remoteBtn && !remoteBtn._wired) {
      remoteBtn._wired = true;
      remoteBtn.addEventListener("click", requestRemote);
    }
  }
  wireCallButtons();

  // ── AI議事録モーダル ──────────────────────────────────────
  (function injectCallSummaryModal() {
    const style = document.createElement("style");
    style.textContent = `
#csm-overlay{position:fixed;inset:0;background:rgba(0,0,0,.55);z-index:9000;display:flex;align-items:center;justify-content:center;}
#csm-panel{background:#1e293b;color:#e2e8f0;border-radius:12px;width:92vw;max-width:980px;max-height:90vh;display:flex;flex-direction:column;box-shadow:0 20px 60px rgba(0,0,0,.7);overflow:hidden;}
#csm-header{display:flex;align-items:center;justify-content:space-between;padding:14px 20px;background:#0f172a;border-bottom:1px solid #334155;flex-shrink:0;}
#csm-header h3{margin:0;font-size:16px;font-weight:700;color:#f1f5f9;}
#csm-header-close{background:none;border:none;color:#94a3b8;font-size:22px;cursor:pointer;line-height:1;padding:0 4px;}
#csm-header-close:hover{color:#f1f5f9;}
#csm-body{display:flex;gap:0;flex:1;overflow:hidden;}
#csm-left,#csm-right{flex:1;display:flex;flex-direction:column;padding:16px;overflow:hidden;}
#csm-left{border-right:1px solid #334155;}
#csm-col-title{font-size:13px;font-weight:600;color:#94a3b8;text-transform:uppercase;letter-spacing:.05em;margin-bottom:8px;}
#csm-transcript{flex:1;resize:none;background:#0f172a;color:#e2e8f0;border:1px solid #334155;border-radius:6px;padding:10px;font-size:13px;line-height:1.6;outline:none;font-family:inherit;}
#csm-transcript:focus{border-color:#3b82f6;}
#csm-right{overflow-y:auto;}
.csm-section{margin-bottom:12px;}
.csm-section label{font-size:12px;font-weight:600;color:#7dd3fc;display:block;margin-bottom:4px;}
.csm-section textarea{width:100%;resize:vertical;background:#0f172a;color:#e2e8f0;border:1px solid #334155;border-radius:6px;padding:8px;font-size:13px;line-height:1.6;outline:none;font-family:inherit;box-sizing:border-box;min-height:60px;}
.csm-section textarea:focus{border-color:#3b82f6;}
#csm-actions{display:flex;gap:8px;padding:12px 20px;background:#0f172a;border-top:1px solid #334155;flex-shrink:0;flex-wrap:wrap;align-items:center;}
.csm-btn{padding:7px 14px;border-radius:6px;border:none;cursor:pointer;font-size:13px;font-weight:600;transition:background .15s;}
.csm-btn-primary{background:#3b82f6;color:#fff;}
.csm-btn-primary:hover{background:#2563eb;}
.csm-btn-secondary{background:#334155;color:#e2e8f0;}
.csm-btn-secondary:hover{background:#475569;}
.csm-btn-success{background:#16a34a;color:#fff;}
.csm-btn-success:hover{background:#15803d;}
.csm-btn:disabled{opacity:.5;cursor:not-allowed;}
#csm-status-bar{font-size:12px;color:#94a3b8;margin-left:auto;}
#csm-status-bar.error{color:#f87171;}
#csm-status-bar.ok{color:#4ade80;}
.sc-att-ai-btn{margin-left:8px;padding:4px 10px;background:#1d4ed8;color:#fff;border:none;border-radius:5px;cursor:pointer;font-size:12px;font-weight:600;}
.sc-att-ai-btn:hover{background:#2563eb;}
@media(max-width:640px){#csm-body{flex-direction:column;}#csm-left{border-right:none;border-bottom:1px solid #334155;max-height:35vh;}}
`;
    document.head.appendChild(style);

    const div = document.createElement("div");
    div.id = "csm-overlay";
    div.style.display = "none";
    div.innerHTML = `
<div id="csm-panel">
  <div id="csm-header">
    <h3>📋 AI議事録</h3>
    <button id="csm-header-close" onclick="chatApp.closeCallSummaryModal()">✕</button>
  </div>
  <div id="csm-body">
    <div id="csm-left">
      <div id="csm-col-title">文字起こし</div>
      <textarea id="csm-transcript" placeholder="録画中にブラウザの音声認識で自動取得された文字起こしがここに表示されます。\n空の場合は直接入力や貼り付けも可能です。修正して「保存」を押すとDBに反映されます。"></textarea>
    </div>
    <div id="csm-right">
      <div id="csm-col-title">AI要約</div>
      <div class="csm-section"><label>■ 会議概要</label><textarea id="csm-overview" rows="3"></textarea></div>
      <div class="csm-section"><label>■ 決定事項</label><textarea id="csm-decisions" rows="3" placeholder="1行1件で入力"></textarea></div>
      <div class="csm-section"><label>■ TODO</label><textarea id="csm-todos" rows="3" placeholder="1行1件で入力"></textarea></div>
      <div class="csm-section"><label>■ 課題</label><textarea id="csm-issues" rows="3" placeholder="1行1件で入力"></textarea></div>
      <div class="csm-section"><label>■ 次回対応事項</label><textarea id="csm-next-actions" rows="3" placeholder="1行1件で入力"></textarea></div>
    </div>
  </div>
  <div id="csm-actions">
    <button class="csm-btn csm-btn-primary" id="csm-summarize-btn" onclick="chatApp.generateCallSummary()">✨ AI要約生成</button>
    <button class="csm-btn csm-btn-success" onclick="chatApp.saveCallSummary()">💾 保存</button>
    <button class="csm-btn csm-btn-secondary" onclick="chatApp.copyCallSummary()">📋 コピー</button>
    <span id="csm-status-bar"></span>
  </div>
</div>`;
    document.body.appendChild(div);
    div.addEventListener("click", (e) => {
      if (e.target === div) chatApp.closeCallSummaryModal();
    });
  })();

  let _csmMsgId = null;

  function openCallSummaryModal(msgId) {
    _csmMsgId = msgId;
    const overlay = document.getElementById("csm-overlay");
    if (!overlay) return;
    // フィールドクリア
    [
      "csm-transcript",
      "csm-overview",
      "csm-decisions",
      "csm-todos",
      "csm-issues",
      "csm-next-actions",
    ].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.value = "";
    });
    setCsmStatus("", "");
    overlay.style.display = "flex";
    // 既存データ読み込み
    fetch("/api/chat/recording/" + msgId + "/summary")
      .then((r) => r.json())
      .then((data) => {
        if (data.summary) {
          const s = data.summary;
          if (s.transcript) setEl("csm-transcript", s.transcript);
          if (s.summary) {
            const sm = s.summary;
            setEl("csm-overview", sm.overview || "");
            setEl("csm-decisions", (sm.decisions || []).join("\n"));
            setEl("csm-todos", (sm.todos || []).join("\n"));
            setEl("csm-issues", (sm.issues || []).join("\n"));
            setEl("csm-next-actions", (sm.nextActions || []).join("\n"));
          }
          if (s.status === "error")
            setCsmStatus("エラー: " + (s.errorMessage || ""), "error");
          else if (s.status === "done") setCsmStatus("保存済み", "ok");
        }
      })
      .catch(() => {});
  }

  function setEl(id, val) {
    const el = document.getElementById(id);
    if (el) el.value = val;
  }

  function setCsmStatus(text, cls) {
    const el = document.getElementById("csm-status-bar");
    if (!el) return;
    el.textContent = text;
    el.className = cls || "";
  }

  function setCsmBusy(busy) {
    ["csm-summarize-btn"].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.disabled = busy;
    });
  }

  function closeCallSummaryModal() {
    const overlay = document.getElementById("csm-overlay");
    if (overlay) overlay.style.display = "none";
    _csmMsgId = null;
  }

  async function startCallTranscription() {
    if (!_csmMsgId) return;
    setCsmBusy(true);
    setCsmStatus("文字起こし中...", "");
    try {
      const r = await fetch(
        "/api/chat/recording/" + _csmMsgId + "/transcribe",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
        },
      );
      const data = await r.json();
      if (!r.ok) {
        setCsmStatus("エラー: " + (data.error || r.status), "error");
      } else {
        setEl("csm-transcript", data.transcript || "");
        setCsmStatus("文字起こし完了", "ok");
      }
    } catch (e) {
      setCsmStatus("エラー: " + e.message, "error");
    } finally {
      setCsmBusy(false);
    }
  }

  async function generateCallSummary() {
    if (!_csmMsgId) return;
    const transcript =
      (document.getElementById("csm-transcript") || {}).value || "";
    if (!transcript.trim()) {
      setCsmStatus("文字起こしテキストを入力してください", "error");
      return;
    }
    setCsmBusy(true);
    setCsmStatus("AI要約生成中...", "");
    try {
      const r = await fetch("/api/chat/recording/" + _csmMsgId + "/summarize", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ transcript }),
      });
      const data = await r.json();
      if (!r.ok) {
        setCsmStatus("エラー: " + (data.error || r.status), "error");
      } else {
        const sm = data.summary || {};
        setEl("csm-overview", sm.overview || "");
        setEl("csm-decisions", (sm.decisions || []).join("\n"));
        setEl("csm-todos", (sm.todos || []).join("\n"));
        setEl("csm-issues", (sm.issues || []).join("\n"));
        setEl("csm-next-actions", (sm.nextActions || []).join("\n"));
        setCsmStatus("AI要約完了", "ok");
      }
    } catch (e) {
      setCsmStatus("エラー: " + e.message, "error");
    } finally {
      setCsmBusy(false);
    }
  }

  async function saveCallSummary() {
    if (!_csmMsgId) return;
    const transcript =
      (document.getElementById("csm-transcript") || {}).value || "";
    const summary = {
      overview: (document.getElementById("csm-overview") || {}).value || "",
      decisions: ((document.getElementById("csm-decisions") || {}).value || "")
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean),
      todos: ((document.getElementById("csm-todos") || {}).value || "")
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean),
      issues: ((document.getElementById("csm-issues") || {}).value || "")
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean),
      nextActions: (
        (document.getElementById("csm-next-actions") || {}).value || ""
      )
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean),
    };
    setCsmStatus("保存中...", "");
    try {
      const r = await fetch("/api/chat/recording/" + _csmMsgId + "/summary", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ transcript, summary }),
      });
      const data = await r.json();
      if (!r.ok) setCsmStatus("エラー: " + (data.error || r.status), "error");
      else setCsmStatus("保存しました ✓", "ok");
    } catch (e) {
      setCsmStatus("エラー: " + e.message, "error");
    }
  }

  function copyCallSummary() {
    const overview =
      (document.getElementById("csm-overview") || {}).value || "";
    const decisions =
      (document.getElementById("csm-decisions") || {}).value || "";
    const todos = (document.getElementById("csm-todos") || {}).value || "";
    const issues = (document.getElementById("csm-issues") || {}).value || "";
    const nextActions =
      (document.getElementById("csm-next-actions") || {}).value || "";
    const text = [
      overview && "■ 会議概要\n" + overview,
      decisions &&
        "■ 決定事項\n" +
          decisions
            .split("\n")
            .filter(Boolean)
            .map((s) => "・" + s)
            .join("\n"),
      todos &&
        "■ TODO\n" +
          todos
            .split("\n")
            .filter(Boolean)
            .map((s) => "・" + s)
            .join("\n"),
      issues &&
        "■ 課題\n" +
          issues
            .split("\n")
            .filter(Boolean)
            .map((s) => "・" + s)
            .join("\n"),
      nextActions &&
        "■ 次回対応事項\n" +
          nextActions
            .split("\n")
            .filter(Boolean)
            .map((s) => "・" + s)
            .join("\n"),
    ]
      .filter(Boolean)
      .join("\n\n");
    if (!text) {
      setCsmStatus("コピーする内容がありません", "error");
      return;
    }
    navigator.clipboard
      .writeText(text)
      .then(() => setCsmStatus("クリップボードにコピーしました ✓", "ok"))
      .catch(() => setCsmStatus("コピーに失敗しました", "error"));
  }

  // ── プロフィールポップオーバー（アバタークリック時） ─────────────
  let profilePopoverEl = null;
  let profilePopoverReqSeq = 0;

  function closeProfilePopover() {
    if (profilePopoverEl) {
      profilePopoverEl.remove();
      profilePopoverEl = null;
    }
    document.removeEventListener("click", onDocClickClosePopover, true);
    window.removeEventListener("scroll", closeProfilePopover, true);
  }

  function onDocClickClosePopover(e) {
    if (profilePopoverEl && !profilePopoverEl.contains(e.target)) {
      closeProfilePopover();
    }
  }

  function showProfilePopover(evt, userId) {
    if (evt) {
      evt.preventDefault();
      evt.stopPropagation();
    }
    closeProfilePopover();
    if (!userId) return;

    const mySeq = ++profilePopoverReqSeq;
    const x = evt ? evt.clientX : window.innerWidth / 2;
    const y = evt ? evt.clientY : window.innerHeight / 2;

    const pop = document.createElement("div");
    pop.className = "sc-profile-pop";
    pop.innerHTML =
      '<div class="sc-profile-pop-loading">読み込み中...</div>';
    document.body.appendChild(pop);
    positionPopover(pop, x, y);
    profilePopoverEl = pop;
    setTimeout(() => {
      document.addEventListener("click", onDocClickClosePopover, true);
      window.addEventListener("scroll", closeProfilePopover, true);
    }, 0);

    fetch("/chat/api/profile/" + encodeURIComponent(userId))
      .then((r) => r.json())
      .then((d) => {
        if (mySeq !== profilePopoverReqSeq || !profilePopoverEl) return;
        if (!d.ok) {
          pop.innerHTML =
            '<div class="sc-profile-pop-err">' +
            esc(d.error || "読み込みに失敗しました") +
            "</div>";
          return;
        }
        const statusLabel =
          { online: "オンライン", break: "休憩中", offline: "オフライン" }[
            d.status || "offline"
          ] || "オフライン";
        const statusCls =
          { online: "pip-online", break: "pip-break", offline: "pip-offline" }[
            d.status || "offline"
          ] || "pip-offline";
        pop.innerHTML =
          '<div class="sc-profile-pop-hd">' +
          '<div class="sc-profile-pop-av">' +
          avatarHtml(d.name, d.photo) +
          "</div>" +
          '<div class="sc-profile-pop-id">' +
          '<div class="sc-profile-pop-name">' +
          esc(d.name || "") +
          "</div>" +
          '<div class="sc-profile-pop-status"><span class="sc-btn-pip ' +
          statusCls +
          '"></span>' +
          statusLabel +
          "</div>" +
          "</div></div>" +
          '<div class="sc-profile-pop-body">' +
          (d.department
            ? '<div class="sc-profile-pop-row"><i class="fa-solid fa-building"></i>' +
              esc(d.department) +
              (d.position ? " · " + esc(d.position) : "") +
              "</div>"
            : "") +
          (d.email
            ? '<div class="sc-profile-pop-row"><i class="fa-solid fa-envelope"></i>' +
              esc(d.email) +
              "</div>"
            : "") +
          "</div>" +
          (String(userId) !== String(MY_ID)
            ? '<div class="sc-profile-pop-actions"><a class="sc-profile-pop-btn" href="/chat/dm/' +
              esc(String(userId)) +
              '"><i class="fa-solid fa-comment"></i> メッセージを送る</a></div>'
            : "");
        // 位置が内容確定後にはみ出していないか再調整
        positionPopover(pop, x, y);
      })
      .catch(() => {
        if (mySeq === profilePopoverReqSeq && profilePopoverEl) {
          pop.innerHTML =
            '<div class="sc-profile-pop-err">読み込みに失敗しました</div>';
        }
      });
  }

  function positionPopover(pop, x, y) {
    const margin = 8;
    const rect = pop.getBoundingClientRect();
    let left = x + 12;
    let top = y + 12;
    if (left + rect.width + margin > window.innerWidth) {
      left = x - rect.width - 12;
    }
    if (top + rect.height + margin > window.innerHeight) {
      top = y - rect.height - 12;
    }
    left = Math.max(margin, left);
    top = Math.max(margin, top);
    pop.style.left = left + "px";
    pop.style.top = top + "px";
  }

  // ── 公開 API ──────────────────────────────────────────────
  window.chatApp = {
    send,
    showProfilePopover,
    onInput,
    startReply,
    cancelReply,
    startEdit,
    deleteMsg,
    sendToGithub,
    toggleReact,
    toggleStampReact,
    pickEmoji,
    switchEmojiTab,
    toggleInputEmoji,
    handleFileSelect,
    handleDrop,
    removeFile,
    filterMessages,
    filterSidebar,
    clearChat,
    loadMore,
    setStatus,
    openCreateRoom,
    createRoom,
    filterModalUsers,
    updateSelCount,
    openRoomSettings,
    saveRoomSettings,
    toggleMemberPanel,
    kickMember,
    openAddMember,
    filterAddMemberUsers,
    updateAddSelCount,
    submitAddMember,
    openModal,
    closeModal,
    openStampPicker,
    pickStamp,
    pickStampFromPicker,
    removeSticker,
    filterStampCat,
    openStampManager,
    submitStampUpload,
    deleteStamp,
    doStartGroupCall,
    joinGroupCall,
    dismissGroupCallBanner,
    openCallSummaryModal,
    closeCallSummaryModal,
    startCallTranscription,
    generateCallSummary,
    saveCallSummary,
    copyCallSummary,
  };
})();
