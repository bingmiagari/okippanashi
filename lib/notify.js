'use strict';

// 運営者への通知モジュール
// - 通報の急増（異常検知の閾値に到達した時）と、自傷フラグが付いた投稿があった時に、
// 運営者へWebhookで通知する
// - 通知先は汎用のWebhook URL（環境変数 NOTIFY_WEBHOOK_URL）へのPOST。
// DiscordのWebhookにもそのまま使えるよう、{ content: "本文"} を含むJSONで送る
// - NOTIFY_WEBHOOK_URL が未設定なら通知は送らない（管理画面の警告表示のみで動作する）
// - 同じ種類の通知はクールダウン中（既定1時間）は連続送信しない
// - 通知文には投稿本文などの内容は載せない（種類・件数・フラグの有無など最小限の情報だけ）

const store = require('./store');

function envInt(name, def) {
const v = parseInt(process.env[name], 10);
return Number.isFinite(v) && v >= 0? v: def;
}

// 通知のクールダウン（既定：1時間）。環境変数 OKIP_NOTIFY_COOLDOWN_MS で調整可（ミリ秒）。
const NOTIFY_COOLDOWN_MS = envInt('OKIP_NOTIFY_COOLDOWN_MS', 60 * 60 * 1000);

function webhookUrl() {
return process.env.NOTIFY_WEBHOOK_URL || '';
}

function notifyEnabled() {
return!!webhookUrl();
}

// 旧データ（notifyState が無い db.json）でも動くように形をそろえる
function ensureNotifyShape(s) {
if (!s.notifyState || typeof s.notifyState!== 'object' || Array.isArray(s.notifyState)) {
s.notifyState = {};
}
return s;
}

// kind: 'report_spike'（通報急増） | 'self_harm'（自傷フラグ付き投稿）
// info: { count} など最小限の情報。本文などの内容は渡さないこと。
// 戻り値: { sent: boolean, reason?: string}。例外は投げない（呼び出し側は fire-and-forget でよい）。
async function notify(kind, info) {
const url = webhookUrl();
if (!url) return { sent: false, reason: 'not_configured'};

const s = ensureNotifyShape(store.getState());
const now = Date.now();
const last = s.notifyState[kind] || 0;
if (NOTIFY_COOLDOWN_MS > 0 && now - last < NOTIFY_COOLDOWN_MS) {
return { sent: false, reason: 'cooldown'};
}
// 送信前に記録しておくことで、同時多発でも同じ種類は1回だけ送る
s.notifyState[kind] = now;
try { await store.persist();} catch (e) { /* 保存に失敗しても通知は試みる */}

const prefix = '【' + 'おきっぱなし' + '運営通知】';
let text;
if (kind === 'report_spike') {
const count = info && typeof info.count === 'number'? info.count: null;
text = prefix + '通報が急増しています'
+ (count!== null? '（直近の通報 ' + count + '件）': '')
+ '。内容の確認は、サイトの「運営管理」タブ（ / ）から行ってください。';
} else if (kind === 'self_harm') {
text = prefix + '自傷フラグが付いた投稿がありました。'
+ '確認は、サイトの「運営管理」タブ（ / ）から行ってください。';
} else {
text = prefix + '運営へのお知らせがあります。サイトの「運営管理」タブ（ / ）を確認してください。';
}

const payload = {
content: text, // DiscordのWebhookがそのまま表示できる形式
kind,
at: new Date(now).toISOString(),
count: info && typeof info.count === 'number'? info.count: undefined,
adminPath: '/',
adminTab: '運営管理',
};

try {
const res = await fetch(url, {
method: 'POST',
headers: { 'Content-Type': 'application/json'},
body: JSON.stringify(payload),
});
if (!res.ok) {
console.error('notify failed: webhook returned ' + res.status);
return { sent: false, reason: 'http_' + res.status};
}
return { sent: true};
} catch (e) {
console.error('notify failed:', e.message);
return { sent: false, reason: 'error'};
}
}

module.exports = { notify, notifyEnabled, ensureNotifyShape, NOTIFY_COOLDOWN_MS};
