'use strict';

// 窓口フォーム（削除依頼・お問い合わせ）用スクリプト
// 端末IDは掲示板（app.js）と同じ localStorage キーを使い回す

const deviceId = (() => {
  let id = localStorage.getItem('okip_device');
  if (!id) {
    id = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random());
    localStorage.setItem('okip_device', id);
  }
  return id;
})();

const bodyEl = document.getElementById('contactBody');
bodyEl.addEventListener('input', () => {
  document.getElementById('contactCharCount').textContent = bodyEl.value.length + ' / 2000';
});

document.getElementById('contactForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = document.getElementById('contactError');
  err.hidden = true;
  const payload = {
    kind: document.getElementById('contactKind').value,
    targetInfo: document.getElementById('contactTarget').value,
    body: bodyEl.value,
    email: document.getElementById('contactEmail').value,
  };
  let data = {};
  let status = 0;
  try {
    const res = await fetch('/api/contact', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Device-Id': deviceId },
      body: JSON.stringify(payload),
    });
    status = res.status;
    try { data = await res.json(); } catch (e2) {}
  } catch (e3) {
    err.textContent = '送信できませんでした。通信環境を確認して、もう一度お試しください。';
    err.hidden = false;
    return;
  }
  if (!data.ok) {
    err.textContent = data.message || '送信できませんでした。';
    err.hidden = false;
    return;
  }
  document.getElementById('contactForm').hidden = true;
  document.getElementById('contactDone').hidden = false;
  window.scrollTo(0, 0);
});
