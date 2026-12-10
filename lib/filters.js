'use strict';

// 投稿フィルタ
// - blocked: 投稿を受け付けない（理由を返す）
// - selfHarm: 投稿は受け付けるが、相談窓口の案内を投稿者に表示し、管理画面用にフラグを立てる

const CRIME_WORDS = [
  '闇バイト', 'やみばいと', 'ヤミバイト', '闇金', '裏バイト',
  '覚醒剤', '覚せい剤', 'シャブ', '大麻売ります', '薬物売ります', '薬売ります',
  '拳銃売', '爆弾の作り方', '爆弾作り方',
  '振り込め詐欺', '口座売ります', '口座買います', '口座売買', '銀行口座売',
  '身分証偽造', '免許証偽造', '偽造身分証',
  '受け子', '出し子', '掛け子', '運び屋募集', '高額バイト即日',
  '殺し屋', '復讐代行', 'さらいます', '誘拐し',
];

// 自傷の「方法共有」「心中募集」はブロック対象
const SELF_HARM_BLOCK_WORDS = [
  '心中し', '一緒に死', 'いっしょに死', '死ぬ方法', '楽に死ねる', 'ラクに死ねる',
  '自殺方法', '自殺の方法', '首吊りの方法', '首つりの方法', '死に方教え',
  '自傷の方法', 'リスカの方法',
];

// 強い自傷表現（投稿は受け付け、窓口案内＋フラグ）
const SELF_HARM_WORDS = [
  '死にたい', '死にたく', '消えたい', '消えてしまいたい', '自殺したい',
  '死のうと思', '首を吊', '飛び降り', 'リスカ', '自傷し',
  '生きていたくない', '生きたくない', 'もう生きたくない', 'いなくなりたい',
];

function checkPost(text) {
  const t = String(text || '');
  const compact = t.replace(/[\s　]/g, '');
  const digitsOnly = t.replace(/[^0-9]/g, '');

  // 電話番号っぽいもの（ハイフン区切り、または0始まりの長い数字列）
  if (/0\d{1,4}-\d{1,4}-\d{3,4}/.test(t) || /^0\d{9,10}$/.test(digitsOnly) || /0\d{9,10}/.test(compact)) {
    return { blocked: true, reason: '電話番号のような文字列が含まれているため投稿できません。連絡先は書かないでください。' };
  }
  // 郵便番号
  if (/〒\s?\d{3}-\d{4}/.test(t)) {
    return { blocked: true, reason: '郵便番号のような文字列が含まれているため投稿できません。場所が特定できる情報は書かないでください。' };
  }
  // メールアドレス
  if (/[\w.+-]+@[\w-]+\.[\w.]+/.test(t)) {
    return { blocked: true, reason: 'メールアドレスのような文字列が含まれているため投稿できません。連絡先は書かないでください。' };
  }
  // URL
  if (/(https?:\/\/|www\.)/i.test(t) || /[a-z0-9-]+\.(com|net|jp|org|io|me|info|xyz|top|club)(\s|$|\/)/i.test(t)) {
    return { blocked: true, reason: 'URLのような文字列が含まれているため投稿できません。外部への誘導はできません。' };
  }
  // LINE ID等の連絡先交換
  if (/(line|ライン)\s*(id|ID|交換|追加|教えて|教え)/i.test(t) || /(インスタ|instagram|discord|ディスコード)\s*(id|ID|交換|追加)/i.test(t) || /LINEで(連絡|話そ|つなが)/.test(t) || /ラインで(連絡|話そ|つなが)/.test(t)) {
    return { blocked: true, reason: '連絡先交換につながる表現が含まれているため投稿できません。この場所の中だけで完結させてください。' };
  }
  // 住所っぽいもの
  if (/[一-龯]{1,4}(都|道|府|県)[一-龯]{1,12}(市|区|町|村)/.test(t) || /\d+\s*丁目/.test(t) || /\d+\s*番地/.test(t) || /\d+-\d+-\d+/.test(compact) && /(市|区|町|村|丁目)/.test(t)) {
    return { blocked: true, reason: '住所のような文字列が含まれているため投稿できません。場所が特定できる情報は書かないでください。' };
  }
  // 犯罪関連語
  for (const w of CRIME_WORDS) {
    if (t.includes(w)) {
      return { blocked: true, reason: '犯罪に関わる内容は投稿できません。' };
    }
  }
  // 自傷の方法共有・心中募集
  for (const w of SELF_HARM_BLOCK_WORDS) {
    if (t.includes(w)) {
      return { blocked: true, reason: '自傷の方法の共有や、心中・自死の誘いは投稿できません。つらい気持ち自体を書くことはできます。', selfHarm: true };
    }
  }
  // 強い自傷表現
  for (const w of SELF_HARM_WORDS) {
    if (t.includes(w)) {
      return { blocked: false, selfHarm: true };
    }
  }
  return { blocked: false, selfHarm: false };
}

const CRISIS_RESOURCES = [
  { name: 'いのちの電話', tel: '0570-783-556', note: 'ナビダイヤル／10時〜22時（連盟加盟センターにより異なります）' },
  { name: 'よりそいホットライン', tel: '0120-279-338', note: 'フリーダイヤル／24時間' },
  { name: 'まもろうよ こころ', tel: '', note: '厚生労働省の相談窓口まとめサイト（「まもろうよ こころ」で検索）' },
];

module.exports = { checkPost, CRISIS_RESOURCES };
