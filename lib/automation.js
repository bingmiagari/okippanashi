'use strict';

// 運営の手間を減らす自動化モジュール
// - 荒らし・スパム対策：同一端末からの連続投稿の制限／同一文面の繰り返し検出
// - 記録の自動整理：保持期間を過ぎた投稿・対応履歴を自動削除（削除前に世代バックアップ）
// - 異常検知：通報の急増を検知して管理画面に警告を出す（キルスイッチは自動で入れない。最終判断は運営者）
// - 週次サマリー：今週の投稿数・通報数・非表示数・わかる数を自動集計
//
// 閾値はこのファイル冒頭の定数で調整できます（環境変数で上書きも可能）。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const store = require('./store');

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

function envInt(name, def) {
  const v = parseInt(process.env[name], 10);
  return Number.isFinite(v) && v >= 0 ? v : def;
}

// ===== 調整可能な定数 =====
// 同一端末からの再投稿までの最小間隔（既定：1分）。この間隔内の再投稿は制限します。
const POST_MIN_INTERVAL_MS = envInt('OKIP_POST_MIN_INTERVAL_MS', 60 * 1000);
// 同一文面の繰り返しとみなす期間（既定：24時間）。同一端末から同じ文面はこの期間ブロックします。
const DUPLICATE_WINDOW_MS = envInt('OKIP_DUPLICATE_WINDOW_MS', DAY_MS);
// 通報急増の警告しきい値（既定：直近1時間に通報10件以上で警告）。
const REPORT_SPIKE_THRESHOLD = envInt('OKIP_REPORT_SPIKE_THRESHOLD', 10);
const REPORT_SPIKE_WINDOW_MS = envInt('OKIP_REPORT_SPIKE_WINDOW_MS', HOUR_MS);
// 窓口フォーム（削除依頼・問い合わせ）の連続送信制限。
// 同一端末からの再送信までの最小間隔（既定：1分）。
const CONTACT_MIN_INTERVAL_MS = envInt('OKIP_CONTACT_MIN_INTERVAL_MS', 60 * 1000);
// 同一端末から送信できる件数の上限（既定：検出期間内に3件まで）。
const CONTACT_MAX_PER_WINDOW = envInt('OKIP_CONTACT_MAX_PER_WINDOW', 3);
const CONTACT_WINDOW_MS = envInt('OKIP_CONTACT_WINDOW_MS', HOUR_MS);
// 世代バックアップの保持数（data/backups 内）。
const BACKUP_GENERATIONS = 3;
// イベント記録の上限（週次集計・異常検知用。古いものから自動整理でも削除）。
const EVENTS_CAP = 10000;

// 保持期間（日）。環境変数 RETENTION_DAYS で変更可。既定90日は「要決定の仮置き」です。
function retentionDays() {
  const v = parseInt(process.env.RETENTION_DAYS, 10);
  return Number.isFinite(v) && v >= 0 ? v : 90;
}

function uid() {
  return crypto.randomBytes(9).toString('base64url');
}

// 旧データ（events / devicePosts 等が無い db.json）でも動くように形をそろえる
function ensureShape(s) {
  if (!Array.isArray(s.events)) s.events = [];
  if (!s.devicePosts || typeof s.devicePosts !== 'object' || Array.isArray(s.devicePosts)) s.devicePosts = {};
  if (!Array.isArray(s.requests)) s.requests = [];
  if (!s.contactLog || typeof s.contactLog !== 'object' || Array.isArray(s.contactLog)) s.contactLog = {};
  if (!s.notifyState || typeof s.notifyState !== 'object' || Array.isArray(s.notifyState)) s.notifyState = {};
  return s;
}

function deviceKey(req, deviceId) {
  if (deviceId) return 'dev:' + deviceId;
  const ip = (req && req.socket && req.socket.remoteAddress) || 'unknown';
  return 'ip:' + ip;
}

function normalizeText(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

function textHash(text) {
  return crypto.createHash('sha256').update(normalizeText(text)).digest('hex');
}

function pruneDeviceHistory(s, key) {
  const hist = (s.devicePosts[key] || []).filter((e) => Date.now() - e.at < DUPLICATE_WINDOW_MS);
  if (hist.length) s.devicePosts[key] = hist; else delete s.devicePosts[key];
  return hist;
}

// 投稿前のスパム判定。{blocked, reason, status} を返す
function checkSpam(s, key, text) {
  const hist = pruneDeviceHistory(s, key);
  if (!hist.length) return { blocked: false };
  const now = Date.now();
  const lastAt = Math.max.apply(null, hist.map((e) => e.at));
  if (now - lastAt < POST_MIN_INTERVAL_MS) {
    const remainSec = Math.ceil((POST_MIN_INTERVAL_MS - (now - lastAt)) / 1000);
    return {
      blocked: true,
      status: 429,
      reason: '短時間に連続して投稿できません。あと' + remainSec + '秒ほどおいてから投稿してください。',
    };
  }
  const h = textHash(text);
  if (hist.some((e) => e.hash === h)) {
    return {
      blocked: true,
      status: 422,
      reason: '同じ内容の投稿が繰り返されています。同じ文面は続けて投稿できません。',
    };
  }
  return { blocked: false };
}

// 投稿が成功した後に履歴へ記録する
function recordPost(s, key, text) {
  const hist = pruneDeviceHistory(s, key);
  hist.push({ at: Date.now(), hash: textHash(text) });
  s.devicePosts[key] = hist;
}

// 窓口フォーム送信前のスパム判定。{blocked, reason, status} を返す
function checkContactSpam(s, key) {
  ensureShape(s);
  const now = Date.now();
  const hist = (s.contactLog[key] || []).filter((at) => now - at < CONTACT_WINDOW_MS);
  if (hist.length) s.contactLog[key] = hist; else delete s.contactLog[key];
  if (hist.length) {
    const lastAt = Math.max.apply(null, hist);
    if (now - lastAt < CONTACT_MIN_INTERVAL_MS) {
      const remainSec = Math.ceil((CONTACT_MIN_INTERVAL_MS - (now - lastAt)) / 1000);
      return {
        blocked: true,
        status: 429,
        reason: '短時間に連続して送信できません。あと' + remainSec + '秒ほどおいてから送信してください。',
      };
    }
  }
  if (CONTACT_MAX_PER_WINDOW > 0 && hist.length >= CONTACT_MAX_PER_WINDOW) {
    return {
      blocked: true,
      status: 429,
      reason: '送信できる件数の上限に達しています。しばらくおいてから送信してください。',
    };
  }
  return { blocked: false };
}

// 窓口フォームの送信が成功した後に履歴へ記録する
function recordContact(s, key) {
  ensureShape(s);
  const now = Date.now();
  const hist = (s.contactLog[key] || []).filter((at) => now - at < CONTACT_WINDOW_MS);
  hist.push(now);
  s.contactLog[key] = hist;
}

function recordEvent(s, type) {
  s.events.push({ at: Date.now(), type });
  if (s.events.length > EVENTS_CAP) s.events.splice(0, s.events.length - EVENTS_CAP);
}

function countEvents(s, type, sinceMs) {
  return s.events.filter((e) => e.type === type && e.at >= sinceMs).length;
}

// 異常検知：条件を超えたら警告リストを返す（自動でキルスイッチは入れない）
function getAlerts(s) {
  const alerts = [];
  const since = Date.now() - REPORT_SPIKE_WINDOW_MS;
  const reports = countEvents(s, 'report', since);
  if (reports >= REPORT_SPIKE_THRESHOLD && REPORT_SPIKE_THRESHOLD > 0) {
    const windowLabel = REPORT_SPIKE_WINDOW_MS === HOUR_MS
      ? '直近1時間'
      : '直近' + Math.round(REPORT_SPIKE_WINDOW_MS / 60000) + '分';
    alerts.push({
      type: 'report_spike',
      count: reports,
      threshold: REPORT_SPIKE_THRESHOLD,
      message: windowLabel + 'の通報が' + reports + '件と急増しています（警告の目安：' + REPORT_SPIKE_THRESHOLD + '件以上）。投稿一覧を確認してください。必要であればキルスイッチで新規投稿を止めてください（自動では止めていません）。',
    });
  }
  return alerts;
}

// 週次サマリー（週の始まりは月曜0時）
function weekStartMs(now) {
  const d = new Date(now || Date.now());
  d.setHours(0, 0, 0, 0);
  const dow = (d.getDay() + 6) % 7; // 月曜=0
  d.setDate(d.getDate() - dow);
  return d.getTime();
}

function weeklySummary(s) {
  const ws = weekStartMs();
  return {
    weekStart: new Date(ws).toISOString(),
    posts: s.posts.filter((p) => p.createdAt >= ws).length,
    reports: countEvents(s, 'report', ws),
    hidden: countEvents(s, 'hide', ws),
    empathy: countEvents(s, 'empathy', ws),
  };
}

// 世代バックアップ：現在の状態全体を data/backups/ にJSONで保存し、最新BACKUP_GENERATIONS世代だけ残す
function generationBackup() {
  try {
    const dir = path.join(store.DATA_DIR, 'backups');
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const file = path.join(dir, 'backup-' + stamp + '.json');
    fs.writeFileSync(file, JSON.stringify(store.getState()), 'utf8');
    const files = fs.readdirSync(dir)
      .filter((f) => f.startsWith('backup-') && f.endsWith('.json'))
      .sort();
    while (files.length > BACKUP_GENERATIONS) {
      const old = files.shift();
      try { fs.unlinkSync(path.join(dir, old)); } catch (e) { /* ignore */ }
    }
    return file;
  } catch (e) {
    console.error('generation backup failed:', e.message);
    return null;
  }
}

// 記録の自動整理：保持期間を過ぎた投稿・対応履歴・イベントを削除する。
// 投稿・対応履歴を削除する場合は、削除前に世代バックアップを作り、
// 削除件数を対応履歴（運営ログ）に「自動整理」として記録する。
async function runCleanup() {
  const s = ensureShape(store.getState());
  const days = retentionDays();
  const cutoff = Date.now() - days * DAY_MS;
  const oldPosts = s.posts.filter((p) => p.createdAt < cutoff);
  const oldLogs = s.logs.filter((l) => new Date(l.at).getTime() < cutoff);
  const oldEvents = s.events.filter((e) => e.at < cutoff);
  let backupFile = null;

  if (oldPosts.length || oldLogs.length) {
    backupFile = generationBackup();
    s.posts = s.posts.filter((p) => p.createdAt >= cutoff);
    s.logs = s.logs.filter((l) => new Date(l.at).getTime() >= cutoff);
  }
  if (oldEvents.length) {
    s.events = s.events.filter((e) => e.at >= cutoff);
  }
  // 端末別投稿履歴も古いものを掃除
  for (const key of Object.keys(s.devicePosts)) pruneDeviceHistory(s, key);
  // 窓口フォームの送信履歴も検出期間を過ぎたものを掃除
  for (const key of Object.keys(s.contactLog)) {
    const hist = s.contactLog[key].filter((at) => Date.now() - at < CONTACT_WINDOW_MS);
    if (hist.length) s.contactLog[key] = hist; else delete s.contactLog[key];
  }

  if (oldPosts.length || oldLogs.length) {
    s.logs.unshift({
      id: uid(),
      at: new Date().toISOString(),
      action: '自動整理',
      detail: '保持期間（' + days + '日）を過ぎたデータを自動削除しました（投稿' + oldPosts.length + '件・対応履歴' + oldLogs.length + '件）'
        + (backupFile ? '／削除前にバックアップを作成しました' : ''),
    });
    if (s.logs.length > 1000) s.logs.length = 1000;
    await store.persist();
  } else if (oldEvents.length) {
    await store.persist();
  }
  return { posts: oldPosts.length, logs: oldLogs.length, events: oldEvents.length, backup: !!backupFile, retentionDays: days };
}

module.exports = {
  POST_MIN_INTERVAL_MS,
  DUPLICATE_WINDOW_MS,
  REPORT_SPIKE_THRESHOLD,
  REPORT_SPIKE_WINDOW_MS,
  CONTACT_MIN_INTERVAL_MS,
  CONTACT_MAX_PER_WINDOW,
  CONTACT_WINDOW_MS,
  BACKUP_GENERATIONS,
  retentionDays,
  ensureShape,
  deviceKey,
  checkSpam,
  recordPost,
  checkContactSpam,
  recordContact,
  recordEvent,
  countEvents,
  getAlerts,
  weeklySummary,
  generationBackup,
  runCleanup,
};
