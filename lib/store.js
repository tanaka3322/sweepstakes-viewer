'use strict';
// 懸賞リストの保存層（Upstash Redis / Vercel Storage）
//
// 保存の形（2026-12-21 帯域削減・evidence 分離）:
//   sweep:items … Redis のハッシュ。フィールド = No（文字列）、値 = 1件分のJSON文字列（evidence は入れない）
//   sweep:evidence … Redis のハッシュ。フィールド = No、値 = evidence（根拠・確認状況の長文）。
//                    全件 HGETALL（一覧・定期チェック）で読まないよう sweep:items から分離した。
//                    1件取得（GET /api/items/{no}）のときだけ HGET で読む。
//   sweep:dups … 重複判定用の索引。フィールド = name+url+deadline の SHA1、値 = No。
//                追加（POST）のときに全件を読まずに重複を確かめるため。
//   sweep:meta  … 最終更新時刻などのメタ情報（JSON文字列。max_no = 採番の上限）
//
// 1件を1フィールドで持つので、むぎときなこが別の案件を同時に更新しても消し合わない。
//
// 環境変数（Vercel の Upstash 連携が自動で入れる）:
//   KV_REST_API_URL / KV_REST_API_TOKEN
//   旧名 UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN も受け付ける。

const crypto = require('crypto');
const { isExpired } = require('./deadline');
const badge = require('./badge');
const push = require('./push');

const KEY_ITEMS = 'sweep:items';
const KEY_EVIDENCE = 'sweep:evidence';
const KEY_DUPS = 'sweep:dups';
const KEY_META = 'sweep:meta';
const KEY_COUNTER = 'sweep:counter';
// 締切切れ削除で sweep:meta の last_purge.nos に残す最大件数（メタ情報が大きくなるのを防ぐ）
const LAST_PURGE_NOS_MAX = 20;
// 日ごとの応募完了数（JST）。ハッシュで field = 'YYYY-MM-DD'、値 = その日に応募完了になった件数。
// 締切切れで案件が消えても数が減らないよう、案件とは別に数える。
const KEY_APPLIED_DAYS = 'sweep:applied_days';
const COUNTER_HISTORY_MAX = 20;
const JST_OFFSET_MS = 9 * 60 * 60 * 1000;

// 触ってよい項目（No はキーなのでここには入れない）
const FIELDS = [
  'name', 'sponsor', 'prize', 'deadline', 'decision', 'category',
  'agent_can', 'user_must', 'status', 'url', 'evidence',
  'owner', 'mugi', 'kinako', 'pad', 'daily', 'failed', 'failed_reason',
];

// できなかった理由の最大文字数（長すぎる入力を保存しない）
const FAILED_REASON_MAX = 500;

// owner の許可値（それ以外は bad_owner）
const OWNERS = ['', '未振り分け', '本人', 'むぎ', 'きなこ', 'パッド', 'やらない', '応募しない'];
// 画面で「非表示」にする担当
const HIDDEN_OWNERS = ['やらない', '応募しない'];
// 可否の許可値（それ以外は bad_value）
const CAPS = ['', '1', '2', '3'];

// ============================================================
// 帯域の節約その2（2026-12-09）
//   ・キャッシュ猶予（CACHE_GRACE_MS）
//     1件書き込むたびに sweep:meta の版が変わり、書き込んだインスタンス以外は
//     次の読み取りで全件（約2.2MB）を読み直していた。DBから読んでから猶予の間は、
//     版が変わっていても手元の内容をそのまま返す（最大で猶予ぶんだけ古い内容になる）。
//     書き込んだ本人のインスタンスは cachePut() で自分の書き込みを即反映するので最新のまま。
//     どうしても最新が要る呼び出しは fresh（?fresh=1）で猶予を飛ばせる。
//   ・締切切れ削除の頻度（PURGE_MIN_INTERVAL_MS）
//     読み取りのたびに purgeExpired() が rev を進めていたのを、前回から十分たつまで待つ。
//     待っている間も期限切れの案件は一覧から外して返すので、画面の見え方は変わらない。
//   テストでは環境変数で 0 や短い値に差し替える。
// ============================================================
function envMs(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}
const CACHE_GRACE_MS = envMs('SWEEP_CACHE_GRACE_MS', 45 * 1000);      // 既定45秒
const PURGE_MIN_INTERVAL_MS = envMs('SWEEP_PURGE_MIN_INTERVAL_MS', 6 * 60 * 60 * 1000); // 既定6時間

// ============================================================
// インスタンス内メモリキャッシュ（2026-11-28 追加）
//   Upstash の月間帯域（無料枠10GB）が尽きかけたため、読み取りのたびに
//   全件（約3MB）を取らないようにする。合図は sweep:meta の updated_at（＋rev）だけで、
//   これが前に読んだときと同じなら、そのインスタンスのメモリ上の内容はDBと同じ。
//
//   - キャッシュはインスタンスごと（Vercel では複数インスタンスが並ぶ）。
//     DBを書き換える関数は必ず setMeta() を通るので、ほかのインスタンスが書いても
//     こちらのキャッシュは次の読み取りで自動的に作り直される。
//   - 書き込みのあとは、その1件だけをキャッシュへ反映する（全件読み直さない）。
//   - 1件取得はキャッシュを使わず HGET で読む（全件読みを避ける）。
//   - 帯域の節約その2（2026-12-09）: 全件を読み直すのは「DBから読んでから CACHE_GRACE_MS たった」
//     ときだけ。猶予の間は版が変わっていてもそのまま返す（stamp は手元の内容のもの）。
//     dbReadAt は「この内容がDBと同じだと分かっている時刻」（DB読み直し・自分の書き込み・
//     締切切れ削除のたびに更新する）。
// ============================================================
let cache = null; // { stamp, dbReadAt, rows: [{ field, item }], items: [...], byNo: Map, byField: Map, meta: {} }
// 直前の loadCache の結果（hit / stale / miss）。応答ヘッダー X-Sweep-Cache の計測用。
let lastState = 'miss';

function dbConfig() {
  const url = (process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '').trim();
  const token = (process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '').trim();
  return { url: url.replace(/\/+$/, ''), token };
}

function isConfigured() {
  const c = dbConfig();
  return Boolean(c.url && c.token);
}

async function post(path, body, timeoutMs = 8000) {
  const { url, token } = dbConfig();
  if (!url || !token) throw new Error('db_not_configured');
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url + path, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: ctl.signal,
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch (e) { throw new Error('db_bad_response'); }
    if (!res.ok || (json && json.error)) {
      throw new Error('db_error: ' + ((json && json.error) || ('HTTP ' + res.status)));
    }
    // /pipeline は [{result},…] の配列が返る。単発は {result}。
    if (Array.isArray(json)) return json;
    return json ? json.result : null;
  } catch (e) {
    if (e && e.name === 'AbortError') throw new Error('db_timeout');
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

// 1コマンド実行（例: ['HGETALL', 'sweep:items']）
function command(cmd) {
  return post('', cmd);
}

// 複数コマンドをまとめて実行（/pipeline）。エラーがあれば投げる。
async function pipeline(cmds) {
  const out = await post('/pipeline', cmds);
  const failed = (out || []).filter((r) => r && r.error);
  if (failed.length) throw new Error('db_error: ' + failed[0].error);
  return out;
}

// HGETALL の戻りは「[f1,v1,f2,v2,…]」と「[[f1,v1],[f2,v2],…]」の両形があり得るので対応
function pairs(result) {
  const list = [];
  if (!Array.isArray(result)) return list;
  if (result.length && Array.isArray(result[0])) {
    for (const p of result) list.push([String(p[0]), p[1]]);
  } else {
    for (let i = 0; i + 1 < result.length; i += 2) list.push([String(result[i]), result[i + 1]]);
  }
  return list;
}

function normalizeNo(no) {
  const s = String(no == null ? '' : no).trim();
  if (!s) return '';
  const m = s.match(/(\d+)/);
  return m ? String(parseInt(m[1], 10)) : s;
}

function parseItem(raw) {
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch (e) { return null; }
  }
  if (raw && typeof raw === 'object') return raw;
  return null;
}

// daily は "" / "○" に統一（true/false・◯ も受け付ける）
function normalizeDaily(v) {
  if (v === true) return '○';
  if (v === false || v == null) return '';
  const s = String(v).trim();
  if (s === '' || s === '0' || s === 'false') return '';
  if (s === '○' || s === '◯' || s === 'o' || s === 'O' || s === '1' || s === 'true') return '○';
  return null; // 不正
}

// failed は "" / "×" に統一（応募しようとしてできなかった案件）
// true/false・x/X も受け付け、返却は "×" / "" にそろえる。
function normalizeFailed(v) {
  if (v === true) return '×';
  if (v === false || v == null) return '';
  if (typeof v === 'number') return v === 1 ? '×' : (v === 0 ? '' : null);
  const s = String(v).trim();
  if (s === '' || s === '0' || s === 'false') return '';
  if (s === '×' || s === 'x' || s === 'X' || s === '1' || s === 'true') return '×';
  return null; // 不正
}

// 1件分の入力を検証して、保存する項目だけのオブジェクトにする
function sanitizeItem(input) {
  const out = {};
  const src = input || {};
  for (const f of FIELDS) {
    if (Object.prototype.hasOwnProperty.call(src, f)) {
      const v = src[f];
      out[f] = v == null ? '' : String(v).trim();
    }
  }
  if (out.owner !== undefined) {
    if (!OWNERS.includes(out.owner)) throw new Error('bad_owner');
  }
  for (const f of ['mugi', 'kinako', 'pad']) {
    if (out[f] !== undefined && !CAPS.includes(out[f])) throw new Error('bad_value');
  }
  if (out.daily !== undefined) {
    const d = normalizeDaily(out.daily);
    if (d === null) throw new Error('bad_value');
    out.daily = d;
  }
  if (out.failed !== undefined) {
    const f = normalizeFailed(out.failed);
    if (f === null) throw new Error('bad_value');
    out.failed = f;
  }
  if (out.failed_reason !== undefined) {
    out.failed_reason = String(out.failed_reason).trim().slice(0, FAILED_REASON_MAX);
  }
  return out;
}

// 保存済みの1件に、未設定の failed を "" として補う（既存データを壊さない）
// pad は後から足した項目なので、既存データに無ければ "" として返す（書き戻しはしない）。
function withDefaults(item) {
  if (item.failed === undefined || normalizeFailed(item.failed) === null) item.failed = '';
  if (item.pad === undefined || item.pad === null) item.pad = '';
  if (item.failed_reason === undefined || item.failed_reason === null) item.failed_reason = '';
  // evidence は別ハッシュ（sweep:evidence）に分離。一覧では中身を入れず、空文字だけにして形をそろえる。
  if (item.evidence === undefined || item.evidence === null) item.evidence = '';
  return item;
}

// 保存（sweep:items の値）には evidence を入れない（一覧・定期チェックの HGETALL を軽くするため）。
function strippedField(item) {
  const o = Object.assign({}, item);
  delete o.evidence;
  return o;
}

// キャッシュに持つ1件（evidence は常に空。長文をメモリにも載せない）
function cacheItemOf(item) {
  const o = Object.assign({}, item);
  o.evidence = '';
  return withDefaults(o);
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj || {}, key);
}

// 重複判定用のキー（name+url+deadline の SHA1・40文字）
function dupHashOf(it) {
  const raw = [String((it && it.name) || '').trim(), String((it && it.url) || '').trim(), String((it && it.deadline) || '').trim()].join('\u0001');
  return crypto.createHash('sha1').update(raw).digest('hex');
}

// ============================================================
// 「今日の応募数」用の日付（JST）
//   ・JST は夏時間が無いので、UTC + 9時間の固定差で日付を出す（サーバーの時間帯に依存しない）。
//   ・応募完了の日は、次の順で決める：applied_at（この機能から記録）→ status の日付
//     （「応募済（2026/12/07 むぎ代行）」など）→ updated_at。
// ============================================================
function jstDay(value) {
  if (value === undefined || value === null || value === '') return '';
  const ms = value instanceof Date ? value.getTime()
    : (typeof value === 'number' ? value : Date.parse(String(value)));
  if (!Number.isFinite(ms)) return '';
  const d = new Date(ms + JST_OFFSET_MS);
  const p = (n) => String(n).padStart(2, '0');
  return d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate());
}

function isAppliedStatus(status) {
  return String(status == null ? '' : status).trim().startsWith('応募済');
}

// status の文字列に入っている日付（応募済（2026/12/07 …））。読めなければ空。
function statusDay(status) {
  const s = String(status == null ? '' : status);
  if (!isAppliedStatus(s)) return '';
  const m = /(\d{4})\/(\d{1,2})\/(\d{1,2})/.exec(s);
  if (!m) return '';
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return '';
  const probe = new Date(Date.UTC(y, mo - 1, d));
  if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== d) return '';
  return y + '-' + String(mo).padStart(2, '0') + '-' + String(d).padStart(2, '0');
}

// その案件が「応募完了」になった日（JST・YYYY-MM-DD）。応募済でなければ空。
function appliedDayOf(item) {
  if (!item || !isAppliedStatus(item.status)) return '';
  return jstDay(item.applied_at) || statusDay(item.status) || jstDay(item.updated_at);
}

// その日の応募完了数を案件から数える（移行前のデータも status の日付・updated_at で数える）
function countAppliedOn(items, day, excludeNo) {
  if (!day) return 0;
  let n = 0;
  for (const it of items || []) {
    if (excludeNo !== undefined && String(it.no) === String(excludeNo)) continue;
    if (appliedDayOf(it) === day) n += 1;
  }
  return n;
}

// 日ごとの数を読む（まだ無ければ null）
async function readAppliedDay(day) {
  if (!day) return null;
  const raw = await command(['HGET', KEY_APPLIED_DAYS, day]);
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
}

// 日ごとの数を増減する。まだその日の記録が無いときは、案件から数えた値（base）から始める
// （今日すでに応募済になっている分を 0 から数え直さないため）。
async function bumpAppliedDay(day, delta, baseIfMissing) {
  if (!day || !delta) return null;
  if (delta > 0 && baseIfMissing !== undefined && baseIfMissing !== null) {
    await command(['HSETNX', KEY_APPLIED_DAYS, day, String(Math.max(0, Math.floor(baseIfMissing)))]);
  }
  const out = await command(['HINCRBY', KEY_APPLIED_DAYS, day, String(delta)]);
  const v = Number(out);
  if (!Number.isFinite(v)) return null;
  if (v < 0) {
    await command(['HSET', KEY_APPLIED_DAYS, day, '0']);
    return 0;
  }
  return v;
}

function sortItems(items) {
  return items.sort((a, b) => {
    const na = parseInt(String(a.no).replace(/\D/g, ''), 10);
    const nb = parseInt(String(b.no).replace(/\D/g, ''), 10);
    if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
    return String(a.no).localeCompare(String(b.no));
  });
}

// 更新時刻。同じミリ秒に2回書いても updated_at が必ず変わるように単調増加させる
// （キャッシュの判定に使うので、同じ値が2回出ると古い内容を新しいと誤認する）。
let lastStampMs = 0;
function nowIso() {
  const t = Math.max(Date.now(), lastStampMs + 1);
  lastStampMs = t;
  return new Date(t).toISOString();
}

// HGETALL の生データを [{ field, item }] に開く。
// field は削除（HDEL）に使う実際のハッシュのキー。No とずれていても消せるように別に持つ。
function rowsFromRaw(raw) {
  const rows = [];
  for (const [field, value] of pairs(raw)) {
    const item = parseItem(value);
    if (!item) continue;
    item.no = normalizeNo(item.no || field);
    // 旧形式（sweep:items の中に evidence が残っている）でも、一覧・キャッシュには載せない。
    // 1件取得は HGET の生データから読むので、バックフィル前でも evidence は失われない。
    item.evidence = '';
    rows.push({ field: String(field), item: withDefaults(item) });
  }
  return rows;
}

// ============================================================
// キャッシュの読み書き（DBを読むのは、キャッシュが無いか、ずれているときだけ）
// ============================================================

// sweep:meta からキャッシュ判定用のしるしを作る（updated_at と rev）
function metaStampOf(meta) {
  if (!meta || typeof meta !== 'object') return '';
  const updated = meta.updated_at ? String(meta.updated_at) : '';
  if (!updated) return '';
  return updated + '#' + String(meta.rev == null ? '' : meta.rev);
}

// sweep:meta を読み直す（失敗はそのまま投げる。判定に使うので握りつぶさない）
async function readMetaStrict() {
  const raw = await command(['GET', KEY_META]);
  if (!raw) return {};
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch (e) { return {}; }
  }
  return raw && typeof raw === 'object' ? raw : {};
}

function buildCache(stamp, rows, meta, dbReadAt) {
  const byNo = new Map();
  const byField = new Map();
  for (const r of rows) {
    byField.set(r.field, r.item);
    byNo.set(String(r.item.no), r.item);
  }
  return {
    stamp, rows, items: sortItems(rows.map((r) => r.item)), byNo, byField,
    meta: meta || {}, dbReadAt: Number(dbReadAt) || 0,
  };
}

// キャッシュが今のDBと同じ内容なら、それを返す（HGETALL はしない）。
// 版がずれていても、DBから読んでから CACHE_GRACE_MS 以内なら手元の内容を返す（猶予）。
// fresh を渡したときだけ猶予を飛ばして読み直す。
async function loadCache(opts) {
  const fresh = Boolean(opts && opts.fresh);
  const meta = await readMetaStrict();
  const stamp = metaStampOf(meta);
  if (cache && cache.stamp === stamp) {
    cache.meta = meta;
    lastState = 'hit';
    return cache;
  }
  if (cache && !fresh && cache.dbReadAt && (Date.now() - cache.dbReadAt) < CACHE_GRACE_MS) {
    // 猶予の範囲内。ほかのインスタンスの書き込みは、猶予が過ぎた次の読み取りで反映する。
    lastState = 'stale';
    return cache;
  }
  cache = buildCache(stamp, rowsFromRaw(await command(['HGETALL', KEY_ITEMS])), meta, Date.now());
  lastState = 'miss';
  return cache;
}

// 直前の読み取りがキャッシュで済んだか（hit / stale / miss）。応答ヘッダーの計測用。
function lastCacheState() {
  return lastState;
}

// 書き込みの直前に、キャッシュが今のDBと合っているか確かめる（合わなければ捨てる）。
// 古い内容をそのまま「最新」として残さないための歯止め。
async function syncCacheStamp() {
  if (!cache) return;
  const stamp = metaStampOf(await readMetaStrict());
  if (cache.stamp !== stamp) cache = null;
}

// 1件分だけキャッシュへ反映する（全件読み直さない）
function cachePut(no, item, stamp, meta) {
  if (!cache) return;
  const key = String(no);
  const rows = cache.rows.filter((r) => r.field !== key && String(r.item.no) !== key);
  rows.push({ field: key, item: cacheItemOf(item) });
  cache = buildCache(stamp === undefined ? cache.stamp : stamp, rows, meta || cache.meta, Date.now());
}

// 何件分かをまとめてキャッシュへ反映する（作るのは1回だけ）
function cachePutMany(entries, stamp, meta) {
  if (!cache) return;
  const map = new Map((entries || []).map((e) => [String(e.no), cacheItemOf(e.item)]));
  if (!map.size) return;
  const rows = cache.rows.filter((r) => !map.has(r.field) && !map.has(String(r.item.no)));
  for (const [no, item] of map) rows.push({ field: no, item });
  cache = buildCache(stamp === undefined ? cache.stamp : stamp, rows, meta || cache.meta, Date.now());
}

// 1件をキャッシュから消す（削除したとき）
function cacheRemove(no, stamp, meta) {
  if (!cache) return;
  const key = String(no);
  const rows = cache.rows.filter((r) => r.field !== key && String(r.item.no) !== key);
  cache = buildCache(stamp === undefined ? cache.stamp : stamp, rows, meta || cache.meta, Date.now());
}

async function listItems() {
  const c = await loadCache();
  return c.items.slice();
}

// ============================================================
// アプリアイコンのバッジ（未振り分け件数）と Web Push（2026-12-20）
//   ・数えるのはキャッシュ上の一覧（HGETALL は増やさない）。期限切れは一覧と同じく除外。
//   ・キャッシュが無いインスタンスの書き込みは、変えた1件の増減だけを状態に足す。
//   ・状態と購読は lib/push.js の専用の軽量キー（sweep:push_state / sweep:push_subs）だけを使う。
// ============================================================
function unassignedFlag(it, nowMs) {
  if (!it) return 0;
  if (isExpired(it.deadline, nowMs)) return 0;
  return badge.tabOf(it, nowMs) === 'unassigned' ? 1 : 0;
}

// キャッシュがあればメモリ上で数える（HGETALL はしない）。無ければ null。
function unassignedCountFromCache(nowMs) {
  if (!cache) return null;
  return badge.countUnassigned(cache.items, nowMs === undefined ? Date.now() : nowMs);
}

// キャッシュ上の件数を通知の状態へ反映する（同じ件数なら書き込みはしない）
async function syncBadgeFromCache(opts) {
  const n = unassignedCountFromCache();
  if (n === null) return null;
  try { return await push.syncCount(n, opts || {}); } catch (e) { return null; }
}

// 通知の末尾に出す「誰が操作したか」（by ○○）を opts に足す。
// 空や「サイト」など人名でない値は push.cleanBy が落とし、名前が残らなければ by を付けない。
function withBy(opts, by) {
  const o = Object.assign({}, opts || {});
  const who = push.joinBy(by);
  if (who) o.by = who;
  else delete o.by;
  return o;
}

// 書き込みのあとにバッジの件数をそろえる。
//   ・キャッシュがあれば正しい件数をそのまま数える
//   ・キャッシュが無ければ増減（delta）を足す。状態がまだ無ければ一度だけ全件を読んで数える
//   ・失敗しても書き込み自体は成功のまま返す
async function syncBadgeAfterWrite(delta, opts) {
  try {
    if (cache) return await push.syncCount(unassignedCountFromCache(), opts || {});
    if (!delta) return null;
    const r = await push.adjustCount(delta, opts || {});
    if (r && r.initialized) return r;
    const c = await loadCache({ fresh: true });
    return await push.syncCount(badge.countUnassigned(c.items, Date.now()), opts || {});
  } catch (e) {
    return null;
  }
}

// いまの未振り分け件数（キャッシュが無ければ通知の状態の値。それも無ければ一度だけ数える）
async function unassignedCountNow() {
  const n = unassignedCountFromCache();
  if (n !== null) return { count: n, exact: true };
  try {
    const st = await push.readState();
    if (st && Number.isInteger(st.count)) return { count: st.count, exact: false };
  } catch (e) { /* fall through */ }
  const c = await loadCache();
  return { count: badge.countUnassigned(c.items, Date.now()), exact: true };
}

// ============================================================
// 締切切れの自動完全削除
//   ・JST で締切を過ぎた案件は、応募済み・未応募・×・やらない を問わず Redis から HDEL する。
//   ・締切が日付として読めないものは lib/deadline.js が「期限切れでない」と返すので残る。
//   ・期限切れが0件のときは書き込まない（読み取りのたびに無駄な保存をしない）。
//   ・2026-12-09: 前回の削除から PURGE_MIN_INTERVAL_MS たっていなければ、実際には消さずに
//     「一覧から外して返す」だけにする（読み取りが書き込み＝revを進めるのを減らすため）。
//     待っている間も期限切れは一覧に出ないので、画面の見え方はこれまでと変わらない。
//     force（追加の直前の重複チェックなど）のときは間隔を無視して消す。
//   ・sweep:counter（キリ番カウンター）には一切触らない。
// ============================================================
async function purgeExpired(now, opts) {
  const fresh = Boolean(opts && opts.fresh);
  const force = Boolean(opts && opts.force);
  const silent = Boolean(opts && opts.silent);
  const skipBadgeSync = Boolean(opts && opts.skipBadgeSync);
  // 全件は取らず、キャッシュ（正しければメモリ上）に対して判定する。期限切れ0件なら書き込まない。
  const c = await loadCache({ fresh });
  const expired = [];
  for (const r of c.rows) {
    if (isExpired(r.item.deadline, now)) expired.push(r);
  }
  const stamp = c.stamp;
  const meta = c.meta || {};
  if (!expired.length) {
    return { checked: c.rows.length, purged: [], excluded: [], remaining: c.items.slice(), meta, stamp };
  }
  // 期限切れは一覧から外して返す（まだ DB に残っていても見せない）
  const expiredNo = new Set(expired.map((r) => String(r.item.no)));
  const alive = c.items.filter((it) => !expiredNo.has(String(it.no)));
  const lastAt = Date.parse(String((meta.last_purge && meta.last_purge.at) || ''));
  if (!force && PURGE_MIN_INTERVAL_MS > 0 && Number.isFinite(lastAt) && (Date.now() - lastAt) < PURGE_MIN_INTERVAL_MS) {
    // 期限切れは一覧から外して数えるので、バッジの件数もここでそろえる（DBは触らない）
    if (!skipBadgeSync) await syncBadgeFromCache({ silent });
    return {
      checked: c.rows.length, purged: [], excluded: Array.from(expiredNo), remaining: alive, meta, stamp,
      deferred: expired.length,
    };
  }
  const purged = expired.map((r) => ({
    no: r.item.no,
    name: String(r.item.name || ''),
    deadline: String(r.item.deadline || ''),
  }));
  const fields = expired.map((r) => r.field);
  // sweep:items と sweep:evidence の両方から消す（evidence を残さない）。
  await pipeline([
    ['HDEL', KEY_ITEMS, ...fields],
    ['HDEL', KEY_EVIDENCE, ...fields],
  ]);
  const nextMeta = await setMeta({
    last_purge: {
      at: nowIso(),
      count: purged.length,
      // メタ情報が大きくなるのを防ぐため、No は先頭20件だけ残す（表示には使っていない）
      nos: purged.slice(0, LAST_PURGE_NOS_MAX).map((p) => p.no),
      nos_truncated: purged.length > LAST_PURGE_NOS_MAX,
    },
  });
  const gone = new Set(expired.map((r) => r.field));
  // 待っている間に別の書き込みがキャッシュを触っていたら、その新しい内容から消した分だけ除く
  // （古いスナップショットで上書きして、ほかの更新を見失わないように）。
  const base = cache && cache !== c && Array.isArray(cache.rows) ? cache.rows : c.rows;
  cache = buildCache(metaStampOf(nextMeta), base.filter((r) => !gone.has(r.field)), nextMeta, Date.now());
  const remaining = cache.items.filter((it) => !expiredNo.has(String(it.no)));
  if (!skipBadgeSync) await syncBadgeFromCache({ silent });
  return { checked: c.rows.length, purged, excluded: Array.from(expiredNo), remaining, meta: nextMeta, stamp: cache.stamp };
}

async function getMeta() {
  try {
    const raw = await command(['GET', KEY_META]);
    if (!raw) return {};
    return typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch (e) {
    return {};
  }
}

async function setMeta(patch) {
  const base = await getMeta();
  // rev は書き込みのたびに増える通し番号。updated_at が同じミリ秒でも
  // キャッシュの判定が必ず変わるようにするため。
  const rev = (Number(base.rev) || 0) + 1;
  const meta = Object.assign({}, base, patch, { updated_at: nowIso(), rev });
  await command(['SET', KEY_META, JSON.stringify(meta)]);
  return meta;
}

// 1件分の実データ（sweep:items と sweep:evidence）を1本の pipeline で読む。
//   ・旧形式（evidence が sweep:items の中に残っている）にも対応する。
//   ・item.evidence には実際の値（legacy なら items 側、分離後は evidence 側）を入れて返す。
//   ・{ key, item, legacyEvidence, storedEvidence }
async function readItemFull(no) {
  const key = normalizeNo(no);
  if (!key) return { key: '', item: null, legacyEvidence: false, storedEvidence: '' };
  const out = await pipeline([
    ['HGET', KEY_ITEMS, key],
    ['HGET', KEY_EVIDENCE, key],
  ]);
  const raw = out && out[0] ? out[0].result : null;
  const evRaw = out && out[1] ? out[1].result : null;
  const item = parseItem(raw);
  if (!item) return { key, item: null, legacyEvidence: false, storedEvidence: '' };
  item.no = normalizeNo(item.no || key);
  const storedEvidence = evRaw == null ? '' : String(evRaw);
  const legacyEvidence = hasOwn(item, 'evidence');
  const ev = legacyEvidence ? (item.evidence == null ? '' : String(item.evidence)) : storedEvidence;
  item.evidence = ev;
  withDefaults(item);
  return { key, item, legacyEvidence, storedEvidence };
}

// 1件だけ読む（全件 HGETALL はしない）。evidence も1件分だけ HGET で読む。
async function getItem(no) {
  const r = await readItemFull(no);
  return r.item;
}

// 1件分の evidence だけを読む（一覧の ?evidence=1 ではなく、詳細表示用）
async function getEvidence(no) {
  const key = normalizeNo(no);
  if (!key) return '';
  const ev = await command(['HGET', KEY_EVIDENCE, key]);
  return ev == null ? '' : String(ev);
}

// 一覧に evidence を付けて返す（GET /api/items?evidence=1 のときだけ呼ぶ）。
// 全件 HGETALL sweep:evidence（約1MB）を1回だけ読む。元の item は書き換えない（コピーを返す）。
async function attachEvidence(items) {
  const raw = await command(['HGETALL', KEY_EVIDENCE]);
  const map = new Map();
  for (const [field, value] of pairs(raw)) map.set(String(field), value == null ? '' : String(value));
  return (items || []).map((it) => {
    const copy = Object.assign({}, it);
    const no = String(it.no);
    if (map.has(no)) copy.evidence = map.get(no);
    else if (copy.evidence == null) copy.evidence = '';
    return copy;
  });
}

// 1件だけ読む（全件 HGETALL はしない）。締切切れなら、その1件だけ消して expired を返す。
//   → { item, expired }。どちらも null なら「そのNoは無い」。
async function getItemForRead(no, now, opts) {
  const cur = await readItemFull(no);
  const key = cur.key;
  if (!key || !cur.item) return { item: null, expired: null };
  const item = cur.item;
  if (!isExpired(item.deadline, now)) return { item, expired: null };
  const info = {
    no: item.no,
    name: String(item.name || ''),
    deadline: String(item.deadline || ''),
  };
  const nowMs = Date.now();
  const delta = -unassignedFlag(item, nowMs);
  await syncCacheStamp();
  await pipeline([
    ['HDEL', KEY_ITEMS, key],
    ['HDEL', KEY_EVIDENCE, key],
  ]);
  const meta = await setMeta({ last_purge: { at: nowIso(), count: 1, nos: [info.no], nos_truncated: false } });
  cacheRemove(info.no, metaStampOf(meta), meta);
  await syncBadgeAfterWrite(delta, opts || {});
  return { item: null, expired: info };
}

// 1件の「今」と、これから入れる項目から、書き込み後の1件を作る。
// 今日の応募数の増減（そのまま数える・戻す）もここで決める。
function nextOfPatch(current, safe, by) {
  const next = Object.assign({}, current, safe, { no: String(current.no), updated_at: nowIso() });
  if (by) next.updated_by = String(by).slice(0, 20);

  // ---- 今日の応募数: 「応募済」になった瞬間を1件として数える ----
  // ・未応募→応募済 … +1（その日の記録が無ければ、案件から数えた分を土台にする）
  // ・応募済のまま日付入りの status が変わった（毎日応募の翌日分など）… 別の日の応募として +1
  // ・同じ文言のままの再送、同じ日の文言修正 … 数えない（二重に数えない）
  // ・応募済→別の status に戻した … その日の分を -1
  const day = jstDay(next.updated_at);
  const wasApplied = isAppliedStatus(current.status);
  const nowApplied = isAppliedStatus(next.status);
  let dayDelta = 0;
  let dayForDelta = day;
  if (nowApplied && (!wasApplied || String(next.status) !== String(current.status))) {
    if (appliedDayOf(current) !== day || !wasApplied) {
      next.applied_at = next.updated_at;
      dayDelta = 1;
    }
  } else if (!nowApplied && wasApplied && Object.prototype.hasOwnProperty.call(safe, 'status')) {
    const back = appliedDayOf(current);
    if (back) {
      next.applied_at = '';
      dayDelta = -1;
      dayForDelta = back;
    }
  }
  return { next, dayDelta, dayForDelta };
}

// 1件の項目を部分更新する（指定した項目だけ書き換え、他はそのまま）
async function patchItem(no, changes, by, opts) {
  // 操作した人。body.by / x-chat-by（by）が無ければ changes の中の by・updated_by を見る。
  const who = push.joinBy(by) || push.joinBy(changes && [changes.by, changes.updated_by]);
  const key = normalizeNo(no);
  if (!key) throw new Error('bad_no');
  const safe = sanitizeItem(changes || {});
  if (!Object.keys(safe).length) throw new Error('no_changes');
  // ×を解除したら理由も一緒に消す（理由を明示して送ったときはその値を使う）
  if (safe.failed === '' && !Object.prototype.hasOwnProperty.call(safe, 'failed_reason')) {
    safe.failed_reason = '';
  }
  await syncCacheStamp();
  const cur = await readItemFull(key);
  const current = cur.item;
  if (!current) throw new Error('no_not_found');
  const { next, dayDelta, dayForDelta } = nextOfPatch(current, safe, by);
  const nowMs = Date.now();
  const delta = unassignedFlag(next, nowMs) - unassignedFlag(current, nowMs);

  // 保存は evidence を除いた本体（sweep:items）と evidence（sweep:evidence）に分ける。
  const evNext = next.evidence == null ? '' : String(next.evidence);
  const writes = [['HSET', KEY_ITEMS, key, JSON.stringify(strippedField(next))]];
  if (evNext !== cur.storedEvidence || cur.legacyEvidence) {
    if (evNext !== '') writes.push(['HSET', KEY_EVIDENCE, key, evNext]);
    else if (cur.storedEvidence !== '' || cur.legacyEvidence) writes.push(['HDEL', KEY_EVIDENCE, key]);
  }
  // 重複判定の索引も更新（読むのは追加のときだけ）
  writes.push(['HSET', KEY_DUPS, dupHashOf(next), key]);
  await pipeline(writes);
  const meta = await setMeta({ last_change: { no: key, by: by || '', at: next.updated_at } });
  cachePut(key, next, metaStampOf(meta), meta);
  if (dayDelta) {
    // 数え漏れがあっても、表示は案件からの集計で補える。ここでの失敗で応募の記録自体を失敗にしない。
    try {
      // キャッシュがあるときだけメモリ上で数える。無いときは全件を読まない（日ごとの記録をそのまま増減）。
      const base = (dayDelta > 0 && cache) ? countAppliedOn(cache.items, dayForDelta, key) : undefined;
      await bumpAppliedDay(dayForDelta, dayDelta, base);
    } catch (e) { /* 集計で補う */ }
  }
  await syncBadgeAfterWrite(delta, withBy(opts, who));
  return next;
}

// まとめて部分更新（1件の失敗で他を巻き戻さない）
//   2026-12-09: 1件ずつ patchItem を呼ぶのをやめ、Redis への往復をまとめる。
//   ・読む（HGET）は No の分だけ 1本の pipeline
//   ・書く（HSET）は 1本（大きすぎないよう200件ずつに分ける）
//   ・sweep:meta（rev）の更新は最後に1回だけ
//   ・キャッシュへの反映も1回
//   同じ No が2回出てきたら、前の更新の上に順に重ねる（1件ずつのときと同じ結果になる）。
async function bulkPatch(updates, by, opts) {
  const list = Array.isArray(updates) ? updates : [];
  const updated = [];
  const failed = [];
  const plan = [];   // 検証を通った更新（本文の順番）
  const nos = [];    // 読む No（重複なし・順番）

  for (let i = 0; i < list.length; i += 1) {
    const u = list[i] || {};
    const no = normalizeNo(u.no);
    if (!no) { failed.push({ index: i, no: '', error: 'bad_no' }); continue; }
    const changes = {};
    for (const f of FIELDS) {
      if (Object.prototype.hasOwnProperty.call(u, f)) changes[f] = u[f];
    }
    if (!Object.keys(changes).length) { failed.push({ no, error: 'no_changes' }); continue; }
    let safe;
    try {
      safe = sanitizeItem(changes);
    } catch (err) {
      failed.push({ no, error: String((err && err.message) || err) });
      continue;
    }
    if (safe.failed === '' && !Object.prototype.hasOwnProperty.call(safe, 'failed_reason')) {
      safe.failed_reason = '';
    }
    plan.push({ no, safe, by: by || (u && u.by), notifyBy: push.joinBy(by) || push.cleanBy(u && (u.by || u.updated_by)) || push.cleanBy(u && u.created_by) });
    if (!nos.includes(no)) nos.push(no);
  }
  if (!plan.length) return { updated, failed };

  await syncCacheStamp();
  // 読むのは対象の No の分だけ（1本の pipeline）。evidence も同じ pipeline で1件ずつ読む。
  const read = await pipeline(
    nos.map((no) => ['HGET', KEY_ITEMS, no]).concat(nos.map((no) => ['HGET', KEY_EVIDENCE, no]))
  );
  const current = new Map();
  const curEv = new Map();   // no -> { legacy, stored }
  nos.forEach((no, i) => {
    const raw = read && read[i] ? read[i].result : null;
    const item = parseItem(raw);
    if (!item) return;
    item.no = normalizeNo(item.no || no);
    const evRaw = read && read[nos.length + i] ? read[nos.length + i].result : null;
    const stored = evRaw == null ? '' : String(evRaw);
    const legacy = hasOwn(item, 'evidence');
    item.evidence = legacy ? (item.evidence == null ? '' : String(item.evidence)) : stored;
    curEv.set(no, { legacy, stored });
    current.set(no, withDefaults(item));
  });

  const working = new Map();   // no -> 書き込み後の1件
  const dayOps = [];           // 今日の応募数の増減
  const appliedBys = [];       // 実際に更新できた分の操作した人（通知の by 用）
  let lastStep = null;
  const nowMs = Date.now();
  let badgeDelta = 0;          // 未振り分け件数の増減（キャッシュが無いインスタンス用）
  for (const step of plan) {
    const base = working.has(step.no) ? working.get(step.no) : current.get(step.no);
    if (!base) { failed.push({ no: step.no, error: 'no_not_found' }); continue; }
    const out = nextOfPatch(base, step.safe, step.by);
    badgeDelta += unassignedFlag(out.next, nowMs) - unassignedFlag(base, nowMs);
    working.set(step.no, out.next);
    updated.push(out.next);
    if (step.notifyBy) appliedBys.push(step.notifyBy);
    lastStep = step;
    if (out.dayDelta) dayOps.push({ day: out.dayForDelta, delta: out.dayDelta, no: step.no });
  }
  if (!working.size) return { updated, failed };
  const last = working.get(lastStep.no);

  const entries = Array.from(working.entries());
  // 書くコマンドはまとめて1本の pipeline にする（本文は evidence を除いた本体）。
  const writes = [];
  for (let i = 0; i < entries.length; i += 200) {
    const cmd = ['HSET', KEY_ITEMS];
    for (const entry of entries.slice(i, i + 200)) cmd.push(entry[0], JSON.stringify(strippedField(entry[1])));
    if (cmd.length > 3) writes.push(cmd);
  }
  // evidence の書き換え・分離（変わった分だけ）
  const evSet = [];
  const evDel = [];
  const dupPairs = [];
  for (const entry of entries) {
    const no = String(entry[0]);
    const item = entry[1];
    const ev = item.evidence == null ? '' : String(item.evidence);
    const before = curEv.get(no) || { legacy: false, stored: '' };
    if (ev !== before.stored || before.legacy) {
      if (ev !== '') evSet.push(no, ev);
      else if (before.stored !== '' || before.legacy) evDel.push(no);
    }
    dupPairs.push(dupHashOf(item), no);
  }
  for (let i = 0; i < evSet.length; i += 400) writes.push(['HSET', KEY_EVIDENCE, ...evSet.slice(i, i + 400)]);
  for (let i = 0; i < evDel.length; i += 400) writes.push(['HDEL', KEY_EVIDENCE, ...evDel.slice(i, i + 400)]);
  for (let i = 0; i < dupPairs.length; i += 400) writes.push(['HSET', KEY_DUPS, ...dupPairs.slice(i, i + 400)]);
  if (writes.length === 1) await command(writes[0]);
  else if (writes.length > 1) await pipeline(writes);

  const meta = await setMeta({
    last_change: { no: lastStep.no, by: lastStep.by || '', at: last.updated_at },
  });
  cachePutMany(entries.map((e) => ({ no: e[0], item: e[1] })), metaStampOf(meta), meta);

  if (dayOps.length) {
    try {
      const byDay = new Map();
      for (const op of dayOps) {
        const cur = byDay.get(op.day) || { plus: 0, minus: 0 };
        if (op.delta > 0) cur.plus += op.delta;
        else cur.minus += -op.delta;
        byDay.set(op.day, cur);
      }
      // キャッシュがあるときだけメモリ上で数える（無いときは全件を読まない）
      const all = cache ? cache.items : null;
      const batch = new Set(working.keys());
      for (const pair of byDay) {
        const day = pair[0];
        const v = pair[1];
        if (v.plus > 0) {
          // その日の記録が無いときの土台＝今回の一括に含まれない、その日に応募済の件数
          const base = all ? countAppliedOn(all.filter((it) => !batch.has(String(it.no))), day) : undefined;
          await bumpAppliedDay(day, v.plus, base);
        }
        if (v.minus > 0) await bumpAppliedDay(day, -v.minus, undefined);
      }
    } catch (e) { /* 集計で補う */ }
  }
  await syncBadgeAfterWrite(badgeDelta, withBy(opts, appliedBys));
  return { updated, failed };
}

// No を指定しない追加で、同じ No を同時に取ってしまわないように HSETNX で書く。
// （HSETNX が使えない環境なら HSET に落とす）
async function hsetIfAbsent(field, value) {
  try {
    const out = await command(['HSETNX', KEY_ITEMS, field, value]);
    return Number(out) === 0 ? 0 : 1;
  } catch (e) {
    const msg = String((e && e.message) || e);
    if (!/unknown command|not supported/i.test(msg)) throw e;
    await command(['HSET', KEY_ITEMS, field, value]);
    return 1;
  }
}

async function addItem(input, by, noInput, opts) {
  const silent = Boolean(opts && opts.silent);
  const raw = input || {};
  // 追加した人。body.by / x-chat-by（by）が無ければ item の by・created_by・updated_by を見る。
  const who = push.joinBy(by) || push.joinBy([raw.by, raw.created_by, raw.updated_by]);
  const safe = sanitizeItem(input || {});
  if (!safe.name) throw new Error('bad_name');
  const wanted = normalizeNo(noInput);
  const dupHash = dupHashOf(safe);
  const newEvidence = hasOwn(safe, 'evidence') ? String(safe.evidence || '') : '';

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    let items = null;          // キャッシュがあればこちらで重複・採番を判定
    let metaDoc = await getMeta();

    if (cache) {
      // 追加の前に期限切れを片付ける（キャッシュ上なので全件は読まない）。
      // ここだけは削除の間隔（PURGE_MIN_INTERVAL_MS）を待たずに消す（force）。
      items = (await purgeExpired(undefined, { force: true, skipBadgeSync: true, silent })).remaining;
      const dup = items.find((it) => dupHashOf(it) === dupHash);
      if (dup) {
        const err = new Error('duplicate');
        err.dupNo = dup.no;
        throw err;
      }
    } else if (metaDoc.dups_ready === true) {
      // 軽量経路（全件 HGETALL はしない）：重複は sweep:dups（1件 HGET）で確かめる
      const dupNoRaw = await command(['HGET', KEY_DUPS, dupHash]);
      if (dupNoRaw !== null && dupNoRaw !== undefined && String(dupNoRaw) !== '') {
        const dupNo = String(dupNoRaw);
        const dupRaw = await command(['HGET', KEY_ITEMS, dupNo]);
        const dupItem = parseItem(dupRaw);
        if (!dupItem) {
          // 消された案件の古い索引。掃除して空きとして扱う
          await command(['HDEL', KEY_DUPS, dupHash]);
        } else {
          dupItem.no = normalizeNo(dupItem.no || dupNo);
          withDefaults(dupItem);
          if (dupHashOf(dupItem) !== dupHash) {
            // 内容が変わったあとの古い索引。掃除して空きとして扱う
            await command(['HDEL', KEY_DUPS, dupHash]);
          } else if (isExpired(dupItem.deadline)) {
            // 期限切れの重複だけ、その1件を消してから追加する
            await pipeline([
              ['HDEL', KEY_ITEMS, dupNo],
              ['HDEL', KEY_EVIDENCE, dupNo],
              ['HDEL', KEY_DUPS, dupHash],
            ]);
          } else {
            const err = new Error('duplicate');
            err.dupNo = dupItem.no;
            throw err;
          }
        }
      }
      if (wanted) {
        const exists = await command(['HGET', KEY_ITEMS, wanted]);
        if (exists !== null && exists !== undefined && exists !== '') throw new Error('duplicate_no');
      }
    } else {
      // 索引が未整備の旧データ向け（バックフィル前だけ）。このときだけ全件を読む。
      const c = await loadCache();
      items = c.items;
      const dup = items.find((it) => dupHashOf(it) === dupHash);
      if (dup) {
        const err = new Error('duplicate');
        err.dupNo = dup.no;
        throw err;
      }
    }

    let no = wanted;
    if (no) {
      if (items && items.some((it) => String(it.no) === no)) throw new Error('duplicate_no');
    } else {
      let max = 0;
      if (items) {
        for (const it of items) {
          const v = parseInt(String(it.no).replace(/\D/g, ''), 10);
          if (Number.isFinite(v) && v > max) max = v;
        }
      } else {
        max = Number(metaDoc && metaDoc.max_no) || 0;
      }
      no = String(max + 1);
    }
    const stamp = nowIso();
    const item = Object.assign({
      name: '', sponsor: '', prize: '', deadline: '', decision: '',
      category: '', agent_can: '', user_must: '', status: '未応募',
      url: '', evidence: '', owner: '', mugi: '', kinako: '', pad: '', daily: '', failed: '', failed_reason: '',
    }, safe, { no, created_at: stamp, updated_at: stamp });
    if (by) item.created_by = String(by).slice(0, 20);
    // 保存する本体には evidence を入れない（別ハッシュに書く）
    const added = await hsetIfAbsent(no, JSON.stringify(strippedField(item)));
    if (!added) {
      // ほかの書き込みと No が重なった。指定Noなら重複、自動採番なら読み直して採番し直す。
      if (wanted) throw new Error('duplicate_no');
      cache = null;
      continue;
    }
    const writes = [['HSET', KEY_DUPS, dupHash, no]];
    if (newEvidence !== '') writes.push(['HSET', KEY_EVIDENCE, no, newEvidence]);
    await pipeline(writes);
    const prevMax = Number(metaDoc && metaDoc.max_no) || 0;
    const noNum = parseInt(String(no).replace(/\D/g, ''), 10);
    const nextMax = Math.max(prevMax, Number.isFinite(noNum) ? noNum : 0);
    const meta = await setMeta({
      last_change: { no, by: by || '', at: stamp, created: true },
      max_no: nextMax,
    });
    cachePut(no, item, metaStampOf(meta), meta);
    // キャッシュが無いインスタンスでも、追加した1件の分だけバッジの件数を合わせる
    const nowMs = Date.now();
    await syncBadgeAfterWrite(unassignedFlag(item, nowMs), withBy(opts, who));
    return item;
  }
  throw new Error('duplicate_no');
}

async function deleteItem(no, by, opts) {
  // 削除した人（body.by / x-chat-by）。名前が分からなければ by は付けない。
  const who = push.joinBy(by);
  const key = normalizeNo(no);
  if (!key) throw new Error('bad_no');
  await syncCacheStamp();
  const cur = await readItemFull(key);
  const current = cur.item;
  if (!current) throw new Error('no_not_found');
  const delta = -unassignedFlag(current, Date.now());
  await pipeline([
    ['HDEL', KEY_ITEMS, key],
    ['HDEL', KEY_EVIDENCE, key],
  ]);
  const meta = await setMeta({ last_change: { no: key, by: by || '', deleted: true, at: nowIso() } });
  cacheRemove(key, metaStampOf(meta), meta);
  await syncBadgeAfterWrite(delta, withBy(opts, who));
  return current;
}

// ============================================================
// 応募キリ番カウンター（応募した数）
//   sweep:counter … JSON文字列 { count, updated_at, updated_by, note, history:[…] }
//   まだ保存が無いときは、DB内の「応募済」件数（status が 応募済 で始まる件数）を
//   初期値の候補として返す（GETでは書き込まない）。最初の更新のときに候補から続ける。
// ============================================================

function countApplied(items) {
  return (items || []).filter((it) => String((it && it.status) || '').trim().startsWith('応募済')).length;
}

// 保存済みのカウンターだけを読む（無ければ null）
async function readCounter() {
  const raw = await command(['GET', KEY_COUNTER]);
  if (!raw) return null;
  let v = raw;
  if (typeof v === 'string') {
    try { v = JSON.parse(v); } catch (e) { return null; }
  }
  if (!v || typeof v !== 'object') return null;
  const n = Number(v.count);
  if (!Number.isInteger(n) || n < 0) return null;
  return v;
}

async function getCounter() {
  const today = await getTodayApplied();
  const stored = await readCounter();
  if (stored) {
    return {
      count: stored.count,
      initialized: true,
      updated_at: stored.updated_at || null,
      updated_by: stored.updated_by || '',
      note: stored.note || '',
      history: Array.isArray(stored.history) ? stored.history : [],
      today,
    };
  }
  const candidate = countApplied(await listItems());
  return {
    count: candidate,
    initialized: false,
    initial_candidate: candidate,
    updated_at: null,
    updated_by: '',
    note: '',
    history: [],
    today,
  };
}

// 今日（JST）の応募数。
//   日ごとの記録（sweep:applied_days）を主に使う（1件の HGET だけ）。
//   キャッシュが手元にあれば、案件からの集計と大きい方を出す（数え漏れで小さく出さないため）。
//   キャッシュが無いインスタンスでは全件 HGETALL をしない（2000件超の読み出しは帯域を食うため）。
async function getTodayApplied() {
  const day = jstDay(Date.now());
  let tally = null;
  try { tally = await readAppliedDay(day); } catch (e) { tally = null; }
  let aggregate = null;
  if (cache) {
    try { aggregate = countAppliedOn(cache.items, day); } catch (e) { aggregate = null; }
  }
  let count;
  if (tally === null) count = aggregate === null ? 0 : aggregate;
  else if (aggregate === null) count = tally;
  else count = Math.max(tally, aggregate);
  return { date: day, count, tally, aggregate: aggregate === null ? 0 : aggregate };
}

function toInt(v) {
  if (typeof v === 'number') return Number.isInteger(v) ? v : null;
  if (typeof v === 'string' && /^-?\d+$/.test(v.trim())) {
    const n = Number(v.trim());
    return Number.isSafeInteger(n) ? n : null;
  }
  return null;
}

// { delta: n } か { set: n } のどちらか一方だけを受け付ける
function parseCounterOp(input) {
  const src = input || {};
  const hasDelta = src.delta !== undefined && src.delta !== null && src.delta !== '';
  const hasSet = src.set !== undefined && src.set !== null && src.set !== '';
  if (hasDelta === hasSet) throw new Error('bad_counter');
  if (hasDelta) {
    const d = toInt(src.delta);
    if (d === null || d === 0) throw new Error('bad_counter');
    return { delta: d };
  }
  const s = toInt(src.set);
  if (s === null || s < 0) throw new Error('bad_counter');
  return { set: s };
}

// 加算・設定。同時更新で上書きされたら読み直してやり直す。
async function updateCounter(input, by) {
  const op = parseCounterOp(input);
  const note = String((input && input.note) || '').trim().slice(0, 120);
  const actor = String(by || '').trim().slice(0, 20);
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const current = await getCounter();
    const from = current.count;
    const next = op.delta !== undefined ? from + op.delta : op.set;
    if (next < 0) throw new Error('counter_negative');
    const stamp = nowIso();
    const entry = Object.assign(
      { at: stamp, by: actor, from, count: next },
      op.delta !== undefined ? { delta: op.delta } : { set: op.set },
      note ? { note } : {}
    );
    const history = (current.history || []).concat([entry]).slice(-COUNTER_HISTORY_MAX);
    const value = { count: next, updated_at: stamp, updated_by: actor, note, history };
    await command(['SET', KEY_COUNTER, JSON.stringify(value)]);
    const after = await readCounter();
    if (after && after.count === next) {
      return {
        count: next,
        previous: from,
        initialized: true,
        initialized_from_items: !current.initialized,
        updated_at: stamp,
        updated_by: actor,
        note,
        history,
        today: current.today,
      };
    }
  }
  throw new Error('counter_conflict');
}

// 移行元が持っているメタ情報（登録者・登録日時・更新者・更新日時）。
//   ・値が入っている … その値を使う（登録者・更新者は20文字まで）
//   ・キーはあるが空/null … 空のまま残す（旧データの「登録者なし」を勝手に埋めない）
//   ・キー自体が無い … 従来どおり、今の時刻・操作した人で補う
const META_FIELDS = ['created_at', 'created_by', 'updated_at', 'updated_by'];

function importMeta(raw) {
  const src = raw || {};
  const out = {};
  for (const f of META_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(src, f)) continue;
    const v = src[f] == null ? '' : String(src[f]).trim();
    out[f] = f === 'created_by' || f === 'updated_by' ? v.slice(0, 20) : v;
  }
  return out;
}

// 渡されたメタ情報を1件分に反映する（指定が無い項目だけ now / actor で補う）
function applyImportMeta(item, meta, by, stamp) {
  const given = meta || {};
  const has = (f) => Object.prototype.hasOwnProperty.call(given, f);
  const actor = String(by || '').trim().slice(0, 20);
  if (given.created_at) item.created_at = given.created_at;
  else if (!has('created_at')) item.created_at = stamp;
  if (given.created_by) item.created_by = given.created_by;
  else if (!has('created_by') && actor) item.created_by = actor;
  item.updated_at = given.updated_at || stamp;
  if (given.updated_by) item.updated_by = given.updated_by;
  else if (!has('updated_by') && actor) item.updated_by = actor;
  return item;
}

// まとめて投入（初回移行・復旧用）。
//   replace … 一時キーに書いてから RENAME で入れ替える（途中で失敗しても既存データは壊れない）。
//   merge   … 入ってきた No だけを直接 HSET する（全件 HGETALL や全件の書き直しはしない）。
//   evidence は sweep:evidence に分けて書く（sweep:items には入れない）。
async function importItems(inputItems, mode, by, opts) {
  const list = Array.isArray(inputItems) ? inputItems : [];
  if (!list.length) throw new Error('empty_import');
  const stamp = nowIso();
  const itemPairs = [];   // no, JSON（evidence 抜き）
  const evPairs = [];     // no, evidence（空でない分だけ）
  const dupPairs = [];    // dupHash, no
  const savedItems = [];
  const itemBys = [];     // body.by が無いときの通知用：入れた項目の by・created_by・updated_by
  const nosSet = new Set();
  let maxNo = 0;
  let seq = 0;
  for (const raw of list) {
    seq += 1;
    const no = normalizeNo(raw && raw.no) || String(seq);
    const safe = sanitizeItem(raw || {});
    if (!safe.name) continue;
    if (raw) itemBys.push(push.cleanBy(raw.by) || push.cleanBy(raw.created_by) || push.cleanBy(raw.updated_by));
    const saved = applyImportMeta(
      Object.assign({ failed: '', pad: '', failed_reason: '', evidence: '' }, safe, { no }),
      importMeta(raw),
      by,
      stamp
    );
    const ev = saved.evidence == null ? '' : String(saved.evidence);
    const stored = strippedField(saved);
    itemPairs.push(no, JSON.stringify(stored));
    if (ev !== '') evPairs.push(no, ev);
    dupPairs.push(dupHashOf(saved), no);
    savedItems.push(withDefaults(saved));
    nosSet.add(no);
    const v = parseInt(String(no).replace(/\D/g, ''), 10);
    if (Number.isFinite(v) && v > maxNo) maxNo = v;
  }
  if (!itemPairs.length) throw new Error('empty_import');

  const baseMeta = await getMeta();
  const who = push.joinBy(by) || push.joinBy(itemBys);
  const importedCount = itemPairs.length / 2;

  if (mode === 'merge') {
    await syncCacheStamp();
    const nos = Array.from(nosSet);
    // 既存の対象 No だけ読む（全件 HGETALL はしない）。増減の計算と古い索引の掃除に使う。
    const read = await pipeline(
      nos.map((no) => ['HGET', KEY_ITEMS, no]).concat(nos.map((no) => ['HGET', KEY_EVIDENCE, no]))
    );
    const oldByNo = new Map();
    const oldDupByNo = new Map();
    const oldEvByNo = new Map();
    nos.forEach((no, i) => {
      const raw = read && read[i] ? read[i].result : null;
      const o = parseItem(raw);
      if (o) {
        o.no = normalizeNo(o.no || no);
        withDefaults(o);
        oldByNo.set(no, o);
        oldDupByNo.set(no, dupHashOf(o));
      }
      const evv = read && read[nos.length + i] ? read[nos.length + i].result : null;
      oldEvByNo.set(no, evv == null ? '' : String(evv));
    });

    let badgeDelta = 0;
    const cmds = [];
    const newByNo = new Map();
    for (let i = 0; i < itemPairs.length; i += 2) {
      const no = itemPairs[i];
      const parsed = parseItem(itemPairs[i + 1]);
      if (!parsed) continue;
      newByNo.set(no, parsed);
      const old = oldByNo.get(no) || null;
      badgeDelta += unassignedFlag(parsed) - (old ? unassignedFlag(old) : 0);
    }
    // 本体（200件ずつに分けて1本の pipeline にする）
    for (let i = 0; i < itemPairs.length; i += 400) {
      cmds.push(['HSET', KEY_ITEMS, ...itemPairs.slice(i, i + 400)]);
    }
    // evidence は入ってきた No ごとに置き換える（空なら消す）
    const evMap = new Map();
    for (let i = 0; i < evPairs.length; i += 2) evMap.set(evPairs[i], evPairs[i + 1]);
    const evSet = [];
    const evDel = [];
    for (const no of nos) {
      const ev = evMap.has(no) ? evMap.get(no) : '';
      const oldEv = oldEvByNo.get(no) || '';
      if (ev !== '') { if (ev !== oldEv) evSet.push(no, ev); }
      else if (oldEv !== '') evDel.push(no);
    }
    for (let i = 0; i < evSet.length; i += 400) cmds.push(['HSET', KEY_EVIDENCE, ...evSet.slice(i, i + 400)]);
    for (let i = 0; i < evDel.length; i += 400) cmds.push(['HDEL', KEY_EVIDENCE, ...evDel.slice(i, i + 400)]);
    // 重複索引を更新（内容が変わった古い索引は、追加時の照合で自動的に掃除される）
    for (let i = 0; i < dupPairs.length; i += 400) cmds.push(['HSET', KEY_DUPS, ...dupPairs.slice(i, i + 400)]);
    if (cmds.length) await pipeline(cmds);

    // 採番の上限（max_no が無い旧データのときだけ全件を読んで確かめる）
    let nextMax = Number(baseMeta.max_no) || 0;
    if (baseMeta.max_no === undefined || baseMeta.max_no === null) {
      const c = await loadCache({ fresh: true });
      let m = 0;
      for (const it of c.items) {
        const v = parseInt(String(it.no).replace(/\D/g, ''), 10);
        if (Number.isFinite(v) && v > m) m = v;
      }
      nextMax = m;
    }
    nextMax = Math.max(nextMax, maxNo);
    const meta = await setMeta({
      imported_count: importedCount,
      import_mode: 'merge',
      last_change: { by: by || '', at: stamp, import: true },
      max_no: nextMax,
    });
    if (cache) cachePutMany(savedItems.map((it) => ({ no: String(it.no), item: it })), metaStampOf(meta), meta);
    try {
      if (cache) await push.syncCount(badge.countUnassigned(cache.items, Date.now()), withBy(opts, who));
      else await syncBadgeAfterWrite(badgeDelta, withBy(opts, who));
    } catch (e) { /* 通知の失敗で投入自体を失敗にしない */ }
    let totalCount = importedCount;
    try { totalCount = Number(await command(['HLEN', KEY_ITEMS])) || importedCount; } catch (e) { totalCount = importedCount; }
    return {
      count: importedCount,
      totalCount,
      items: cache ? cache.items.slice() : savedItems,
      meta,
    };
  }

  // ---- replace ----
  const tmp = KEY_ITEMS + ':import';
  const tmpEv = KEY_EVIDENCE + ':import';
  const tmpDups = KEY_DUPS + ':import';
  const cmds = [['DEL', tmp], ['DEL', tmpEv], ['DEL', tmpDups]];
  for (let i = 0; i < itemPairs.length; i += 400) cmds.push(['HSET', tmp, ...itemPairs.slice(i, i + 400)]);
  for (let i = 0; i < evPairs.length; i += 400) cmds.push(['HSET', tmpEv, ...evPairs.slice(i, i + 400)]);
  for (let i = 0; i < dupPairs.length; i += 400) cmds.push(['HSET', tmpDups, ...dupPairs.slice(i, i + 400)]);
  cmds.push(['RENAME', tmp, KEY_ITEMS]);
  cmds.push(evPairs.length ? ['RENAME', tmpEv, KEY_EVIDENCE] : ['DEL', KEY_EVIDENCE]);
  cmds.push(dupPairs.length ? ['RENAME', tmpDups, KEY_DUPS] : ['DEL', KEY_DUPS]);
  await pipeline(cmds);
  const meta = await setMeta({
    imported_count: importedCount,
    import_mode: 'replace',
    last_change: { by: by || '', at: stamp, import: true },
    max_no: maxNo,
    dups_ready: true,
    evidence_split: true,
  });
  const rows = savedItems.map((it) => ({ field: String(it.no), item: cacheItemOf(it) }));
  cache = buildCache(metaStampOf(meta), rows, meta, Date.now());
  try {
    const n = badge.countUnassigned(cache.items, Date.now());
    await push.syncCount(n, withBy(opts, who));
  } catch (e) { /* 通知の失敗で投入自体を失敗にしない */ }
  return { count: importedCount, totalCount: savedItems.length, items: cache.items.slice(), meta };
}

// ============================================================
// 疎通確認（?health=1）向けの軽い情報
//   全件は取らず、HLEN（件数）と sweep:meta（版）を1往復だけで読む。
// ============================================================
async function healthInfo() {
  const out = await pipeline([['HLEN', KEY_ITEMS], ['HLEN', KEY_EVIDENCE], ['GET', KEY_META]]);
  const itemCount = Number(out && out[0] ? out[0].result : 0) || 0;
  const evidenceCount = Number(out && out[1] ? out[1].result : 0) || 0;
  const raw = out && out[2] ? out[2].result : null;
  let meta = {};
  if (raw) {
    try { meta = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch (e) { meta = {}; }
  }
  if (!meta || typeof meta !== 'object') meta = {};
  return {
    itemCount,
    evidenceCount,
    indexed: Boolean(meta.dups_ready),
    evidence_split: Boolean(meta.evidence_split),
    version: metaStampOf(meta),
    updated_at: meta.updated_at || null,
  };
}

// ============================================================
// 既存データの evidence 分離（バックフィル・2026-12-21）
//   旧形式（sweep:items の各値の JSON に evidence が入っている）を、
//   sweep:items（evidence なし）＋ sweep:evidence（evidence）に移す。
//   HSCAN で少しずつ進められる（Vercel の実行時間内に収まるように）。
//   ・1回の呼び出しで cursor から count 件だけ処理し、次の cursor を返す。
//   ・Upstash（本番）では Lua（EVAL）で1件ずつ「今の値を確かめてから」移すので、
//     途中で誰かが PATCH しても上書きしない（旧形式でなければ何もしない）。
//   ・EVAL が使えない環境（ローカルの擬似Redis）では JS で同じ処理をする。
//   ・重複索引（sweep:dups）と max_no も、このときに全件をスキャンして作る。
//   ・最後（次の cursor が 0）のときに sweep:meta の max_no / dups_ready / evidence_split を立てる。
// ============================================================
const MIGRATE_EVAL_SCRIPT =
  "local items = KEYS[1]\n" +
  "local ev = KEYS[2]\n" +
  "local migrated = 0\n" +
  "for i = 1, #ARGV do\n" +
  "  local f = ARGV[i]\n" +
  "  local v = redis.call('HGET', items, f)\n" +
  "  if v then\n" +
  "    local ok, obj = pcall(cjson.decode, v)\n" +
  "    if ok and type(obj) == 'table' and obj['evidence'] ~= nil then\n" +
  "      local e = obj['evidence']\n" +
  "      obj['evidence'] = nil\n" +
  "      redis.call('HSET', items, f, cjson.encode(obj))\n" +
  "      if type(e) == 'string' and e ~= '' then redis.call('HSET', ev, f, e)\n" +
  "      else redis.call('HDEL', ev, f) end\n" +
  "      migrated = migrated + 1\n" +
  "    end\n" +
  "  end\n" +
  "end\n" +
  "return migrated";

let migrateUsesEval = null; // null = 未確認 / true = EVAL 対応 / false = 未対応（JS で処理）

async function migrateEvidenceStep(cursorIn, maxNoIn, countIn) {
  const cursor = cursorIn === undefined || cursorIn === null || cursorIn === '' ? '0' : String(cursorIn);
  const count = Math.max(1, Math.min(500, parseInt(countIn, 10) || 150));
  const scanOut = await command(['HSCAN', KEY_ITEMS, cursor, 'COUNT', String(count)]);
  const nextCursor = String(scanOut && scanOut[0] !== undefined ? scanOut[0] : '0');
  const flat = scanOut && scanOut[1] ? scanOut[1] : [];
  const fields = [];
  const values = [];
  if (Array.isArray(flat)) {
    for (let i = 0; i + 1 < flat.length; i += 2) {
      fields.push(String(flat[i]));
      values.push(flat[i + 1]);
    }
  }
  let migrated = 0;
  if (fields.length) {
    let evalOk = migrateUsesEval !== false;
    if (evalOk) {
      try {
        const res = await command(['EVAL', MIGRATE_EVAL_SCRIPT, '2', KEY_ITEMS, KEY_EVIDENCE, ...fields]);
        migrated = Number(res) || 0;
        migrateUsesEval = true;
      } catch (e) {
        const msg = String((e && e.message) || e);
        if (/unknown command|not supported/i.test(msg)) {
          migrateUsesEval = false;
          evalOk = false;
        } else {
          throw e;
        }
      }
    }
    if (!evalOk) {
      // JS での代替（擬似Redis用）。念のため今の値を読み直してから書く。
      const re = await pipeline(fields.map((f) => ['HGET', KEY_ITEMS, f]));
      const writes = [];
      for (let i = 0; i < fields.length; i += 1) {
        const f = fields[i];
        const raw = re && re[i] ? re[i].result : null;
        const item = parseItem(raw);
        if (!item) continue;
        if (!hasOwn(item, 'evidence')) continue;
        const ev = item.evidence == null ? '' : String(item.evidence);
        delete item.evidence;
        writes.push(['HSET', KEY_ITEMS, f, JSON.stringify(item)]);
        if (ev !== '') writes.push(['HSET', KEY_EVIDENCE, f, ev]);
        else writes.push(['HDEL', KEY_EVIDENCE, f]);
        migrated += 1;
      }
      if (writes.length) await pipeline(writes);
    }
  }
  // 重複索引と採番の上限は、スキャンで読んだ内容から JS で作る（hash は JS と同じ SHA1）
  let maxNo = Number(maxNoIn) || 0;
  const dupPairs = [];
  for (let i = 0; i < values.length; i += 1) {
    const item = parseItem(values[i]);
    if (!item) continue;
    const no = normalizeNo(item.no || fields[i]);
    if (fields[i]) dupPairs.push(dupHashOf(item), String(no));
    const v = parseInt(String(no).replace(/\D/g, ''), 10);
    if (Number.isFinite(v) && v > maxNo) maxNo = v;
  }
  for (let i = 0; i < dupPairs.length; i += 400) {
    await command(['HSET', KEY_DUPS, ...dupPairs.slice(i, i + 400)]);
  }
  const done = nextCursor === '0';
  let meta = null;
  if (done) {
    const base = await getMeta();
    const patch = {
      max_no: maxNo,
      dups_ready: true,
      evidence_split: true,
    };
    // last_purge.nos が大きく膨らんでいたら、先頭20件に切り詰める（表示には使っていない）
    if (base.last_purge && typeof base.last_purge === 'object') {
      const lp = base.last_purge;
      const nos = Array.isArray(lp.nos) ? lp.nos.slice(0, LAST_PURGE_NOS_MAX) : [];
      patch.last_purge = {
        at: lp.at || null,
        count: lp.count === undefined ? null : lp.count,
        nos,
        nos_truncated: Boolean(lp.nos_truncated) || (Array.isArray(lp.nos) && lp.nos.length > LAST_PURGE_NOS_MAX),
      };
    }
    meta = await setMeta(patch);
  }
  return {
    cursor: nextCursor,
    done,
    scanned: fields.length,
    migrated,
    max_no: maxNo,
    metaVersion: meta ? metaStampOf(meta) : null,
  };
}

module.exports = {
  FIELDS,
  FAILED_REASON_MAX,
  OWNERS,
  HIDDEN_OWNERS,
  CAPS,
  CACHE_GRACE_MS,
  PURGE_MIN_INTERVAL_MS,
  KEY_ITEMS,
  KEY_EVIDENCE,
  KEY_DUPS,
  KEY_META,
  KEY_COUNTER,
  KEY_APPLIED_DAYS,
  redisCommand: command,
  unassignedCountNow,
  syncBadgeFromCache,
  syncBadgeAfterWrite,
  jstDay,
  statusDay,
  appliedDayOf,
  isAppliedStatus,
  countAppliedOn,
  getTodayApplied,
  isConfigured,
  listItems,
  purgeExpired,
  getItem,
  getEvidence,
  attachEvidence,
  getItemForRead,
  healthInfo,
  migrateEvidenceStep,
  metaStampOf,
  lastCacheState,
  patchItem,
  bulkPatch,
  addItem,
  deleteItem,
  importItems,
  getMeta,
  setMeta,
  countApplied,
  getCounter,
  updateCounter,
  normalizeNo,
  normalizeDaily,
  normalizeFailed,
  sanitizeItem,
  dupHashOf,
};
