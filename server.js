'use strict';

// おきっぱなし 公開用アプリ（依存ゼロ・Node.js標準ライブラリのみ）
// 起動: node server.js （PORT環境変数でポート指定、既定3000）

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const store = require('./lib/store');
const automation = require('./lib/automation');
const notify = require('./lib/notify');
const { checkPost, CRISIS_RESOURCES } = require('./lib/filters');

const PUBLIC_DIR = path.join(__dirname, 'public');
const PORT = process.env.PORT || 3000;
const DAY_MS = 24 * 60 * 60 * 1000;
const REPORT_HIDE_THRESHOLD = 3;
const CATEGORIES = ['仕事', '家族', 'お金', '恋愛', '自分自身', 'その他'];

const sessions = new Map(); // token -> expiresAt

// ログイン試行のスロットル（パスコード総当たり対策）
// 同一接続元から LOGIN_MAX_FAILS 回連続で失敗したら LOGIN_LOCK_MS の間ロックする
const LOGIN_MAX_FAILS = 5;
const LOGIN_LOCK_MS = 10 * 60 * 1000;
const loginAttempts = new Map(); // key -> { fails, lockedUntil }

function loginKey(req) {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || (req.socket && req.socket.remoteAddress) || 'unknown';
}

function loginLocked(req) {
  const rec = loginAttempts.get(loginKey(req));
  return !!(rec && rec.lockedUntil && rec.lockedUntil > Date.now());
}

function recordLoginFail(req) {
  const key = loginKey(req);
  const rec = loginAttempts.get(key) || { fails: 0, lockedUntil: 0 };
  rec.fails += 1;
  if (rec.fails >= LOGIN_MAX_FAILS) {
    rec.lockedUntil = Date.now() + LOGIN_LOCK_MS;
    rec.fails = 0;
  }
  loginAttempts.set(key, rec);
}

function recordLoginSuccess(req) {
  loginAttempts.delete(loginKey(req));
}

// 全レスポンスに付ける基本的なセキュリティヘッダー
function setSecurityHeaders(req, res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  if (!String(req.url || '').startsWith('/api/')) {
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; " +
      "frame-ancestors 'none'; base-uri 'self'; form-action 'self'"
    );
  }
}

function uid() {
  return crypto.randomBytes(9).toString('base64url');
}

function nowIso() {
  return new Date().toISOString();
}

function addLog(action, detail) {
  const s = store.getState();
  s.logs.unshift({ id: uid(), at: nowIso(), action, detail: detail || '' });
  if (s.logs.length > 1000) s.logs.length = 1000;
}

function hashPasscode(passcode, salt) {
  return crypto.scryptSync(passcode, salt, 64).toString('hex');
}

function validPasscodeFormat(p) {
  return typeof p === 'string' && p.length >= 8 && /[A-Za-z]/.test(p) && /[0-9]/.test(p);
}

function verifyPasscode(p) {
  const s = store.getState();
  if (!s.settings.passHash) return false;
  const h = hashPasscode(p, s.settings.passSalt);
  return crypto.timingSafeEqual(Buffer.from(h, 'hex'), Buffer.from(s.settings.passHash, 'hex'));
}

function isAdminConfigured() {
  return !!store.getState().settings.passHash;
}

function createSession(req, res) {
  const token = crypto.randomBytes(24).toString('base64url');
  sessions.set(token, Date.now() + 12 * 60 * 60 * 1000);
  // HTTPSで公開されている場合（Render等のプロキシ経由）は Secure 属性も付ける
  const secure = req && req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  res.setHeader('Set-Cookie', `okip_admin=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=43200${secure}`);
}

function sessionToken(req) {
  const cookie = req.headers.cookie || '';
  const m = cookie.match(/(?:^|;\s*)okip_admin=([^;]+)/);
  return m ? m[1] : null;
}

function destroySession(req) {
  const token = sessionToken(req);
  if (token) sessions.delete(token);
}

function isAdmin(req) {
  const token = sessionToken(req);
  if (!token) return false;
  const exp = sessions.get(token);
  if (!exp || exp < Date.now()) return false;
  return true;
}

function publicPost(p, deviceId) {
  const remainingMs = Math.max(0, p.createdAt + DAY_MS - Date.now());
  return {
    id: p.id,
    body: p.body,
    category: p.category,
    createdAt: new Date(p.createdAt).toISOString(),
    remainingMinutes: Math.ceil(remainingMs / 60000),
    empathyCount: p.empathyDevices.length,
    empathyDone: deviceId ? p.empathyDevices.includes(deviceId) : false,
    reported: deviceId ? p.reportDevices.includes(deviceId) : false,
  };
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}

const MAX_BODY_BYTES = 100 * 1024; // リクエストボディの上限（バイト数）

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        // 上限を超えた分は読み捨てて、最後に413で返す
        tooLarge = true;
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (tooLarge) {
        const err = new Error('payload too large');
        err.statusCode = 413;
        return reject(err);
      }
      const data = Buffer.concat(chunks).toString('utf8');
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); } catch (e) { resolve({}); }
    });
    req.on('error', reject);
  });
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function serveStatic(req, res, urlPath) {
  let rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\//, '');
  if (rel === 'terms') rel = 'terms.html';
  if (rel === 'privacy') rel = 'privacy.html';
  if (rel === 'contact') rel = 'contact.html';
  if (rel === 'anshin') rel = 'anshin.html';
  const file = path.join(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end('forbidden'); }
  fs.readFile(file, (err, buf) => {
    if (err) {
      // 存在しないページは、真っ白や素のテキストではなく404ページを返す
      return fs.readFile(path.join(PUBLIC_DIR, '404.html'), (e2, page) => {
        if (e2) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('not found'); }
        res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(page);
      });
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(buf);
  });
}

function serveErrorPage(res) {
  fs.readFile(path.join(PUBLIC_DIR, '500.html'), (err, page) => {
    if (res.headersSent) return;
    if (err) { res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('server error'); }
    res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(page);
  });
}

async function handleApi(req, res, url) {
  const s = store.getState();
  const deviceId = req.headers['x-device-id'] || '';
  const parts = url.pathname.split('/').filter(Boolean); // ['api', ...]

  // 公開ステータス（キルスイッチ）
  if (req.method === 'GET' && url.pathname === '/api/status') {
    return sendJson(res, 200, { postingStopped: !!s.settings.killSwitch });
  }

  // 投稿一覧（表示中のみ・24時間以内）
  if (req.method === 'GET' && url.pathname === '/api/posts') {
    const cat = url.searchParams.get('category') || '';
    const list = s.posts
      .filter((p) => p.status === 'visible' && Date.now() - p.createdAt < DAY_MS)
      .filter((p) => !cat || p.category === cat)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((p) => publicPost(p, deviceId));
    return sendJson(res, 200, { posts: list, postingStopped: !!s.settings.killSwitch });
  }

  // 自分の投稿（この端末から投稿したものだけを厳密に返す。他の端末の投稿は一切含めない）
  if (req.method === 'GET' && url.pathname === '/api/my-posts') {
    if (!deviceId) return sendJson(res, 200, { posts: [] });
    const mine = s.posts
      .filter((p) => p.authorDevice && p.authorDevice === deviceId)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((p) => {
        const expired = Date.now() - p.createdAt >= DAY_MS;
        if (expired) {
          // 表示期間を過ぎた投稿は本文を出さない（設計通り消える）
          return {
            id: p.id,
            category: p.category,
            createdAt: new Date(p.createdAt).toISOString(),
            expired: true,
            status: 'gone',
            statusLabel: '消えました',
            body: null,
            empathyCount: p.empathyDevices.length,
            remainingMinutes: 0,
          };
        }
        const hidden = p.status !== 'visible';
        return {
          id: p.id,
          category: p.category,
          createdAt: new Date(p.createdAt).toISOString(),
          expired: false,
          status: hidden ? 'hidden' : 'visible',
          statusLabel: hidden ? '非表示' : '表示中',
          body: p.body,
          empathyCount: p.empathyDevices.length,
          remainingMinutes: Math.ceil((p.createdAt + DAY_MS - Date.now()) / 60000),
        };
      });
    return sendJson(res, 200, { posts: mine });
  }

  // 投稿作成
  if (req.method === 'POST' && url.pathname === '/api/posts') {
    if (s.settings.killSwitch) {
      return sendJson(res, 403, { ok: false, message: '現在、新規投稿を一時停止しています。' });
    }
    const body = await readBody(req);
    const text = String(body.body || '').trim();
    const category = CATEGORIES.includes(body.category) ? body.category : 'その他';
    if (!body.ageConfirmed) {
      return sendJson(res, 400, { ok: false, message: '年齢確認が必要です。' });
    }
    if (!text) return sendJson(res, 400, { ok: false, message: '本文が空です。' });
    if (text.length > 500) return sendJson(res, 400, { ok: false, message: '500文字までです。' });
    // 荒らし・スパム対策（同一端末の連続投稿／同一文面の繰り返し）
    const dKey = automation.deviceKey(req, deviceId);
    const spam = automation.checkSpam(s, dKey, text);
    if (spam.blocked) {
      return sendJson(res, spam.status || 429, { ok: false, message: spam.reason });
    }
    const chk = checkPost(text);
    if (chk.blocked) {
      return sendJson(res, 422, { ok: false, message: chk.reason, selfHarm: !!chk.selfHarm, resources: chk.selfHarm ? CRISIS_RESOURCES : undefined });
    }
    const post = {
      id: uid(),
      body: text,
      category,
      createdAt: Date.now(),
      status: 'visible',
      empathyDevices: [],
      reportDevices: [],
      selfHarm: !!chk.selfHarm,
      // 投稿した端末のID（「自分の投稿」画面で本人の投稿だけを絞り込むためだけに使う。
      // 公開用データや管理画面には出さない）
      authorDevice: deviceId || null,
    };
    s.posts.unshift(post);
    automation.recordPost(s, dKey, text);
    automation.recordEvent(s, 'post');
    await store.persist();
    // 自傷フラグが付いた投稿は運営者へ通知する（本文は送らない。未設定なら何もしない）
    if (post.selfHarm) {
      notify.notify('self_harm', {}).catch(() => {});
    }
    return sendJson(res, 201, {
      ok: true,
      post: publicPost(post, deviceId),
      selfHarm: !!chk.selfHarm,
      resources: chk.selfHarm ? CRISIS_RESOURCES : undefined,
    });
  }

  // わかる（端末ごと1回・トグル）
  const empathyMatch = url.pathname.match(/^\/api\/posts\/([^/]+)\/empathy$/);
  if (req.method === 'POST' && empathyMatch) {
    const p = s.posts.find((x) => x.id === empathyMatch[1]);
    if (!p) return sendJson(res, 404, { ok: false, message: '投稿が見つかりません。' });
    if (!deviceId) return sendJson(res, 400, { ok: false, message: '端末IDが必要です。' });
    const i = p.empathyDevices.indexOf(deviceId);
    if (i >= 0) p.empathyDevices.splice(i, 1); else { p.empathyDevices.push(deviceId); automation.recordEvent(s, 'empathy'); }
    await store.persist();
    return sendJson(res, 200, { ok: true, empathyCount: p.empathyDevices.length, empathyDone: i < 0 });
  }

  // 通報（端末ごと1回・3件で自動非表示）
  const reportMatch = url.pathname.match(/^\/api\/posts\/([^/]+)\/report$/);
  if (req.method === 'POST' && reportMatch) {
    const p = s.posts.find((x) => x.id === reportMatch[1]);
    if (!p) return sendJson(res, 404, { ok: false, message: '投稿が見つかりません。' });
    if (!deviceId) return sendJson(res, 400, { ok: false, message: '端末IDが必要です。' });
    if (!p.reportDevices.includes(deviceId)) {
      p.reportDevices.push(deviceId);
      automation.recordEvent(s, 'report');
      if (p.reportDevices.length >= REPORT_HIDE_THRESHOLD && p.status === 'visible') {
        p.status = 'auto_hidden';
        automation.recordEvent(s, 'hide');
        addLog('自動非表示', `通報${REPORT_HIDE_THRESHOLD}件到達のため自動非表示（投稿ID: ${p.id}）`);
      }
      await store.persist();
      // 通報が異常検知の閾値に達したら運営者へ通知する（本文は送らない。未設定なら何もしない）
      const spike = automation.getAlerts(s).find((a) => a.type === 'report_spike');
      if (spike) {
        notify.notify('report_spike', { count: spike.count }).catch(() => {});
      }
    }
    return sendJson(res, 200, { ok: true });
  }

  // 窓口フォーム（削除依頼・発信者情報開示の相談・その他問い合わせ）
  const CONTACT_KINDS = ['削除依頼', '発信者情報開示の相談', 'その他問い合わせ'];
  if (req.method === 'POST' && url.pathname === '/api/contact') {
    const body = await readBody(req);
    const kind = CONTACT_KINDS.includes(body.kind) ? body.kind : null;
    const targetInfo = String(body.targetInfo || '').trim().slice(0, 500);
    const text = String(body.body || '').trim();
    const email = String(body.email || '').trim();
    if (!kind) return sendJson(res, 400, { ok: false, message: '種類を選んでください。' });
    if (!text) return sendJson(res, 400, { ok: false, message: '内容を入力してください。' });
    if (text.length > 2000) return sendJson(res, 400, { ok: false, message: '内容は2000文字までです。' });
    if (email.length > 200 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return sendJson(res, 400, { ok: false, message: '返信先メールアドレスの形式が正しくありません。' });
    }
    // スパム対策（同一端末からの短時間の連続送信・短期間の大量送信を制限）
    const dKey = automation.deviceKey(req, deviceId);
    const spam = automation.checkContactSpam(s, dKey);
    if (spam.blocked) {
      return sendJson(res, spam.status || 429, { ok: false, message: spam.reason });
    }
    automation.ensureShape(s);
    const entry = {
      id: uid(),
      kind,
      targetInfo,
      body: text,
      email,
      createdAt: Date.now(),
      status: 'open',
    };
    s.requests.unshift(entry);
    automation.recordContact(s, dKey);
    addLog('窓口依頼受付', `種類: ${kind}（依頼ID: ${entry.id}）`);
    await store.persist();
    return sendJson(res, 201, { ok: true });
  }

  // ===== 運営管理 =====
  if (url.pathname === '/api/admin/auth-status') {
    return sendJson(res, 200, { configured: isAdminConfigured(), loggedIn: isAdmin(req) });
  }

  if (req.method === 'POST' && url.pathname === '/api/admin/setup') {
    if (isAdminConfigured()) return sendJson(res, 409, { ok: false, message: 'パスコードは設定済みです。' });
    const body = await readBody(req);
    if (!validPasscodeFormat(body.passcode)) {
      return sendJson(res, 400, { ok: false, message: 'パスコードは8文字以上で、英字と数字の両方を含めてください。' });
    }
    const salt = crypto.randomBytes(16).toString('hex');
    s.settings.passSalt = salt;
    s.settings.passHash = hashPasscode(body.passcode, salt);
    addLog('パスコード初回設定', '運営パスコードが設定されました');
    await store.persist();
    createSession(req, res);
    return sendJson(res, 200, { ok: true });
  }

  if (req.method === 'POST' && url.pathname === '/api/admin/login') {
    const body = await readBody(req);
    if (!isAdminConfigured()) return sendJson(res, 409, { ok: false, message: 'パスコードが未設定です。初回設定をしてください。' });
    if (loginLocked(req)) {
      return sendJson(res, 429, { ok: false, message: 'ログイン試行が続いたため、しばらくおいてから再度お試しください。' });
    }
    if (!verifyPasscode(String(body.passcode || ''))) {
      recordLoginFail(req);
      return sendJson(res, 401, { ok: false, message: '運営パスコードが違います。' });
    }
    recordLoginSuccess(req);
    createSession(req, res);
    return sendJson(res, 200, { ok: true });
  }

  if (req.method === 'POST' && url.pathname === '/api/admin/logout') {
    destroySession(req); // サーバー側のセッションも破棄する（Cookieを消すだけでは不十分）
    res.setHeader('Set-Cookie', 'okip_admin=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0');
    return sendJson(res, 200, { ok: true });
  }

  if (url.pathname.startsWith('/api/admin/')) {
    if (!isAdmin(req)) return sendJson(res, 401, { ok: false, message: '運営ログインが必要です。' });

    if (req.method === 'GET' && url.pathname === '/api/admin/overview') {
      const today = new Date(); today.setHours(0, 0, 0, 0);
      return sendJson(res, 200, {
        todayPosts: s.posts.filter((p) => p.createdAt >= today.getTime()).length,
        visiblePosts: s.posts.filter((p) => p.status === 'visible' && Date.now() - p.createdAt < DAY_MS).length,
        totalPosts: s.posts.length,
        reportedPosts: s.posts.filter((p) => p.reportDevices.length > 0).length,
        autoHiddenPosts: s.posts.filter((p) => p.status === 'auto_hidden').length,
        hiddenPosts: s.posts.filter((p) => p.status === 'hidden').length,
        selfHarmPosts: s.posts.filter((p) => p.selfHarm).length,
        openRequests: (s.requests || []).filter((r) => r.status === 'open').length,
        notifyConfigured: notify.notifyEnabled(),
        killSwitch: !!s.settings.killSwitch,
        weekly: automation.weeklySummary(s),
        alerts: automation.getAlerts(s),
        retentionDays: automation.retentionDays(),
      });
    }

    if (req.method === 'GET' && url.pathname === '/api/admin/posts') {
      const status = url.searchParams.get('status') || '';
      const cat = url.searchParams.get('category') || '';
      const list = s.posts
        .filter((p) => !status || p.status === status)
        .filter((p) => !cat || p.category === cat)
        .sort((a, b) => (b.reportDevices.length - a.reportDevices.length) || (b.createdAt - a.createdAt))
        .map((p) => ({
          id: p.id, body: p.body, category: p.category,
          createdAt: new Date(p.createdAt).toISOString(),
          expired: Date.now() - p.createdAt >= DAY_MS,
          status: p.status,
          reportCount: p.reportDevices.length,
          empathyCount: p.empathyDevices.length,
          selfHarm: !!p.selfHarm,
        }));
      return sendJson(res, 200, { posts: list });
    }

    const adminPostMatch = url.pathname.match(/^\/api\/admin\/posts\/([^/]+)\/(hide|restore|delete)$/);
    if (req.method === 'POST' && adminPostMatch) {
      const idx = s.posts.findIndex((x) => x.id === adminPostMatch[1]);
      if (idx < 0) return sendJson(res, 404, { ok: false, message: '投稿が見つかりません。' });
      const p = s.posts[idx];
      const act = adminPostMatch[2];
      if (act === 'hide') { p.status = 'hidden'; automation.recordEvent(s, 'hide'); addLog('非表示', `運営判断で非表示（投稿ID: ${p.id}）`); }
      if (act === 'restore') { p.status = 'visible'; addLog('表示に戻す', `非表示を解除（投稿ID: ${p.id}）`); }
      if (act === 'delete') { s.posts.splice(idx, 1); addLog('完全削除', `投稿を完全削除（投稿ID: ${p.id}）`); }
      await store.persist();
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && url.pathname === '/api/admin/kill-switch') {
      const body = await readBody(req);
      s.settings.killSwitch = !!body.on;
      addLog(body.on ? 'キルスイッチON' : 'キルスイッチOFF', body.on ? '新規投稿の受付を停止' : '新規投稿の受付を再開');
      await store.persist();
      return sendJson(res, 200, { ok: true, killSwitch: s.settings.killSwitch });
    }

    // 窓口フォームの依頼一覧（新しい順）
    if (req.method === 'GET' && url.pathname === '/api/admin/requests') {
      const list = (s.requests || []).map((r) => ({
        id: r.id,
        kind: r.kind,
        targetInfo: r.targetInfo || '',
        body: r.body,
        email: r.email,
        createdAt: new Date(r.createdAt).toISOString(),
        status: r.status,
      }));
      return sendJson(res, 200, { requests: list });
    }

    // 窓口依頼のステータス切替（未対応／対応済み）。対応履歴にも記録する
    const requestStatusMatch = url.pathname.match(/^\/api\/admin\/requests\/([^/]+)\/status$/);
    if (req.method === 'POST' && requestStatusMatch) {
      const entry = (s.requests || []).find((x) => x.id === requestStatusMatch[1]);
      if (!entry) return sendJson(res, 404, { ok: false, message: '依頼が見つかりません。' });
      const body = await readBody(req);
      const next = body.status === 'done' ? 'done' : 'open';
      entry.status = next;
      addLog(next === 'done' ? '窓口依頼対応済み' : '窓口依頼を未対応に戻す', `種類: ${entry.kind}（依頼ID: ${entry.id}）`);
      await store.persist();
      return sendJson(res, 200, { ok: true, status: next });
    }

    if (req.method === 'GET' && url.pathname === '/api/admin/logs') {
      return sendJson(res, 200, { logs: s.logs.slice(0, 200) });
    }

    // データのバックアップ（現在の状態全体をJSONでダウンロード）
    // パスコードのハッシュ・ソルトは漏れた時の被害が大きいため、バックアップには含めない
    if (req.method === 'GET' && url.pathname === '/api/admin/backup') {
      const filename = 'okippanashi-backup-' + new Date().toISOString().slice(0, 10) + '.json';
      const exportState = JSON.parse(JSON.stringify(s));
      if (exportState.settings) {
        delete exportState.settings.passHash;
        delete exportState.settings.passSalt;
      }
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': 'attachment; filename="' + filename + '"',
      });
      return res.end(JSON.stringify(exportState, null, 2));
    }

    // 記録の自動整理を手動で今すぐ実行
    if (req.method === 'POST' && url.pathname === '/api/admin/cleanup') {
      const result = await automation.runCleanup();
      return sendJson(res, 200, { ok: true, ...result });
    }

    if (req.method === 'POST' && url.pathname === '/api/admin/change-passcode') {
      const body = await readBody(req);
      if (!verifyPasscode(String(body.current || ''))) {
        return sendJson(res, 401, { ok: false, message: '現在のパスコードが違います。' });
      }
      if (!validPasscodeFormat(body.next)) {
        return sendJson(res, 400, { ok: false, message: '新しいパスコードは8文字以上で、英字と数字の両方を含めてください。' });
      }
      const salt = crypto.randomBytes(16).toString('hex');
      s.settings.passSalt = salt;
      s.settings.passHash = hashPasscode(body.next, salt);
      addLog('パスコード変更', '運営パスコードが変更されました');
      await store.persist();
      return sendJson(res, 200, { ok: true });
    }
  }

  return sendJson(res, 404, { ok: false, message: 'not found' });
}

async function main() {
  await store.init();
  automation.ensureShape(store.getState());
  // 記録の自動整理：起動時と1日1回実行する
  automation.runCleanup().catch((e) => console.error('cleanup failed:', e.message));
  const cleanupTimer = setInterval(() => {
    automation.runCleanup().catch((e) => console.error('cleanup failed:', e.message));
  }, DAY_MS);
  if (cleanupTimer.unref) cleanupTimer.unref();
  const server = http.createServer(async (req, res) => {
    try {
      setSecurityHeaders(req, res);
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
      if (req.method !== 'GET') { res.writeHead(405); return res.end(); }
      return serveStatic(req, res, url.pathname);
    } catch (e) {
      console.error(e);
      if (res.headersSent) return;
      if (e && e.statusCode === 413) {
        return sendJson(res, 413, { ok: false, message: '送信データが大きすぎます。' });
      }
      const urlPath = String(req.url || '');
      if (!urlPath.startsWith('/api/') && req.method === 'GET') return serveErrorPage(res);
      return sendJson(res, 500, { ok: false, message: 'server error' });
    }
  });
  server.listen(PORT, () => {
    console.log(`okippanashi listening on port ${PORT} (storage: ${store.useTurso ? 'Turso' : 'local file'})`);
    if (!store.useTurso) {
      console.warn('警告: Turso未設定のためローカルファイル保存です。再起動でディスクが初期化される環境（Render無料枠など）では、投稿・設定・パスコードがすべて消えます。公開時は必ず Turso を設定してください。');
    }
  });
}

main();
