'use strict';

// データ保存層
// 既定はローカルファイル（data/db.json）へのJSON保存。
// 環境変数 TURSO_DATABASE_URL と TURSO_AUTH_TOKEN が両方設定されている場合は
// Turso（SQLiteのクラウド）のHTTP APIに1行JSONとして保存する。
// 無料ホスティングは再起動でファイルが消えることが多いため、公開時はTurso推奨。
// アプリ全体の状態を1つのJSONとして読み書きする（小規模サービス前提の割り切り）。

const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, '..', 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');

function defaultState() {
  return {
    posts: [], // {id, body, category, createdAt, status, empathyDevices[], reportDevices[], selfHarm, authorDevice}
    logs: [], // {id, at, action, detail}
    events: [], // {at, type} type: 'post' | 'report' | 'empathy' | 'hide'（週次集計・異常検知用）
    devicePosts: {}, // deviceKey -> [{at, hash}]（連続投稿制限・同一文面検出用）
    requests: [], // 窓口フォームの依頼 {id, kind, targetInfo, body, email, createdAt, status: 'open'|'done'}
    contactLog: {}, // deviceKey -> [送信時刻ms]（窓口フォームの連続送信制限用）
    notifyState: {}, // kind -> 最後に通知した時刻ms（通知のクールダウン用）
    settings: {
      passHash: null, // scrypt ハッシュ（hex）
      passSalt: null,
      killSwitch: false,
    },
  };
}

const useTurso = !!(process.env.TURSO_DATABASE_URL && process.env.TURSO_AUTH_TOKEN);

function tursoUrl() {
  return process.env.TURSO_DATABASE_URL.replace(/^libsql:\/\//, 'https://').replace(/\/$/, '');
}

async function tursoPipeline(statements) {
  const res = await fetch(tursoUrl() + '/v2/pipeline', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + process.env.TURSO_AUTH_TOKEN,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      requests: statements.map((s) => ({ type: 'execute', stmt: s })).concat([{ type: 'close' }]),
    }),
  });
  if (!res.ok) throw new Error('Turso request failed: ' + res.status);
  return res.json();
}

function textArg(v) {
  return { type: 'text', value: String(v) };
}

let state = null;
let saveQueue = Promise.resolve();

async function init() {
  if (useTurso) {
    await tursoPipeline([
      { sql: "CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)", args: [] },
    ]);
    const out = await tursoPipeline([
      { sql: "SELECT v FROM kv WHERE k = 'state'", args: [] },
    ]);
    const rows = out.results[0].response.result.rows;
    if (rows && rows.length > 0) {
      state = Object.assign(defaultState(), JSON.parse(rows[0][0].value));
    } else {
      state = defaultState();
      await persist();
    }
  } else {
    try {
      const raw = fs.readFileSync(DB_FILE, 'utf8');
      state = Object.assign(defaultState(), JSON.parse(raw));
    } catch (e) {
      state = defaultState();
      await persist();
    }
  }
  return state;
}

function persist() {
  const snapshot = JSON.stringify(state);
  saveQueue = saveQueue.then(async () => {
    if (useTurso) {
      await tursoPipeline([
        {
          sql: "INSERT INTO kv (k, v) VALUES ('state', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v",
          args: [textArg(snapshot)],
        },
      ]);
    } else {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      const tmp = DB_FILE + '.tmp';
      fs.writeFileSync(tmp, snapshot, 'utf8');
      fs.renameSync(tmp, DB_FILE);
    }
  }).catch((e) => {
    console.error('persist failed:', e.message);
  });
  return saveQueue;
}

function getState() {
  return state;
}

module.exports = { init, persist, getState, useTurso, DATA_DIR, DB_FILE };
