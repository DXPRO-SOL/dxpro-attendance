// ==============================
// routes/poll.js - 投票（日程調整アンケート）
// ==============================
const router = require('express').Router();
const moment = require('moment-timezone');
const { Poll, User, Notification } = require('../models');
const { requireLogin } = require('../middleware/auth');
const { escapeHtml } = require('../lib/helpers');
const { renderPage } = require('../lib/renderPage');
const { t } = require('../lib/i18n');

function fmt(d) {
  return d ? moment(d).tz('Asia/Tokyo').format('YYYY/MM/DD HH:mm') : '';
}

// ─── 一覧 ─────────────────────────────────────────────
router.get('/poll', requireLogin, async (req, res) => {
  const lang = (req.session && req.session.lang) ? req.session.lang : 'ja';
  try {
    const polls = await Poll.find({}).sort({ createdAt: -1 }).limit(100).lean();
    const userIds = [...new Set(polls.map(p => String(p.creatorId)))];
    const users = await User.find({ _id: { $in: userIds } }).select('name username').lean();
    const nameMap = {};
    users.forEach(u => { nameMap[String(u._id)] = u.name || u.username || ''; });

    const rows = polls.map(p => {
      const totalVotes = (p.options || []).reduce((s, o) => s + (o.votedBy || []).length, 0);
      const myVoted = (p.options || []).some(o => (o.votedBy || []).some(id => String(id) === String(req.session.userId)));
      return `
        <tr>
          <td><a href="/poll/${p._id}" class="pl-link">${escapeHtml(p.title)}</a></td>
          <td>${escapeHtml(nameMap[String(p.creatorId)] || '-')}</td>
          <td>${(p.options || []).length}</td>
          <td>${totalVotes}</td>
          <td>${p.deadline ? fmt(p.deadline) : '-'}</td>
          <td><span class="pl-badge pl-badge-${p.status === 'closed' ? 'closed' : 'open'}">${p.status === 'closed' ? '締切' : '受付中'}</span></td>
          <td>${myVoted ? '✅' : ''}</td>
          <td>${fmt(p.createdAt)}</td>
        </tr>`;
    }).join('');

    renderPage(req, res, t('poll.list_title', lang) || '投票', t('poll.list_heading', lang) || '投票一覧', `
      <style>
        .pl-wrap{max-width:1100px;margin:0 auto}
        .pl-head{display:flex;justify-content:space-between;align-items:center;margin-bottom:18px;flex-wrap:wrap;gap:10px}
        .pl-title{font-size:20px;font-weight:800;color:#072144;margin:0}
        .pl-sub{color:#6b7280;font-size:13px;margin-top:4px}
        .pl-btn{display:inline-flex;align-items:center;gap:7px;padding:10px 20px;border-radius:10px;font-size:14px;font-weight:700;border:none;cursor:pointer;text-decoration:none;background:linear-gradient(90deg,#0b5fff,#184df2);color:#fff;box-shadow:0 6px 18px rgba(11,95,255,.25)}
        .pl-btn:hover{opacity:.9}
        .pl-card{background:#fff;border-radius:16px;box-shadow:0 8px 40px rgba(11,36,64,.08);overflow:auto}
        table.pl-table{width:100%;border-collapse:collapse;font-size:13.5px}
        table.pl-table th{background:#f7fbff;color:#374151;font-weight:700;padding:12px 14px;text-align:left;white-space:nowrap}
        table.pl-table td{padding:11px 14px;border-top:1px solid #f1f5f9;white-space:nowrap}
        .pl-link{color:#0b5fff;font-weight:700;text-decoration:none}
        .pl-link:hover{text-decoration:underline}
        .pl-badge{font-size:12px;padding:4px 10px;border-radius:999px;font-weight:700}
        .pl-badge-open{background:#e7f6ec;color:#1a7f37}
        .pl-badge-closed{background:#fdecec;color:#c0392b}
        .pl-empty{padding:60px 20px;text-align:center;color:#9ca3af}
      </style>
      <div class="pl-wrap">
        <div class="pl-head">
          <div>
            <h2 class="pl-title">🗳️ 投票</h2>
            <div class="pl-sub">日程調整などの簡易アンケートを作成・回答できます</div>
          </div>
          <a href="/poll/new" class="pl-btn">➕ 新規投票を作成</a>
        </div>
        <div class="pl-card">
          ${polls.length ? `
          <table class="pl-table">
            <thead><tr><th>タイトル</th><th>作成者</th><th>選択肢数</th><th>投票数</th><th>締切</th><th>状態</th><th>自分の回答</th><th>作成日時</th></tr></thead>
            <tbody>${rows}</tbody>
          </table>` : `<div class="pl-empty">まだ投票がありません。「新規投票を作成」から作成してください。</div>`}
        </div>
      </div>
    `);
  } catch (err) {
    console.error('投票一覧取得エラー:', err);
    res.status(500).send('エラーが発生しました');
  }
});

// ─── 新規作成フォーム ─────────────────────────────────
router.get('/poll/new', requireLogin, (req, res) => {
  const lang = (req.session && req.session.lang) ? req.session.lang : 'ja';
  renderPage(req, res, t('poll.new_title', lang) || '新規投票作成', t('poll.new_heading', lang) || '新規投票作成', `
    <style>
      .pn-wrap{max-width:760px;margin:0 auto}
      .pn-card{background:#fff;border-radius:20px;box-shadow:0 8px 40px rgba(11,36,64,.10);overflow:hidden}
      .pn-card-head{background:linear-gradient(120deg,#0b2540,#0b5fff);padding:28px 32px;color:#fff}
      .pn-card-head h2{margin:0;font-size:20px;font-weight:800}
      .pn-card-head p{margin:6px 0 0;opacity:.75;font-size:13px}
      .pn-card-body{padding:32px}
      .pn-field{margin-bottom:22px}
      .pn-label{display:block;font-size:12px;font-weight:800;letter-spacing:.06em;text-transform:uppercase;color:#6b7280;margin-bottom:8px}
      .pn-input,.pn-textarea{width:100%;padding:11px 14px;border:1.5px solid #e5e7eb;border-radius:10px;font-size:14px;font-family:inherit;background:#fafafa;box-sizing:border-box}
      .pn-input:focus,.pn-textarea:focus{border-color:#0b5fff;box-shadow:0 0 0 3px rgba(11,95,255,.1);outline:none;background:#fff}
      .pn-textarea{resize:vertical;min-height:90px}
      .pn-opt-row{display:flex;gap:8px;margin-bottom:10px}
      .pn-opt-row .pn-input{flex:1}
      .pn-opt-remove{background:#fdecec;color:#c0392b;border:none;border-radius:10px;padding:0 14px;font-weight:700;cursor:pointer}
      .pn-add-opt{background:#eef4ff;color:#0b5fff;border:none;border-radius:10px;padding:9px 16px;font-weight:700;cursor:pointer;font-size:13px}
      .pn-row{display:grid;grid-template-columns:1fr 1fr;gap:18px}
      .pn-checkrow{display:flex;align-items:center;gap:8px;font-size:14px;color:#374151;margin-bottom:10px}
      .pn-foot{display:flex;justify-content:flex-end;gap:10px;padding-top:12px;border-top:1px solid #f1f5f9;margin-top:10px}
      .pn-btn{display:inline-flex;align-items:center;gap:7px;padding:10px 22px;border-radius:10px;font-size:14px;font-weight:700;border:none;cursor:pointer;text-decoration:none}
      .pn-btn-primary{background:linear-gradient(90deg,#0b5fff,#184df2);color:#fff;box-shadow:0 6px 18px rgba(11,95,255,.25)}
      .pn-btn-ghost{background:#f1f5f9;color:#374151}
      @media(max-width:640px){.pn-wrap{margin:0}.pn-card-head,.pn-card-body{padding:18px 16px}.pn-row{grid-template-columns:1fr}}
    </style>
    <div class="pn-wrap">
      <div class="pn-card">
        <div class="pn-card-head">
          <h2>🗳️ 新規投票作成</h2>
          <p>例：忘年会・新年会の参加可能な日程を調査する</p>
        </div>
        <div class="pn-card-body">
          <form action="/poll" method="post" id="pollForm">
            <div class="pn-field">
              <label class="pn-label">タイトル</label>
              <input type="text" name="title" class="pn-input" required placeholder="例: 忘年会の日程調査">
            </div>
            <div class="pn-field">
              <label class="pn-label">説明（任意）</label>
              <textarea name="description" class="pn-textarea" placeholder="補足事項があれば入力してください"></textarea>
            </div>
            <div class="pn-field">
              <label class="pn-label">選択肢（日程など）</label>
              <div id="optWrap">
                <div class="pn-opt-row"><input type="text" name="options[]" class="pn-input" required placeholder="例: 12/20(金) 19:00〜"><button type="button" class="pn-opt-remove" onclick="this.parentElement.remove()">✕</button></div>
                <div class="pn-opt-row"><input type="text" name="options[]" class="pn-input" required placeholder="例: 12/22(日) 18:00〜"><button type="button" class="pn-opt-remove" onclick="this.parentElement.remove()">✕</button></div>
              </div>
              <button type="button" class="pn-add-opt" id="addOptBtn">➕ 選択肢を追加</button>
            </div>
            <div class="pn-row">
              <div class="pn-field">
                <label class="pn-label">締切（任意）</label>
                <input type="datetime-local" name="deadline" class="pn-input">
              </div>
            </div>
            <div class="pn-checkrow"><input type="checkbox" name="allowMultiple" value="1" checked id="allowMultiple"><label for="allowMultiple">複数の選択肢に投票できるようにする</label></div>
            <div class="pn-checkrow"><input type="checkbox" name="isAnonymous" value="1" id="isAnonymous"><label for="isAnonymous">匿名投票にする（誰が投票したか非表示）</label></div>
            <div class="pn-foot">
              <a href="/poll" class="pn-btn pn-btn-ghost">キャンセル</a>
              <button type="submit" class="pn-btn pn-btn-primary">🚀 作成する</button>
            </div>
          </form>
        </div>
      </div>
    </div>
    <script>
      document.getElementById('addOptBtn').addEventListener('click', function(){
        const wrap = document.getElementById('optWrap');
        const row = document.createElement('div');
        row.className = 'pn-opt-row';
        row.innerHTML = '<input type="text" name="options[]" class="pn-input" placeholder="選択肢を入力"><button type="button" class="pn-opt-remove" onclick="this.parentElement.remove()">✕</button>';
        wrap.appendChild(row);
      });
    </script>
  `);
});

// ─── 作成処理 ─────────────────────────────────────────
router.post('/poll', requireLogin, async (req, res) => {
  try {
    let options = req.body['options[]'] || req.body.options || [];
    if (!Array.isArray(options)) options = [options];
    options = options.map(o => String(o || '').trim()).filter(Boolean);
    if (!req.body.title || !options.length) {
      return res.status(400).send('タイトルと選択肢は必須です');
    }
    const poll = await Poll.create({
      title: String(req.body.title).trim(),
      description: req.body.description ? String(req.body.description).trim() : '',
      creatorId: req.session.userId,
      options: options.map(label => ({ label, votedBy: [] })),
      allowMultiple: !!req.body.allowMultiple,
      isAnonymous: !!req.body.isAnonymous,
      deadline: req.body.deadline ? new Date(req.body.deadline) : null,
      status: 'open',
    });

    // 全ユーザーに通知（作成者を除く）
    try {
      const users = await User.find({ _id: { $ne: req.session.userId } }).select('_id').lean();
      const notifs = users.map(u => ({
        userId: u._id,
        type: 'poll',
        title: `${req.session.username || '誰か'} さんが投票「${poll.title}」を作成しました`,
        body: poll.title,
        link: `/poll/${poll._id}`,
        fromUserId: req.session.userId,
        fromName: req.session.username,
      }));
      if (notifs.length) await Notification.insertMany(notifs);
    } catch (nerr) {
      console.error('投票通知作成エラー:', nerr);
    }

    res.redirect(`/poll/${poll._id}`);
  } catch (err) {
    console.error('投票作成エラー:', err);
    res.status(500).send('エラーが発生しました');
  }
});

// ─── 詳細・投票ページ ─────────────────────────────────
router.get('/poll/:id', requireLogin, async (req, res) => {
  const lang = (req.session && req.session.lang) ? req.session.lang : 'ja';
  try {
    const poll = await Poll.findById(req.params.id).lean();
    if (!poll) return res.status(404).send('投票が見つかりません');

    const voterIds = [...new Set(poll.options.flatMap(o => (o.votedBy || []).map(id => String(id))))];
    const voters = await User.find({ _id: { $in: voterIds } }).select('name username').lean();
    const nameMap = {};
    voters.forEach(u => { nameMap[String(u._id)] = u.name || u.username || '不明'; });
    const creator = await User.findById(poll.creatorId).select('name username').lean();
    const myId = String(req.session.userId);
    const isOwner = String(poll.creatorId) === myId || req.session.isAdmin;
    const isClosed = poll.status === 'closed';
    const totalVoters = new Set(poll.options.flatMap(o => (o.votedBy || []).map(id => String(id)))).size;

    const optionsHtml = poll.options.map(o => {
      const count = (o.votedBy || []).length;
      const checked = (o.votedBy || []).some(id => String(id) === myId);
      const names = poll.isAnonymous ? '' : (o.votedBy || []).map(id => escapeHtml(nameMap[String(id)] || '不明')).join('、');
      const inputType = poll.allowMultiple ? 'checkbox' : 'radio';
      return `
        <div class="pv-opt ${checked ? 'pv-opt-checked' : ''}">
          <label class="pv-opt-label">
            <input type="${inputType}" name="optionId" value="${o._id}" ${checked ? 'checked' : ''} ${isClosed ? 'disabled' : ''}>
            <span class="pv-opt-text">${escapeHtml(o.label)}</span>
            <span class="pv-opt-count">${count}票</span>
          </label>
          <div class="pv-opt-bar"><div class="pv-opt-bar-fill" style="width:${totalVoters ? Math.round(count / totalVoters * 100) : 0}%"></div></div>
          ${names ? `<div class="pv-opt-names">👥 ${names}</div>` : ''}
        </div>`;
    }).join('');

    renderPage(req, res, t('poll.detail_title', lang) || poll.title, poll.title, `
      <style>
        .pv-wrap{max-width:760px;margin:0 auto}
        .pv-card{background:#fff;border-radius:20px;box-shadow:0 8px 40px rgba(11,36,64,.10);overflow:hidden}
        .pv-head{background:linear-gradient(120deg,#0b2540,#0b5fff);padding:28px 32px;color:#fff}
        .pv-head h2{margin:0;font-size:20px;font-weight:800}
        .pv-head p{margin:8px 0 0;opacity:.8;font-size:13px;white-space:pre-wrap}
        .pv-meta{margin-top:10px;font-size:12px;opacity:.75}
        .pv-body{padding:32px}
        .pv-opt{border:1.5px solid #e5e7eb;border-radius:12px;padding:14px 16px;margin-bottom:12px;transition:border .15s}
        .pv-opt-checked{border-color:#0b5fff;background:#f5f9ff}
        .pv-opt-label{display:flex;align-items:center;gap:10px;cursor:pointer;font-size:14px;font-weight:600;color:#1f2937}
        .pv-opt-label input{width:17px;height:17px}
        .pv-opt-text{flex:1}
        .pv-opt-count{font-size:12px;color:#0b5fff;font-weight:800}
        .pv-opt-bar{height:6px;background:#eef2f7;border-radius:999px;margin-top:8px;overflow:hidden}
        .pv-opt-bar-fill{height:100%;background:linear-gradient(90deg,#0b5fff,#184df2);border-radius:999px}
        .pv-opt-names{font-size:12px;color:#6b7280;margin-top:8px}
        .pv-foot{display:flex;justify-content:space-between;align-items:center;gap:10px;padding-top:16px;border-top:1px solid #f1f5f9;margin-top:10px}
        .pv-btn{display:inline-flex;align-items:center;gap:7px;padding:10px 22px;border-radius:10px;font-size:14px;font-weight:700;border:none;cursor:pointer;text-decoration:none}
        .pv-btn-primary{background:linear-gradient(90deg,#0b5fff,#184df2);color:#fff;box-shadow:0 6px 18px rgba(11,95,255,.25)}
        .pv-btn-ghost{background:#f1f5f9;color:#374151}
        .pv-btn-danger{background:#fdecec;color:#c0392b}
        .pv-closed-badge{display:inline-block;background:#fdecec;color:#c0392b;font-size:12px;font-weight:700;padding:4px 10px;border-radius:999px;margin-left:8px}
        @media(max-width:640px){.pv-wrap{margin:0}.pv-head,.pv-body{padding:18px 16px}.pv-foot{flex-direction:column-reverse;align-items:stretch}.pv-btn{justify-content:center}}
      </style>
      <div class="pv-wrap">
        <div class="pv-card">
          <div class="pv-head">
            <h2>🗳️ ${escapeHtml(poll.title)}${isClosed ? '<span class="pv-closed-badge">締切済み</span>' : ''}</h2>
            ${poll.description ? `<p>${escapeHtml(poll.description)}</p>` : ''}
            <div class="pv-meta">作成者: ${escapeHtml(creator ? (creator.name || creator.username) : '不明')}　|　締切: ${poll.deadline ? fmt(poll.deadline) : 'なし'}　|　${poll.allowMultiple ? '複数選択可' : '単一選択'}${poll.isAnonymous ? '　|　匿名投票' : ''}</div>
          </div>
          <div class="pv-body">
            <form action="/poll/${poll._id}/vote" method="post">
              ${optionsHtml}
              ${!isClosed ? `<div class="pv-foot"><a href="/poll" class="pv-btn pv-btn-ghost">一覧に戻る</a><button type="submit" class="pv-btn pv-btn-primary">✅ 投票する</button></div>` : `<div class="pv-foot"><a href="/poll" class="pv-btn pv-btn-ghost">一覧に戻る</a></div>`}
            </form>
            ${isOwner ? `
            <div class="pv-foot" style="border-top:none;margin-top:0;padding-top:0">
              <form action="/poll/${poll._id}/${isClosed ? 'reopen' : 'close'}" method="post" style="margin-right:auto">
                <button type="submit" class="pv-btn pv-btn-ghost">${isClosed ? '🔓 再開する' : '🔒 締め切る'}</button>
              </form>
              <form action="/poll/${poll._id}/delete" method="post" onsubmit="return confirm('この投票を削除しますか？');">
                <button type="submit" class="pv-btn pv-btn-danger">🗑️ 削除する</button>
              </form>
            </div>` : ''}
          </div>
        </div>
      </div>
    `);
  } catch (err) {
    console.error('投票詳細取得エラー:', err);
    res.status(500).send('エラーが発生しました');
  }
});

// ─── 投票処理 ─────────────────────────────────────────
router.post('/poll/:id/vote', requireLogin, async (req, res) => {
  try {
    const poll = await Poll.findById(req.params.id);
    if (!poll) return res.status(404).send('投票が見つかりません');
    if (poll.status === 'closed') return res.status(400).send('この投票は締め切られています');

    let selected = req.body.optionId || [];
    if (!Array.isArray(selected)) selected = [selected];
    selected = selected.map(String);
    if (!poll.allowMultiple && selected.length > 1) selected = [selected[0]];

    const userId = req.session.userId;
    poll.options.forEach(o => {
      const idStr = String(o._id);
      o.votedBy = (o.votedBy || []).filter(id => String(id) !== String(userId));
      if (selected.includes(idStr)) o.votedBy.push(userId);
    });
    await poll.save();
    res.redirect(`/poll/${poll._id}`);
  } catch (err) {
    console.error('投票処理エラー:', err);
    res.status(500).send('エラーが発生しました');
  }
});

// ─── 締切・再開・削除 ─────────────────────────────────
router.post('/poll/:id/close', requireLogin, async (req, res) => {
  try {
    const poll = await Poll.findById(req.params.id);
    if (!poll) return res.status(404).send('投票が見つかりません');
    if (String(poll.creatorId) !== String(req.session.userId) && !req.session.isAdmin) {
      return res.status(403).send('権限がありません');
    }
    poll.status = 'closed';
    await poll.save();
    res.redirect(`/poll/${poll._id}`);
  } catch (err) {
    console.error('投票締切エラー:', err);
    res.status(500).send('エラーが発生しました');
  }
});

router.post('/poll/:id/reopen', requireLogin, async (req, res) => {
  try {
    const poll = await Poll.findById(req.params.id);
    if (!poll) return res.status(404).send('投票が見つかりません');
    if (String(poll.creatorId) !== String(req.session.userId) && !req.session.isAdmin) {
      return res.status(403).send('権限がありません');
    }
    poll.status = 'open';
    await poll.save();
    res.redirect(`/poll/${poll._id}`);
  } catch (err) {
    console.error('投票再開エラー:', err);
    res.status(500).send('エラーが発生しました');
  }
});

router.post('/poll/:id/delete', requireLogin, async (req, res) => {
  try {
    const poll = await Poll.findById(req.params.id);
    if (!poll) return res.status(404).send('投票が見つかりません');
    if (String(poll.creatorId) !== String(req.session.userId) && !req.session.isAdmin) {
      return res.status(403).send('権限がありません');
    }
    await Poll.deleteOne({ _id: poll._id });
    res.redirect('/poll');
  } catch (err) {
    console.error('投票削除エラー:', err);
    res.status(500).send('エラーが発生しました');
  }
});

module.exports = router;
