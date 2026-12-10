'use strict';

// 書き出しのヒント：カテゴリごとに、気持ちを書き始めるための一文例を出す。
// そのまま送るための文ではなく、利用者が自分の言葉に直す前提の「きっかけ」。
// 説教・助言の文体にはしない。
const OKIP_HINTS = {
  '仕事': [
    '今日、職場で…',
    '上司に言われた一言が、まだ頭から離れない。',
    'がんばっているのに、誰にも気づいてもらえない気がする。',
  ],
  '家族': [
    '家族には言えないけど…',
    '家に帰ると、ほっとするより疲れてしまう。',
    '親の何気ない一言が、ずっと引っかかっている。',
  ],
  'お金': [
    'お金のことで、ずっと頭がいっぱい。',
    '今月のことを考えると、胸が苦しくなる。',
    '誰にも相談できずに、一人で抱えている。',
  ],
  '恋愛': [
    '好きな人のことを考えると…',
    '返信を待っている時間が、こんなに長いなんて。',
    '終わったはずなのに、まだ引きずっている。',
  ],
  '自分自身': [
    'なんかもう、自分が嫌になる。',
    '今日の自分に、一言だけ言いたい。',
    'うまくやれている人と比べてしまう。',
  ],
  'その他': [
    '今日あったことを、ここに置いていく。',
    '誰に話すでもないけど、書いておきたい。',
    'なんとなく、胸のあたりが重い。',
  ],
};

function okipRenderHints() {
  const list = document.getElementById('hintList');
  const sel = document.getElementById('postCategory');
  const body = document.getElementById('postBody');
  if (!list || !sel || !body) return;
  const hints = OKIP_HINTS[sel.value] || OKIP_HINTS['その他'];
  list.innerHTML = '';
  for (const text of hints) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'hint-chip';
    btn.textContent = text;
    btn.addEventListener('click', () => okipInsertHint(text));
    list.appendChild(btn);
  }
}

function okipInsertHint(text) {
  const body = document.getElementById('postBody');
  if (!body) return;
  if (!body.value) {
    body.value = text;
  } else if (!body.value.includes(text)) {
    // すでに入力がある場合は、末尾にそっと足す
    body.value = body.value.replace(/\s+$/, '') + '\n' + text;
  }
  if (body.value.length > 500) body.value = body.value.slice(0, 500);
  const count = document.getElementById('charCount');
  if (count) count.textContent = body.value.length + ' / 500';
  body.focus();
  // 続きを自分の言葉で書けるよう、カーソルを末尾へ
  try { body.setSelectionRange(body.value.length, body.value.length); } catch (e) {}
}

(function initHints() {
  if (typeof document === 'undefined') return;
  const sel = document.getElementById('postCategory');
  if (!sel) return;
  sel.addEventListener('change', okipRenderHints);
  okipRenderHints();
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { OKIP_HINTS, okipRenderHints, okipInsertHint };
}
