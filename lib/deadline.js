'use strict';
// 締切（deadline）文字列のパースと「期限切れ」判定（サーバー側）
//
// 画面（public/logic.js の parseDeadline）と同じ書き方を読む:
//   "2026/11/30 23:59"  → 2026/11/30 23:59:59 JST が締切
//   "2026/11/21"        → 2026/11/21 23:59:59 JST が締切（時刻が無ければその日の終わり）
//   "2026/11/21 必着"   → 同上（日付だけ読む）
//   "2026/11/30 24:00"  → 既存画面と同じく翌日 00:00:59 JST
//
// 日付として読めないもの（空欄・「要確認」「随時」「先着」「なくなり次第終了」「締切なし…」・
// 年が無い「11/20」・存在しない日付「2026/02/30」など）は null を返し、**期限切れとは扱わない**。
// 消すのは「明確に過去」と言い切れるときだけ、というのがこの機能の安全ガード。
//
// JST は夏時間が無いので、UTC との固定差（+9時間）で計算する（サーバーのタイムゾーンに依存しない）。

const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
const PATTERN = /(\d{4})\/(\d{1,2})\/(\d{1,2})(?:\s+(\d{1,2}):(\d{2}))?/;

// 締切の瞬間を UTC ミリ秒で返す。読めなければ null。
function parseDeadlineMs(value) {
  const m = PATTERN.exec(String(value == null ? '' : value));
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hasTime = m[4] !== undefined;
  const hour = hasTime ? Number(m[4]) : 23;
  const minute = hasTime ? Number(m[5]) : 59;
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  if (hour > 24 || minute > 59) return null;
  // 実在しない日付（2026/02/30・2026/11/31 など）は「読めない」扱いにする
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) {
    return null;
  }
  // 秒まで指定が無いので「その分の終わり」＝ 59.999 秒までを締切とする
  // （例: "2026/11/21" は 11/21 23:59:59.999 JST を過ぎたら期限切れ）
  // 24:00 は Date.UTC が翌日 0 時に繰り上げる（既存画面と同じ）
  return Date.UTC(year, month - 1, day, hour, minute, 59, 999) - JST_OFFSET_MS;
}

// now（Date / ミリ秒 / 省略時は現在）が締切を過ぎていれば true
function isExpired(value, now) {
  const dl = parseDeadlineMs(value);
  if (dl === null) return false;
  let nowMs;
  if (now instanceof Date) nowMs = now.getTime();
  else if (typeof now === 'number') nowMs = now;
  else nowMs = Date.now();
  if (!Number.isFinite(nowMs)) return false;
  return nowMs > dl;
}

module.exports = { parseDeadlineMs, isExpired, JST_OFFSET_MS };
