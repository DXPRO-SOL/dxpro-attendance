// ==============================
// routes/poll.js - 投票（日程調整アンケート）
// ==============================
const router = require('express').Router();
const moment = require('moment-timezone');
const { Poll, User, Employee, Notification } = require('../models');
const { requireLogin } = require('../middleware/auth');
const { escapeHtml } = require('../lib/helpers');
const { renderPage } = require('../lib/renderPage');
const { t } = require('../lib/i18n');

function fmt(d) {
  return d ? moment(d).tz('Asia/Tokyo').format('YYYY/MM/DD HH:mm') : '';
}

// ユーザーIDの配列から「表示名」のマップを作成（Employee.name優先、なければUser.username）
async function buildNameMap(userIds) {
  const ids = [...new Set((userIds || []).map(id => String(id)))].filter(Boolean);
  if (!ids.length) return {};
  const [users, employees] = await Promise.all([
    User.find({ _id: { $in: ids } }).select('username name').lean(),
    Employee.find({ userId: { $in: ids } }).select('userId name').lean(),
  ]);
  const map = {};
  users.forEach(u => { map[String(u._id)] = u.name || u.username || '不明'; });
  employees.forEach(e => { if (e.userId) map[String(e.userId)] = e.name || map[String(e.userId)]; });
  return map;
}

// ─── 一覧 ─────────────────────────────────────────────
router.get('/poll', requireLogin, async (req, res) => {
  const lang = (req.session && req.session.lang) ? req.session.lang : 'ja';
  try {
    const filter = (req.query.filter || 'all').toString();
    const query = {};
    if (filter === 'open') query.status = 'open';
    else if (filter === 'closed') query.status = 'closed';
    else if (filter === 'mine') query.creatorId = req.session.userId;

    const polls = await Poll.find(query).sort({ createdAt: -1 }).limit(200).lean();
    const nameMap = await buildNameMap(polls.map(p => p.creatorId));

    let filteredPolls = polls;
    if (filter === 'not_voted') {
      filteredPolls = polls.filter(p => !(p.options || []).some(o => (o.votedBy || []).some(id => String(id) === String(req.session.userId))));
    }

    const rows = filteredPolls.map(p => {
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

    const tabs = [
      { key: 'all', label: 'すべて' },
      { key: 'open', label: '受付中' },
      { key: 'closed', label: '締切済み' },
      { key: 'not_voted', label: '未回答' },
      { key: 'mine', label: '自分が作成' },
    ];
    const tabsHtml = tabs.map(tb => `<a href="/poll?filter=${tb.key}" class="pl-tab ${filter === tb.key ? 'pl-tab-active' : ''}">${tb.label}</a>`).join('');

    renderPage(req, res, '投票', '投票一覧', `
      <style>
        .pl-wrap{max-width:1100px;margin:0 auto}
        .pl-head{display:flex;justify-content:space-between;align-items:center;margin-bottom:18px;flex-wrap:wrap;gap:10px}
        .pl-title{font-size:20px;font-weight:800;color:#072144;margin:0}
        .pl-sub{color:#6b7280;font-size:13px;margin-top:4px}
        .pl-btn{display:inline-flex;align-items:center;gap:7px;padding:10px 20px;border-radius:10px;font-size:14px;font-weight:700;border:none;cursor:pointer;text-decoration:none;background:linear-gradient(90deg,#0b5fff,#184df2);color:#fff;box-shadow:0 6px 18px rgba(11,95,255,.25)}
        .pl-btn:hover{opacity:.9}
        .pl-tabs{display:flex;gap:6px;margin-bottom:14px;flex-wrap:wrap}
        .pl-tab{padding:8px 16px;border-radius:999px;font-size:13px;font-weight:700;color:#6b7280;background:#fff;border:1.5px solid #e5e7eb;text-decoration:none}
        .pl-tab-active{background:#0b5fff;color:#fff;border-color:#0b5fff}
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
        <div class="pl-tabs">${tabsHtml}</div>
        <div class="pl-card">
          ${rows ? `
          <table class="pl-table">
            <thead><tr><th>タイトル</th><th>作成者</th><th>選択肢数</th><th>投票数</th><th>締切</th><th>状態</th><th>自分の回答</th><th>作成日時</th></tr></thead>
            <tbody>${rows}</tbody>
          </table>` : `<div class="pl-empty">該当する投票がありません。</div>`}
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
  renderPage(req, res, '新規投票作成', '新規投票作成', `
    <style>
      .pn-wrap{max-width:760px;margin:0 auto}
      .pn-card{background:#fff;border-radius:20px;box-shadow:0 8px 40px rgba(11,36,64,.10);overflow:hidden}
      .pn-card-head{background:linear-gradient(120deg,#0b2540,#0b5fff);padding:28px 32px;color:#fff}
      .pn-card-head h2{margin:0;font-size:20px;font-weight:800}
      .pn-card-head p{margin:6px 0 0;opacity:.75;font-size:13px}
      .pn-card-body{padding:32px}
      .pn-field{margin-bottom:24px}
      .pn-label{display:block;font-size:12px;font-weight:800;letter-spacing:.06em;text-transform:uppercase;color:#6b7280;margin-bottom:8px}
      .pn-hint{font-size:12px;color:#9ca3af;margin-top:6px}
      .pn-input,.pn-textarea,.pn-select{width:100%;padding:11px 14px;border:1.5px solid #e5e7eb;border-radius:10px;font-size:14px;font-family:inherit;background:#fafafa;box-sizing:border-box}
      .pn-input:focus,.pn-textarea:focus,.pn-select:focus{border-color:#0b5fff;box-shadow:0 0 0 3px rgba(11,95,255,.1);outline:none;background:#fff}
      .pn-textarea{resize:vertical;min-height:90px}

      .pn-quickadd{display:flex;gap:8px;align-items:center;flex-wrap:wrap;background:#f7fbff;border:1.5px dashed #c7dcff;border-radius:12px;padding:12px;margin-bottom:10px}
      .pn-quickadd input[type=date],.pn-quickadd input[type=time]{padding:9px 10px;border:1.5px solid #e5e7eb;border-radius:8px;font-size:13px;background:#fff}
      .pn-quickadd-btn{background:linear-gradient(90deg,#0b5fff,#184df2);color:#fff;border:none;border-radius:8px;padding:9px 14px;font-weight:700;font-size:13px;cursor:pointer;white-space:nowrap}
      .pn-quickadd-label{font-size:12px;color:#6b7280;font-weight:700;margin-right:2px}

      .pn-bulkgen{background:#fff7eb;border:1.5px dashed #ffd79a;border-radius:12px;padding:12px;margin-bottom:14px}
      .pn-bulkgen-label{font-size:12px;color:#92610c;font-weight:700;margin-bottom:8px;display:block}
      .pn-bulkgen-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:8px}
      .pn-bulkgen-row input[type=date],.pn-bulkgen-row input[type=time]{padding:9px 10px;border:1.5px solid #e5e7eb;border-radius:8px;font-size:13px;background:#fff}
      .pn-wd{display:flex;gap:4px;flex-wrap:wrap}
      .pn-wd label{display:inline-flex;align-items:center;gap:4px;background:#fff;border:1.5px solid #e5e7eb;border-radius:8px;padding:6px 10px;font-size:12.5px;font-weight:700;color:#6b7280;cursor:pointer}
      .pn-wd input{accent-color:#f59e0b}
      .pn-wd input:checked + span{color:#92610c}
      .pn-bulkgen-btn{background:#f59e0b;color:#fff;border:none;border-radius:8px;padding:9px 14px;font-weight:700;font-size:13px;cursor:pointer;white-space:nowrap}

      .pn-opt-list{display:flex;flex-direction:column;gap:8px;margin-bottom:10px}
      .pn-opt-row{display:flex;gap:8px;align-items:center}
      .pn-opt-row .pn-input{flex:1}
      .pn-opt-handle{color:#cbd5e1;font-size:13px;cursor:grab;user-select:none;width:16px;text-align:center}
      .pn-opt-remove{background:#fdecec;color:#c0392b;border:none;border-radius:10px;width:36px;height:40px;flex:0 0 auto;font-weight:700;cursor:pointer;font-size:14px}
      .pn-add-opt{background:#eef4ff;color:#0b5fff;border:none;border-radius:10px;padding:9px 16px;font-weight:700;cursor:pointer;font-size:13px}

      .pn-row{display:grid;grid-template-columns:1fr 1fr;gap:18px}

      .pn-switchcard{display:flex;align-items:center;justify-content:space-between;gap:16px;background:#f9fafb;border:1.5px solid #eef0f3;border-radius:12px;padding:14px 16px;margin-bottom:10px}
      .pn-switchcard-text{font-size:13.5px;font-weight:700;color:#1f2937}
      .pn-switchcard-sub{font-size:12px;color:#9ca3af;font-weight:500;margin-top:2px}
      .pn-switch{position:relative;display:inline-block;width:44px;height:24px;flex:0 0 auto}
      .pn-switch input{opacity:0;width:0;height:0}
      .pn-switch-slider{position:absolute;inset:0;background:#d1d5db;border-radius:999px;cursor:pointer;transition:.2s}
      .pn-switch-slider::before{content:"";position:absolute;width:18px;height:18px;left:3px;top:3px;background:#fff;border-radius:50%;transition:.2s;box-shadow:0 1px 3px rgba(0,0,0,.2)}
      .pn-switch input:checked + .pn-switch-slider{background:#0b5fff}
      .pn-switch input:checked + .pn-switch-slider::before{transform:translateX(20px)}

      .pn-foot{display:flex;justify-content:flex-end;gap:10px;padding-top:16px;border-top:1px solid #f1f5f9;margin-top:6px}
      .pn-btn{display:inline-flex;align-items:center;gap:7px;padding:10px 22px;border-radius:10px;font-size:14px;font-weight:700;border:none;cursor:pointer;text-decoration:none}
      .pn-btn-primary{background:linear-gradient(90deg,#0b5fff,#184df2);color:#fff;box-shadow:0 6px 18px rgba(11,95,255,.25)}
      .pn-btn-ghost{background:#f1f5f9;color:#374151}
      @media(max-width:640px){.pn-wrap{margin:0}.pn-card-head,.pn-card-body{padding:18px 16px}.pn-row{grid-template-columns:1fr}.pn-quickadd{flex-direction:column;align-items:stretch}.pn-bulkgen-row{flex-direction:column;align-items:stretch}}
    </style>
    <div class="pn-wrap">
      <div class="pn-card">
        <div class="pn-card-head">
          <h2>🗳️ 新規投票作成</h2>
          <p>日程調整などの簡易アンケートを作成できます</p>
        </div>
        <div class="pn-card-body">
          <form action="/poll" method="post" id="pollForm">
            <div class="pn-field">
              <label class="pn-label">タイトル</label>
              <input type="text" name="title" class="pn-input" required placeholder="タイトルを入力してください">
            </div>
            <div class="pn-row">
              <div class="pn-field">
                <label class="pn-label">場所（任意）</label>
                <input type="text" name="location" class="pn-input" placeholder="開催場所を入力してください">
              </div>
              <div class="pn-field">
                <label class="pn-label">締切（任意）</label>
                <input type="datetime-local" name="deadline" class="pn-input" lang="ja">
              </div>
            </div>
            <div class="pn-field">
              <label class="pn-label">説明（任意）</label>
              <textarea name="description" class="pn-textarea" placeholder="補足事項があれば入力してください"></textarea>
            </div>
            <div class="pn-field">
              <label class="pn-label">選択肢（日程など）</label>

              <div class="pn-bulkgen">
                <span class="pn-bulkgen-label">🗓️ 毎週◯曜日の候補日をまとめて生成</span>
                <div class="pn-bulkgen-row">
                  <input type="date" id="bgFrom" lang="ja"> 〜 <input type="date" id="bgTo" lang="ja">
                  <input type="time" id="bgTime" value="19:00" lang="ja">
                </div>
                <div class="pn-bulkgen-row">
                  <div class="pn-wd">
                    <label><input type="checkbox" value="0"><span>日</span></label>
                    <label><input type="checkbox" value="1"><span>月</span></label>
                    <label><input type="checkbox" value="2"><span>火</span></label>
                    <label><input type="checkbox" value="3"><span>水</span></label>
                    <label><input type="checkbox" value="4" checked><span>木</span></label>
                    <label><input type="checkbox" value="5" checked><span>金</span></label>
                    <label><input type="checkbox" value="6"><span>土</span></label>
                  </div>
                  <button type="button" class="pn-bulkgen-btn" id="bgAddBtn">候補日をまとめて追加</button>
                </div>
              </div>

              <div class="pn-quickadd">
                <span class="pn-quickadd-label">📅 1件だけ追加:</span>
                <input type="date" id="qaDate" lang="ja">
                <input type="time" id="qaTime" value="19:00" lang="ja">
                <button type="button" class="pn-quickadd-btn" id="qaAddBtn">この日程を選択肢に追加</button>
              </div>

              <div class="pn-opt-list" id="optWrap">
                <div class="pn-opt-row"><span class="pn-opt-handle">⠿</span><input type="text" name="options[]" class="pn-input" required placeholder="選択肢を入力してください"><button type="button" class="pn-opt-remove" onclick="this.parentElement.remove()">✕</button></div>
                <div class="pn-opt-row"><span class="pn-opt-handle">⠿</span><input type="text" name="options[]" class="pn-input" required placeholder="選択肢を入力してください"><button type="button" class="pn-opt-remove" onclick="this.parentElement.remove()">✕</button></div>
              </div>
              <button type="button" class="pn-add-opt" id="addOptBtn">➕ 自由入力で選択肢を追加</button>
              <div class="pn-hint">候補日は「毎週◯曜日」や「1件だけ追加」で素早く登録でき、自由入力で任意のテキスト（会場候補・企画案など）も選択肢にできます。</div>
            </div>
            <div class="pn-field">
              <label class="pn-label">回答方式</label>
              <select name="allowMultiple" class="pn-select">
                <option value="1" selected>複数の選択肢に投票できる（日程調査向け）</option>
                <option value="">1つだけ選択できる</option>
              </select>
            </div>
            <div class="pn-switchcard">
              <div>
                <div class="pn-switchcard-text">匿名投票にする</div>
                <div class="pn-switchcard-sub">ONにすると誰が投票したかは表示されません（集計のみ表示）</div>
              </div>
              <label class="pn-switch"><input type="checkbox" name="isAnonymous" value="1" id="isAnonymous"><span class="pn-switch-slider"></span></label>
            </div>
            <div class="pn-foot">
              <a href="/poll" class="pn-btn pn-btn-ghost">キャンセル</a>
              <button type="submit" class="pn-btn pn-btn-primary">🚀 作成する</button>
            </div>
          </form>
        </div>
      </div>
    </div>
    <script>
      var WD = ['日','月','火','水','木','金','土'];
      function pnMakeOptRow(value){
        const row = document.createElement('div');
        row.className = 'pn-opt-row';
        row.innerHTML = '<span class="pn-opt-handle">⠿</span><input type="text" name="options[]" class="pn-input" placeholder="選択肢を入力"><button type="button" class="pn-opt-remove" onclick="this.parentElement.remove()">✕</button>';
        if (value) row.querySelector('input').value = value;
        return row;
      }
      function pnLabelFor(dt, tm){
        const wd = WD[dt.getDay()];
        return (dt.getMonth()+1) + '/' + dt.getDate() + '(' + wd + ')' + (tm ? ' ' + tm + '〜' : '');
      }
      document.getElementById('addOptBtn').addEventListener('click', function(){
        document.getElementById('optWrap').appendChild(pnMakeOptRow(''));
      });
      document.getElementById('qaAddBtn').addEventListener('click', function(){
        const d = document.getElementById('qaDate').value;
        const tm = document.getElementById('qaTime').value || '';
        if (!d) { alert('日付を選択してください'); return; }
        const parts = d.split('-');
        const dt = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
        document.getElementById('optWrap').appendChild(pnMakeOptRow(pnLabelFor(dt, tm)));
      });
      document.getElementById('bgAddBtn').addEventListener('click', function(){
        const fromV = document.getElementById('bgFrom').value;
        const toV = document.getElementById('bgTo').value;
        const tm = document.getElementById('bgTime').value || '';
        if (!fromV || !toV) { alert('開始日と終了日を選択してください'); return; }
        const checked = Array.prototype.slice.call(document.querySelectorAll('.pn-wd input:checked')).map(function(c){ return Number(c.value); });
        if (!checked.length) { alert('曜日を1つ以上選択してください'); return; }
        const fp = fromV.split('-'), tp = toV.split('-');
        let cur = new Date(Number(fp[0]), Number(fp[1]) - 1, Number(fp[2]));
        const end = new Date(Number(tp[0]), Number(tp[1]) - 1, Number(tp[2]));
        const wrap = document.getElementById('optWrap');
        let count = 0;
        while (cur <= end && count < 60) {
          if (checked.indexOf(cur.getDay()) >= 0) {
            wrap.appendChild(pnMakeOptRow(pnLabelFor(cur, tm)));
            count++;
          }
          cur = new Date(cur.getFullYear(), cur.getMonth(), cur.getDate() + 1);
        }
        if (!count) alert('指定期間内に該当する曜日がありませんでした');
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
      location: req.body.location ? String(req.body.location).trim() : '',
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
    const nameMap = await buildNameMap([...voterIds, String(poll.creatorId)]);
    const creatorName = nameMap[String(poll.creatorId)] || '不明';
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

    renderPage(req, res, poll.title, poll.title, `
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
        .pv-opt-label{display:flex !important;flex-direction:row !important;align-items:center !important;gap:10px;cursor:pointer;font-size:14px;font-weight:600;color:#1f2937;text-align:left;margin:0}
        .pv-opt-label input{width:18px;height:18px;flex:0 0 auto;margin:0;accent-color:#0b5fff}
        .pv-opt-text{flex:1;text-align:left;display:inline-block}
        .pv-opt-count{font-size:12px;color:#0b5fff;font-weight:800;flex:0 0 auto;white-space:nowrap}
        .pv-opt-bar{height:6px;background:#eef2f7;border-radius:999px;margin-top:8px;overflow:hidden}
        .pv-opt-bar-fill{height:100%;background:linear-gradient(90deg,#0b5fff,#184df2);border-radius:999px}
        .pv-opt-names{font-size:12px;color:#6b7280;margin-top:8px}
        .pv-foot{display:flex;justify-content:space-between;align-items:center;gap:10px;padding-top:16px;border-top:1px solid #f1f5f9;margin-top:10px}
        .pv-foot form{margin:0;display:inline-flex}
        .pv-ownerbar{display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;padding-top:18px;margin-top:18px;border-top:1px solid #f1f5f9}
        .pv-ownerbar-group{display:flex;gap:10px;flex-wrap:wrap}
        .pv-ownerbar form{margin:0;display:inline-flex}
        .pv-btn{display:inline-flex;align-items:center;gap:7px;padding:10px 22px;border-radius:10px;font-size:14px;font-weight:700;border:none;cursor:pointer;text-decoration:none}
        .pv-btn-primary{background:linear-gradient(90deg,#0b5fff,#184df2);color:#fff;box-shadow:0 6px 18px rgba(11,95,255,.25)}
        .pv-btn-ghost{background:#f1f5f9;color:#374151}
        .pv-btn-danger{background:#fdecec;color:#c0392b}
        .pv-closed-badge{display:inline-block;background:#fdecec;color:#c0392b;font-size:12px;font-weight:700;padding:4px 10px;border-radius:999px;margin-left:8px}
        @media(max-width:640px){.pv-wrap{margin:0}.pv-head,.pv-body{padding:18px 16px}.pv-foot{flex-direction:column-reverse;align-items:stretch}.pv-btn{justify-content:center}.pv-ownerbar{flex-direction:column;align-items:stretch}.pv-ownerbar-group{flex-direction:column}}
      </style>
      <div class="pv-wrap">
        <div class="pv-card">
          <div class="pv-head">
            <h2>🗳️ ${escapeHtml(poll.title)}${isClosed ? '<span class="pv-closed-badge">締切済み</span>' : ''}</h2>
            ${poll.description ? `<p>${escapeHtml(poll.description)}</p>` : ''}
            <div class="pv-meta">${poll.location ? `📍 ${escapeHtml(poll.location)}　|　` : ''}作成者: ${escapeHtml(creatorName)}　|　締切: ${poll.deadline ? fmt(poll.deadline) : 'なし'}　|　${poll.allowMultiple ? '複数選択可' : '単一選択'}${poll.isAnonymous ? '　|　匿名投票' : ''}</div>
          </div>
          <div class="pv-body">
            <form action="/poll/${poll._id}/vote" method="post">
              ${optionsHtml}
              ${!isClosed ? `<div class="pv-foot"><a href="/poll" class="pv-btn pv-btn-ghost">一覧に戻る</a><button type="submit" class="pv-btn pv-btn-primary">✅ 投票する</button></div>` : `<div class="pv-foot"><a href="/poll" class="pv-btn pv-btn-ghost">一覧に戻る</a></div>`}
            </form>
            ${isOwner ? `
            <div class="pv-ownerbar">
              <div class="pv-ownerbar-group">
                <a href="/poll/${poll._id}/edit" class="pv-btn pv-btn-ghost">✏️ 編集</a>
                <form action="/poll/${poll._id}/duplicate" method="post"><button type="submit" class="pv-btn pv-btn-ghost">📋 複製</button></form>
                <a href="/poll/${poll._id}/export.csv" class="pv-btn pv-btn-ghost">⬇️ CSV出力</a>
                <form action="/poll/${poll._id}/${isClosed ? 'reopen' : 'close'}" method="post">
                  <button type="submit" class="pv-btn pv-btn-ghost">${isClosed ? '🔓 再開する' : '🔒 締め切る'}</button>
                </form>
              </div>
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

// ─── 複製 ─────────────────────────────────────────────
router.post('/poll/:id/duplicate', requireLogin, async (req, res) => {
  try {
    const poll = await Poll.findById(req.params.id).lean();
    if (!poll) return res.status(404).send('投票が見つかりません');
    const copy = await Poll.create({
      title: `${poll.title}（コピー）`,
      description: poll.description || '',
      location: poll.location || '',
      creatorId: req.session.userId,
      options: (poll.options || []).map(o => ({ label: o.label, votedBy: [] })),
      allowMultiple: poll.allowMultiple,
      isAnonymous: poll.isAnonymous,
      deadline: null,
      status: 'open',
    });
    res.redirect(`/poll/${copy._id}/edit`);
  } catch (err) {
    console.error('投票複製エラー:', err);
    res.status(500).send('エラーが発生しました');
  }
});

// ─── CSVエクスポート ───────────────────────────────────
router.get('/poll/:id/export.csv', requireLogin, async (req, res) => {
  try {
    const poll = await Poll.findById(req.params.id).lean();
    if (!poll) return res.status(404).send('投票が見つかりません');
    if (String(poll.creatorId) !== String(req.session.userId) && !req.session.isAdmin) {
      return res.status(403).send('権限がありません');
    }
    const voterIds = [...new Set(poll.options.flatMap(o => (o.votedBy || []).map(id => String(id))))];
    const voters = await User.find({ _id: { $in: voterIds } }).select('name username').lean();
    const nameMap = {};
    voters.forEach(u => { nameMap[String(u._id)] = u.name || u.username || ''; });

    const rows = [['選択肢', '投票数', '投票者']];
    poll.options.forEach(o => {
      const names = (o.votedBy || []).map(id => nameMap[String(id)] || '不明').join(' / ');
      rows.push([o.label, String((o.votedBy || []).length), poll.isAnonymous ? '(匿名)' : names]);
    });
    const csv = '\uFEFF' + rows.map(r => r.map(c => `"${String(c).replace(/"/g, '""')}"`).join(',')).join('\r\n');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="poll_${poll._id}.csv"`);
    res.send(csv);
  } catch (err) {
    console.error('投票CSV出力エラー:', err);
    res.status(500).send('エラーが発生しました');
  }
});

// ─── 編集フォーム ─────────────────────────────────────
router.get('/poll/:id/edit', requireLogin, async (req, res) => {
  const lang = (req.session && req.session.lang) ? req.session.lang : 'ja';
  try {
    const poll = await Poll.findById(req.params.id).lean();
    if (!poll) return res.status(404).send('投票が見つかりません');
    if (String(poll.creatorId) !== String(req.session.userId) && !req.session.isAdmin) {
      return res.status(403).send('権限がありません');
    }
    const deadlineVal = poll.deadline ? moment(poll.deadline).tz('Asia/Tokyo').format('YYYY-MM-DDTHH:mm') : '';
    const optRows = (poll.options || []).map(o => `
      <div class="pn-opt-row"><span class="pn-opt-handle">⠿</span><input type="text" name="options[]" class="pn-input" value="${escapeHtml(o.label)}" required><button type="button" class="pn-opt-remove" onclick="this.parentElement.remove()">✕</button></div>
    `).join('');

    renderPage(req, res, '投票を編集', '投票を編集', `
      <style>
        .pn-wrap{max-width:760px;margin:0 auto}
        .pn-card{background:#fff;border-radius:20px;box-shadow:0 8px 40px rgba(11,36,64,.10);overflow:hidden}
        .pn-card-head{background:linear-gradient(120deg,#0b2540,#0b5fff);padding:28px 32px;color:#fff}
        .pn-card-head h2{margin:0;font-size:20px;font-weight:800}
        .pn-card-body{padding:32px}
        .pn-field{margin-bottom:24px}
        .pn-label{display:block;font-size:12px;font-weight:800;letter-spacing:.06em;text-transform:uppercase;color:#6b7280;margin-bottom:8px}
        .pn-input,.pn-textarea,.pn-select{width:100%;padding:11px 14px;border:1.5px solid #e5e7eb;border-radius:10px;font-size:14px;font-family:inherit;background:#fafafa;box-sizing:border-box}
        .pn-input:focus,.pn-textarea:focus,.pn-select:focus{border-color:#0b5fff;box-shadow:0 0 0 3px rgba(11,95,255,.1);outline:none;background:#fff}
        .pn-textarea{resize:vertical;min-height:90px}
        .pn-opt-list{display:flex;flex-direction:column;gap:8px;margin-bottom:10px}
        .pn-opt-row{display:flex;gap:8px;align-items:center}
        .pn-opt-row .pn-input{flex:1}
        .pn-opt-handle{color:#cbd5e1;font-size:13px;width:16px;text-align:center}
        .pn-opt-remove{background:#fdecec;color:#c0392b;border:none;border-radius:10px;width:36px;height:40px;flex:0 0 auto;font-weight:700;cursor:pointer;font-size:14px}
        .pn-add-opt{background:#eef4ff;color:#0b5fff;border:none;border-radius:10px;padding:9px 16px;font-weight:700;cursor:pointer;font-size:13px}
        .pn-row{display:grid;grid-template-columns:1fr 1fr;gap:18px}
        .pn-switchcard{display:flex;align-items:center;justify-content:space-between;gap:16px;background:#f9fafb;border:1.5px solid #eef0f3;border-radius:12px;padding:14px 16px;margin-bottom:10px}
        .pn-switchcard-text{font-size:13.5px;font-weight:700;color:#1f2937}
        .pn-switch{position:relative;display:inline-block;width:44px;height:24px;flex:0 0 auto}
        .pn-switch input{opacity:0;width:0;height:0}
        .pn-switch-slider{position:absolute;inset:0;background:#d1d5db;border-radius:999px;cursor:pointer;transition:.2s}
        .pn-switch-slider::before{content:"";position:absolute;width:18px;height:18px;left:3px;top:3px;background:#fff;border-radius:50%;transition:.2s;box-shadow:0 1px 3px rgba(0,0,0,.2)}
        .pn-switch input:checked + .pn-switch-slider{background:#0b5fff}
        .pn-switch input:checked + .pn-switch-slider::before{transform:translateX(20px)}
        .pn-foot{display:flex;justify-content:flex-end;gap:10px;padding-top:16px;border-top:1px solid #f1f5f9;margin-top:6px}
        .pn-btn{display:inline-flex;align-items:center;gap:7px;padding:10px 22px;border-radius:10px;font-size:14px;font-weight:700;border:none;cursor:pointer;text-decoration:none}
        .pn-btn-primary{background:linear-gradient(90deg,#0b5fff,#184df2);color:#fff;box-shadow:0 6px 18px rgba(11,95,255,.25)}
        .pn-btn-ghost{background:#f1f5f9;color:#374151}
        @media(max-width:640px){.pn-wrap{margin:0}.pn-card-head,.pn-card-body{padding:18px 16px}.pn-row{grid-template-columns:1fr}}
      </style>
      <div class="pn-wrap">
        <div class="pn-card">
          <div class="pn-card-head"><h2>✏️ 投票を編集</h2></div>
          <div class="pn-card-body">
            <form action="/poll/${poll._id}/edit" method="post">
              <div class="pn-field"><label class="pn-label">タイトル</label><input type="text" name="title" class="pn-input" value="${escapeHtml(poll.title)}" required></div>
              <div class="pn-field"><label class="pn-label">場所（任意）</label><input type="text" name="location" class="pn-input" value="${escapeHtml(poll.location || '')}" placeholder="開催場所を入力してください"></div>
              <div class="pn-field"><label class="pn-label">説明（任意）</label><textarea name="description" class="pn-textarea">${escapeHtml(poll.description || '')}</textarea></div>
              <div class="pn-field">
                <label class="pn-label">選択肢</label>
                <div class="pn-opt-list" id="optWrap">${optRows}</div>
                <button type="button" class="pn-add-opt" id="addOptBtn">➕ 選択肢を追加</button>
              </div>
              <div class="pn-row">
                <div class="pn-field"><label class="pn-label">締切（任意）</label><input type="datetime-local" name="deadline" class="pn-input" value="${deadlineVal}" lang="ja"></div>
                <div class="pn-field">
                  <label class="pn-label">回答方式</label>
                  <select name="allowMultiple" class="pn-select">
                    <option value="1" ${poll.allowMultiple ? 'selected' : ''}>複数の選択肢に投票できる</option>
                    <option value="" ${!poll.allowMultiple ? 'selected' : ''}>1つだけ選択できる</option>
                  </select>
                </div>
              </div>
              <div class="pn-switchcard">
                <div class="pn-switchcard-text">匿名投票にする</div>
                <label class="pn-switch"><input type="checkbox" name="isAnonymous" value="1" ${poll.isAnonymous ? 'checked' : ''}><span class="pn-switch-slider"></span></label>
              </div>
              <div class="pn-foot">
                <a href="/poll/${poll._id}" class="pn-btn pn-btn-ghost">キャンセル</a>
                <button type="submit" class="pn-btn pn-btn-primary">💾 保存する</button>
              </div>
            </form>
          </div>
        </div>
      </div>
      <script>
        document.getElementById('addOptBtn').addEventListener('click', function(){
          const row = document.createElement('div');
          row.className = 'pn-opt-row';
          row.innerHTML = '<span class="pn-opt-handle">⠿</span><input type="text" name="options[]" class="pn-input" placeholder="選択肢を入力"><button type="button" class="pn-opt-remove" onclick="this.parentElement.remove()">✕</button>';
          document.getElementById('optWrap').appendChild(row);
        });
      </script>
    `);
  } catch (err) {
    console.error('投票編集画面取得エラー:', err);
    res.status(500).send('エラーが発生しました');
  }
});

router.post('/poll/:id/edit', requireLogin, async (req, res) => {
  try {
    const poll = await Poll.findById(req.params.id);
    if (!poll) return res.status(404).send('投票が見つかりません');
    if (String(poll.creatorId) !== String(req.session.userId) && !req.session.isAdmin) {
      return res.status(403).send('権限がありません');
    }
    let options = req.body['options[]'] || req.body.options || [];
    if (!Array.isArray(options)) options = [options];
    options = options.map(o => String(o || '').trim()).filter(Boolean);
    if (!req.body.title || !options.length) {
      return res.status(400).send('タイトルと選択肢は必須です');
    }
    // 既存の投票（votedBy）はラベルが一致する選択肢に限り維持する
    const oldVotesByLabel = {};
    (poll.options || []).forEach(o => { oldVotesByLabel[o.label] = o.votedBy || []; });
    poll.title = String(req.body.title).trim();
    poll.description = req.body.description ? String(req.body.description).trim() : '';
    poll.location = req.body.location ? String(req.body.location).trim() : '';
    poll.options = options.map(label => ({ label, votedBy: oldVotesByLabel[label] || [] }));
    poll.allowMultiple = !!req.body.allowMultiple;
    poll.isAnonymous = !!req.body.isAnonymous;
    poll.deadline = req.body.deadline ? new Date(req.body.deadline) : null;
    await poll.save();
    res.redirect(`/poll/${poll._id}`);
  } catch (err) {
    console.error('投票編集エラー:', err);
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
