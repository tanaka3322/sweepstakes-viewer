'use strict';
// アプリアイコンのバッジに出す「未振り分け」件数の判定（サーバー側）
//
// 画面（public/logic.js の tabOf / isUnassigned / isDaily / isFailed / isSkip / isDone）と
// 同じ規則で振り分け先のタブを決める。日付の判定だけは、Vercel（UTC）で動いても
// 画面（日本のユーザーの JST）と同じ結果になるように、JST 固定差（+9時間）で見る。
//
// ・期限切れ（lib/deadline.js の isExpired が true）の案件は一覧に出ないので数えない。
// ・期限切れの自動削除が間隔待ちで残っていても、一覧の見え方（excluded）と同じく数えない。

const { isExpired } = require('./deadline');

const HIDDEN_OWNERS = ['やらない', '応募しない'];
const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
const DEADLINE_RE = /(\d{4})\/(\d{1,2})\/(\d{1,2})(?:\s+(\d{1,2}):(\d{2}))?/;

function ownerOf(it) {
  return String((it && it.owner) || '').trim();
}

function isSkip(it) {
  return HIDDEN_OWNERS.indexOf(ownerOf(it)) >= 0;
}

function isUnassigned(it) {
  const o = ownerOf(it);
  return o === '' || o === '未振り分け' || o === '未定' || o === '保留' || o === '-' || o === '—';
}

function isDone(it) {
  return String((it && it.status) || '').startsWith('応募済');
}

function isDaily(it) {
  const v = String((it && it.daily) || '').trim();
  return v.indexOf('○') >= 0 || v.indexOf('◯') >= 0;
}

function isFailed(it) {
  return String((it && it.failed) || '').trim() === '×';
}

function jstDayNumber(ms) {
  const d = new Date(ms + JST_OFFSET_MS);
  return d.getUTCFullYear() * 10000 + (d.getUTCMonth() + 1) * 100 + d.getUTCDate();
}

// 画面の parseDeadline と同じく、締切文字列の日付（JST）を日付番号にする。
// 存在しない日付（2026/02/30 など）や 24:00 は JS の Date と同じように繰り上がる
// （画面の new Date(year, month-1, day, hour, minute, 59) と同じ扱い）。
// 日付として読めない文字列（要確認・随時・年なし等）は null。
function deadlineDayNumber(it) {
  const m = DEADLINE_RE.exec(String((it && it.deadline) || ''));
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const da = Number(m[3]);
  const hh = m[4] !== undefined ? Number(m[4]) : 23;
  const mm = m[5] !== undefined ? Number(m[5]) : 59;
  const d = new Date(Date.UTC(y, mo - 1, da, hh, mm, 59));
  return d.getUTCFullYear() * 10000 + (d.getUTCMonth() + 1) * 100 + d.getUTCDate();
}

// 毎日応募（daily === ○）かつ締切当日まで（画面の daysLeft >= 0 と同じ）
function dailyActive(it, nowMs) {
  if (!isDaily(it)) return false;
  const day = deadlineDayNumber(it);
  if (day === null) return true;
  return day >= jstDayNumber(nowMs === undefined ? Date.now() : nowMs);
}

// 画面の logic.tabOf と同じ優先順位（やらない ＞ × ＞ 毎日応募 ＞ 未振り分け ＞ 応募済み ＞ 振り分け済み）
function tabOf(it, nowMs) {
  if (isSkip(it)) return 'skip';
  if (isFailed(it)) return 'failed';
  if (dailyActive(it, nowMs)) return 'daily';
  if (isUnassigned(it)) return 'unassigned';
  if (isDone(it)) return 'done';
  return 'assigned';
}

// 一覧に出る案件のうち「未振り分け」タブに入るものの数
function countUnassigned(items, nowMs) {
  const now = nowMs === undefined ? Date.now() : nowMs;
  let n = 0;
  for (const it of items || []) {
    if (!it) continue;
    if (isExpired(it.deadline, now)) continue;
    if (tabOf(it, now) === 'unassigned') n += 1;
  }
  return n;
}

module.exports = {
  HIDDEN_OWNERS,
  ownerOf,
  isSkip,
  isUnassigned,
  isDone,
  isDaily,
  isFailed,
  deadlineDayNumber,
  dailyActive,
  tabOf,
  countUnassigned,
};
