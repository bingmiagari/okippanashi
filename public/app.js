'use strict';

const deviceId = (() => {
  let id = localStorage.getItem('okip_device');
  if (!id) {
    id = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random());
    localStorage.setItem('okip_device', id);
  }
  return id;
})();

const ageOk = () => localStorage.getItem('okip_age_ok') === '1';

async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json', 'X-Device-Id': deviceId },
    ...opts,
  });
  let data = {};
  try { data = await res.json(); } catch (e) {}
  return { status: res.status, data };
}

// 年齢確認ゲート（HTML側は初期表示＝フェイルクローズ。確認済みの端末だけJSで隠す）
const gate = document.getElementById('ageGate');
gate.hidden = ageOk();
document.getElementById('ageYes').addEventListener('click', () => {
  localStorage.setItem('okip_age_ok', '1');
  gate.hidden = true;
});
document.getElementById('ageNo').addEventListener('click', () => {
  document.getElementById('ageNoMsg').hidden = false;
});

// タブ
document.querySelectorAll('.tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b === btn));
    document.querySelectorAll('.tab-panel').forEach((p) => { p.hidden = p.id !== 'tab-' + btn.dataset.tab; });
    if (btn.dataset.tab === 'admin') initAdmin();
    if (btn.dataset.tab === 'mine') loadMyPosts();
  });
});

// 掲示板
let currentCat = '';

function showCrisis() {
  document.getElementById('crisisBox').hidden = false;
}

async function loadPosts() {
  const { data } = await api('/api/posts' + (currentCat ? '?category=' + encodeURIComponent(currentCat) : ''));
  const list = document.getElementById('postList');
  const stopNotice = document.getElementById('stopNotice');
  stopNotice.hidden = !data.postingStopped;
  document.querySelector('#postForm button[type="submit"]').disabled = !!data.postingStopped;
  list.innerHTML = '';
  document.getElementById('emptyMsg').hidden = data.posts.length > 0;
  for (const p of data.posts) {
    const card = document.createElement('article');
    card.className = 'post-card';
    const remain = p.remainingMinutes >= 60
      ? 'あと約' + Math.floor(p.remainingMinutes / 60) + '時間で表示が消えます'
      : 'あと約' + p.remainingMinutes + '分で表示が消えます';
    card.innerHTML = `
      <div class="post-meta"><span class="chip-static"></span><span class="small"></span></div>
      <p class="post-body"></p>
      <div class="post-actions">
        <button class="btn-empathy"></button>
        <button class="btn-report">通報</button>
      </div>`;
    card.querySelector('.chip-static').textContent = p.category;
    card.querySelector('.post-meta .small').textContent = remain;
    card.querySelector('.post-body').textContent = p.body;
    const empBtn = card.querySelector('.btn-empathy');
    empBtn.textContent = 'わかる ' + p.empathyCount;
    empBtn.classList.toggle('done', p.empathyDone);
    empBtn.addEventListener('click', async () => {
      const r = await api('/api/posts/' + p.id + '/empathy', { method: 'POST', body: '{}' });
      if (r.data.ok) {
        empBtn.textContent = 'わかる ' + r.data.empathyCount;
        empBtn.classList.toggle('done', r.data.empathyDone);
      }
    });
    const repBtn = card.querySelector('.btn-report');
    repBtn.textContent = p.reported ? '通報済み' : '通報';
    repBtn.disabled = p.reported;
    repBtn.addEventListener('click', async () => {
      if (!confirm('この投稿を通報しますか？通報が重なると自動で非表示になります。')) return;
      const r = await api('/api/posts/' + p.id + '/report', { method: 'POST', body: '{}' });
      if (r.data.ok) { repBtn.textContent = '通報済み'; repBtn.disabled = true; loadPosts(); }
    });
    list.appendChild(card);
  }
}

document.getElementById('categoryFilter').addEventListener('click', (e) => {
  const btn = e.target.closest('.chip');
  if (!btn) return;
  document.querySelectorAll('#categoryFilter .chip').forEach((c) => c.classList.toggle('active', c === btn));
  currentCat = btn.dataset.cat;
  loadPosts();
});

const postBody = document.getElementById('postBody');
postBody.addEventListener('input', () => {
  document.getElementById('charCount').textContent = postBody.value.length + ' / 500';
});

document.getElementById('postForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = document.getElementById('postError');
  err.hidden = true;
  document.getElementById('postDone').hidden = true;
  const { status, data } = await api('/api/posts', {
    method: 'POST',
    body: JSON.stringify({
      body: postBody.value,
      category: document.getElementById('postCategory').value,
      ageConfirmed: ageOk(),
    }),
  });
  if (data.selfHarm) showCrisis();
  if (!data.ok) {
    err.textContent = data.message || '投稿できませんでした。';
    err.hidden = false;
    return;
  }
  postBody.value = '';
  document.getElementById('charCount').textContent = '0 / 500';
  // 区切りの演出：静かな完了メッセージと「自分の投稿」への導線を出す
  document.getElementById('postDone').hidden = false;
  loadPosts();
});

document.getElementById('gotoMine').addEventListener('click', () => {
  document.querySelector('.tab[data-tab="mine"]').click();
});

// 自分の投稿（この端末から投稿したものだけ）
async function loadMyPosts() {
  const { data } = await api('/api/my-posts');
  const list = document.getElementById('myPostList');
  list.innerHTML = '';
  const posts = data.posts || [];
  document.getElementById('myEmptyMsg').hidden = posts.length > 0;
  for (const p of posts) {
    const card = document.createElement('article');
    card.className = 'post-card';
    card.innerHTML = `
      <div class="post-meta"><span class="chip-static"></span><span class="small meta"></span></div>
      <p class="post-body"></p>
      <div class="post-actions"><span class="small empathy-line"></span></div>`;
    card.querySelector('.chip-static').textContent = p.category;
    const meta = card.querySelector('.meta');
    const bodyEl = card.querySelector('.post-body');
    if (p.expired) {
      meta.textContent = p.statusLabel;
      bodyEl.textContent = 'この投稿は表示期間を終えて、消えました。';
      bodyEl.classList.add('small');
    } else {
      const remain = p.remainingMinutes >= 60
        ? 'あと約' + Math.floor(p.remainingMinutes / 60) + '時間で表示が消えます'
        : 'あと約' + p.remainingMinutes + '分で表示が消えます';
      meta.textContent = p.statusLabel + '／' + remain;
      bodyEl.textContent = p.body;
    }
    card.querySelector('.empathy-line').textContent = 'わかる ' + p.empathyCount;
    list.appendChild(card);
  }
}

// 運営管理
let adminInited = false;
async function initAdmin() {
  const { data } = await api('/api/admin/auth-status');
  document.getElementById('adminSetup').hidden = data.configured;
  document.getElementById('adminLogin').hidden = !data.configured || data.loggedIn;
  document.getElementById('adminMain').hidden = !data.loggedIn;
  if (data.loggedIn) loadAdmin();
  adminInited = true;
}

async function loadAdmin() {
  const ov = (await api('/api/admin/overview')).data;
  const items = [
    ['今日の投稿', ov.todayPosts], ['表示中', ov.visiblePosts], ['全投稿', ov.totalPosts],
    ['通報あり', ov.reportedPosts], ['自動非表示', ov.autoHiddenPosts], ['運営非表示', ov.hiddenPosts],
    ['自傷フラグ', ov.selfHarmPosts], ['未対応の依頼', ov.openRequests || 0],
  ];
  document.getElementById('overview').innerHTML = items
    .map(([k, v]) => `<div class="ov-item"><div class="ov-num">${v}</div><div class="ov-label">${k}</div></div>`).join('');

  // 異常検知の警告バナー（通報の急増など。自動では止めない）
  const alertBox = document.getElementById('adminAlert');
  if (ov.alerts && ov.alerts.length) {
    alertBox.innerHTML = '';
    for (const a of ov.alerts) {
      const d = document.createElement('div');
      d.textContent = '⚠ ' + a.message;
      alertBox.appendChild(d);
    }
    alertBox.hidden = false;
  } else {
    alertBox.hidden = true;
  }

  // 運営者への通知（Webhook）の設定状態
  const notifyEl = document.getElementById('notifyStatus');
  if (notifyEl) {
    notifyEl.textContent = ov.notifyConfigured
      ? '運営者への通知（Webhook）は設定されています。通報の急増と自傷フラグ付き投稿をお知らせします。'
      : '運営者への通知（Webhook）は未設定です。通報の急増などは、この画面の警告表示のみでお知らせします（設定方法はREADME参照）。';
  }

  // 週次サマリー（自動集計）
  if (ov.weekly) {
    const wItems = [
      ['今週の投稿', ov.weekly.posts], ['今週の通報', ov.weekly.reports],
      ['今週の非表示', ov.weekly.hidden], ['今週のわかる', ov.weekly.empathy],
    ];
    document.getElementById('weeklySummary').innerHTML = wItems
      .map(([k, v]) => `<div class="ov-item"><div class="ov-num">${v}</div><div class="ov-label">${k}</div></div>`).join('');
  }

  const killBtn = document.getElementById('killBtn');
  killBtn.textContent = ov.killSwitch ? '新規投稿を再開する' : '新規投稿を止める';
  killBtn.dataset.on = ov.killSwitch ? '1' : '';

  const st = document.getElementById('adminStatusFilter').value;
  const cat = document.getElementById('adminCatFilter').value;
  const q = new URLSearchParams();
  if (st) q.set('status', st);
  if (cat) q.set('category', cat);
  const posts = (await api('/api/admin/posts?' + q.toString())).data.posts || [];
  const wrap = document.getElementById('adminPostList');
  wrap.innerHTML = '';
  for (const p of posts) {
    const div = document.createElement('div');
    div.className = 'admin-post';
    div.innerHTML = `
      <div class="post-meta"><span class="chip-static"></span><span class="small meta2"></span></div>
      <p class="post-body"></p>
      <div class="post-actions">
        <button data-act="hide" class="btn-ghost">非表示</button>
        <button data-act="restore" class="btn-ghost">表示に戻す</button>
        <button data-act="delete" class="btn-danger">完全削除</button>
      </div>`;
    div.querySelector('.chip-static').textContent = p.category;
    div.querySelector('.meta2').textContent =
      `${new Date(p.createdAt).toLocaleString('ja-JP')}／状態: ${p.status}${p.expired ? '（期限切れ）' : ''}／通報: ${p.reportCount}／わかる: ${p.empathyCount}${p.selfHarm ? '／自傷フラグ' : ''}`;
    div.querySelector('.post-body').textContent = p.body;
    div.querySelectorAll('button[data-act]').forEach((b) => {
      b.addEventListener('click', async () => {
        if (b.dataset.act === 'delete' && !confirm('この投稿を完全に削除しますか？元に戻せません。')) return;
        await api(`/api/admin/posts/${p.id}/${b.dataset.act}`, { method: 'POST', body: '{}' });
        loadAdmin();
      });
    });
    wrap.appendChild(div);
  }

  // 窓口の依頼（削除依頼・問い合わせフォーム）
  const reqs = (await api('/api/admin/requests')).data.requests || [];
  const reqWrap = document.getElementById('adminRequests');
  reqWrap.innerHTML = '';
  if (!reqs.length) {
    reqWrap.innerHTML = '<p class="small">まだ依頼はありません。</p>';
  }
  for (const r of reqs) {
    const div = document.createElement('div');
    div.className = 'admin-post';
    div.innerHTML = `
      <div class="post-meta"><span class="chip-static"></span><span class="status-badge"></span></div>
      <p class="small meta2"></p>
      <p class="post-body"></p>
      <p class="small mail-line"></p>
      <div class="post-actions">
        <button data-act="toggle" class="btn-ghost"></button>
      </div>`;
    div.querySelector('.chip-static').textContent = r.kind;
    const badge = div.querySelector('.status-badge');
    badge.textContent = r.status === 'done' ? '対応済み' : '未対応';
    badge.classList.toggle('open', r.status !== 'done');
    div.querySelector('.meta2').textContent =
      `${new Date(r.createdAt).toLocaleString('ja-JP')}${r.targetInfo ? '／対象: ' + r.targetInfo : ''}`;
    div.querySelector('.post-body').textContent = r.body;
    const mailLine = div.querySelector('.mail-line');
    mailLine.textContent = '返信先: ';
    const mailLink = document.createElement('a');
    mailLink.href = 'mailto:' + r.email;
    mailLink.textContent = r.email;
    mailLine.appendChild(mailLink);
    const toggleBtn = div.querySelector('button[data-act="toggle"]');
    toggleBtn.textContent = r.status === 'done' ? '未対応に戻す' : '対応済みにする';
    toggleBtn.addEventListener('click', async () => {
      await api(`/api/admin/requests/${r.id}/status`, {
        method: 'POST',
        body: JSON.stringify({ status: r.status === 'done' ? 'open' : 'done' }),
      });
      loadAdmin();
    });
    reqWrap.appendChild(div);
  }

  const logs = (await api('/api/admin/logs')).data.logs || [];
  document.getElementById('adminLogs').innerHTML = logs
    .map((l) => `<div>${new Date(l.at).toLocaleString('ja-JP')}｜${escapeHtml(l.action)}｜${escapeHtml(l.detail)}</div>`).join('') || 'まだ記録がありません。';
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

document.getElementById('setupBtn').addEventListener('click', async () => {
  const err = document.getElementById('setupError');
  const p1 = document.getElementById('setupPass').value;
  const p2 = document.getElementById('setupPass2').value;
  if (p1 !== p2) { err.textContent = 'パスコードが一致しません。'; err.hidden = false; return; }
  const { data } = await api('/api/admin/setup', { method: 'POST', body: JSON.stringify({ passcode: p1 }) });
  if (!data.ok) { err.textContent = data.message; err.hidden = false; return; }
  initAdmin();
});

document.getElementById('loginBtn').addEventListener('click', async () => {
  const err = document.getElementById('loginError');
  const { data } = await api('/api/admin/login', {
    method: 'POST',
    body: JSON.stringify({ passcode: document.getElementById('loginPass').value }),
  });
  if (!data.ok) { err.textContent = data.message; err.hidden = false; return; }
  initAdmin();
});

document.getElementById('logoutBtn').addEventListener('click', async () => {
  await api('/api/admin/logout', { method: 'POST', body: '{}' });
  initAdmin();
});

document.getElementById('killBtn').addEventListener('click', async (e) => {
  const on = e.currentTarget.dataset.on === '1';
  await api('/api/admin/kill-switch', { method: 'POST', body: JSON.stringify({ on: !on }) });
  loadAdmin();
  loadPosts();
});

document.getElementById('adminReload').addEventListener('click', loadAdmin);
document.getElementById('adminStatusFilter').addEventListener('change', loadAdmin);
document.getElementById('adminCatFilter').addEventListener('change', loadAdmin);

document.getElementById('backupBtn').addEventListener('click', async () => {
  const msg = document.getElementById('backupMsg');
  try {
    const res = await fetch('/api/admin/backup');
    if (!res.ok) throw new Error('failed');
    const blob = await res.blob();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'okippanashi-backup-' + new Date().toISOString().slice(0, 10) + '.json';
    a.click();
    URL.revokeObjectURL(a.href);
    msg.textContent = 'バックアップをダウンロードしました。';
  } catch (e) {
    msg.textContent = 'バックアップの取得に失敗しました。';
  }
  msg.hidden = false;
});

document.getElementById('cleanupBtn').addEventListener('click', async () => {
  const msg = document.getElementById('backupMsg');
  const { data } = await api('/api/admin/cleanup', { method: 'POST', body: '{}' });
  msg.textContent = data.ok
    ? `自動整理を実行しました（投稿${data.posts}件・対応履歴${data.logs}件を削除${data.backup ? '、バックアップ作成済み' : ''}）。`
    : '自動整理を実行できませんでした。';
  msg.hidden = false;
  loadAdmin();
});

document.getElementById('changePassBtn').addEventListener('click', async () => {
  const msg = document.getElementById('changePassMsg');
  const { data } = await api('/api/admin/change-passcode', {
    method: 'POST',
    body: JSON.stringify({
      current: document.getElementById('curPass').value,
      next: document.getElementById('newPass').value,
    }),
  });
  msg.textContent = data.ok ? 'パスコードを変更しました。' : (data.message || '変更できませんでした。');
  msg.hidden = false;
});

loadPosts();
