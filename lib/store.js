'use strict';
// 懸賞リストの保存層（Upstash Redis / Vercel Storage）
//
// 保存の形:
//   sweep:items … Redis のハッシュ。フィールド = No（文字列）、値 = 1件分のJSON文字列
//   sweep:meta  … 最終更新時刻などのメタ情報（JSON文字列）
//
// 1件を1フィールドで持つので、むぎときなこが別の案件を同時に更新しても消し合わない。
//
// 環境変数（Vercel の Upstash 連携が自動で入れる）:
//   KV_REST_API_URL / KV_REST_API_TOKEN
//   旧名 UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN も受け付ける。

const { isExpired } = require('./deadline');

const KEY_ITEMS = 'sweep:items';
const KEY_META = 'sweep:meta';
const KEY_COUNTER = 'sweep:counter';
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
// ============================================================
let cache = null; // { stamp, rows: [{ field, item }], items: [...], byNo: Map, byField: Map, meta: {} }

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
  return item;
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

function buildCache(stamp, rows, meta) {
  const byNo = new Map();
  const byField = new Map();
  for (const r of rows) {
    byField.set(r.field, r.item);
    byNo.set(String(r.item.no), r.item);
  }
  return { stamp, rows, items: sortItems(rows.map((r) => r.item)), byNo, byField, meta: meta || {} };
}

// キャッシュが今のDBと同じ内容なら、それを返す（HGETALL はしない）。
// 無い・ずれているときだけ HGETALL で読み直す。
async function loadCache() {
  const meta = await readMetaStrict();
  const stamp = metaStampOf(meta);
  if (cache && cache.stamp === stamp) {
    cache.meta = meta;
    return cache;
  }
  cache = buildCache(stamp, rowsFromRaw(await command(['HGETALL', KEY_ITEMS])), meta);
  return cache;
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
  rows.push({ field: key, item });
  cache = buildCache(stamp === undefined ? cache.stamp : stamp, rows, meta || cache.meta);
}

// 1件をキャッシュから消す（削除したとき）
function cacheRemove(no, stamp, meta) {
  if (!cache) return;
  const key = String(no);
  const rows = cache.rows.filter((r) => r.field !== key && String(r.item.no) !== key);
  cache = buildCache(stamp === undefined ? cache.stamp : stamp, rows, meta || cache.meta);
}

async function listItems() {
  const c = await loadCache();
  return c.items.slice();
}

// ============================================================
// 締切切れの自動完全削除
//   ・JST で締切を過ぎた案件は、応募済み・未応募・×・やらない を問わず Redis から HDEL する。
//   ・締切が日付として読めないものは lib/deadline.js が「期限切れでない」と返すので残る。
//   ・期限切れが0件のときは書き込まない（読み取りのたびに無駄な保存をしない）。
//   ・sweep:counter（キリ番カウンター）には一切触らない。
// ============================================================
async function purgeExpired(now) {
  // 全件は取らず、キャッシュ（正しければメモリ上）に対して判定する。期限切れ0件なら書き込まない。
  const c = await loadCache();
  const expired = [];
  for (const r of c.rows) {
    if (isExpired(r.item.deadline, now)) expired.push(r);
  }
  const stamp = c.stamp;
  const meta = c.meta || {};
  if (!expired.length) {
    return { checked: c.rows.length, purged: [], remaining: c.items.slice(), meta, stamp };
  }
  const purged = expired.map((r) => ({
    no: r.item.no,
    name: String(r.item.name || ''),
    deadline: String(r.item.deadline || ''),
  }));
  await command(['HDEL', KEY_ITEMS, ...expired.map((r) => r.field)]);
  const nextMeta = await setMeta({
    last_purge: {
      at: nowIso(),
      count: purged.length,
      nos: purged.map((p) => p.no),
    },
  });
  const gone = new Set(expired.map((r) => r.field));
  // 待っている間に別の書き込みがキャッシュを触っていたら、その新しい内容から消した分だけ除く
  // （古いスナップショットで上書きして、ほかの更新を見失わないように）。
  const base = cache && cache !== c && Array.isArray(cache.rows) ? cache.rows : c.rows;
  cache = buildCache(metaStampOf(nextMeta), base.filter((r) => !gone.has(r.field)), nextMeta);
  return { checked: c.rows.length, purged, remaining: cache.items.slice(), meta: nextMeta, stamp: cache.stamp };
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

async function getItem(no) {
  const key = normalizeNo(no);
  if (!key) return null;
  const raw = await command(['HGET', KEY_ITEMS, key]);
  const item = parseItem(raw);
  if (!item) return null;
  item.no = normalizeNo(item.no || key);
  return withDefaults(item);
}

// 1件だけ読む（全件 HGETALL はしない）。締切切れなら、その1件だけ消して expired を返す。
//   → { item, expired }。どちらも null なら「そのNoは無い」。
async function getItemForRead(no, now) {
  const key = normalizeNo(no);
  if (!key) return { item: null, expired: null };
  const raw = await command(['HGET', KEY_ITEMS, key]);
  const item = parseItem(raw);
  if (!item) return { item: null, expired: null };
  item.no = normalizeNo(item.no || key);
  withDefaults(item);
  if (!isExpired(item.deadline, now)) return { item, expired: null };
  const info = {
    no: item.no,
    name: String(item.name || ''),
    deadline: String(item.deadline || ''),
  };
  await syncCacheStamp();
  await command(['HDEL', KEY_ITEMS, key]);
  const meta = await setMeta({ last_purge: { at: nowIso(), count: 1, nos: [info.no] } });
  cacheRemove(info.no, metaStampOf(meta), meta);
  return { item: null, expired: info };
}

function dupKey(it) {
  return [String(it.name || '').trim(), String(it.url || '').trim(), String(it.deadline || '').trim()].join('\u0001');
}

// 1件の項目を部分更新する（指定した項目だけ書き換え、他はそのまま）
async function patchItem(no, changes, by) {
  const key = normalizeNo(no);
  if (!key) throw new Error('bad_no');
  const safe = sanitizeItem(changes || {});
  if (!Object.keys(safe).length) throw new Error('no_changes');
  // ×を解除したら理由も一緒に消す（理由を明示して送ったときはその値を使う）
  if (safe.failed === '' && !Object.prototype.hasOwnProperty.call(safe, 'failed_reason')) {
    safe.failed_reason = '';
  }
  await syncCacheStamp();
  const current = await getItem(key);
  if (!current) throw new Error('no_not_found');
  const next = Object.assign({}, current, safe, { no: key, updated_at: nowIso() });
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

  await command(['HSET', KEY_ITEMS, key, JSON.stringify(next)]);
  const meta = await setMeta({ last_change: { no: key, by: by || '', at: next.updated_at } });
  cachePut(key, next, metaStampOf(meta), meta);
  if (dayDelta) {
    // 数え漏れがあっても、表示は案件からの集計で補える。ここでの失敗で応募の記録自体を失敗にしない。
    try {
      const base = dayDelta > 0 ? countAppliedOn(await listItems(), dayForDelta, key) : undefined;
      await bumpAppliedDay(dayForDelta, dayDelta, base);
    } catch (e) { /* 集計で補う */ }
  }
  return next;
}

// まとめて部分更新（1件の失敗で他を巻き戻さない）
async function bulkPatch(updates, by) {
  const list = Array.isArray(updates) ? updates : [];
  const updated = [];
  const failed = [];
  let n = 0;
  for (const u of list) {
    n += 1;
    const no = normalizeNo(u && u.no);
    if (!no) { failed.push({ index: n - 1, no: '', error: 'bad_no' }); continue; }
    const changes = {};
    for (const f of FIELDS) {
      if (u && Object.prototype.hasOwnProperty.call(u, f)) changes[f] = u[f];
    }
    if (!Object.keys(changes).length) { failed.push({ no, error: 'no_changes' }); continue; }
    try {
      updated.push(await patchItem(no, changes, by || (u && u.by)));
    } catch (err) {
      failed.push({ no, error: String((err && err.message) || err) });
    }
  }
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

async function addItem(input, by, noInput) {
  const safe = sanitizeItem(input || {});
  if (!safe.name) throw new Error('bad_name');
  const wanted = normalizeNo(noInput);
  const dupLookupKey = dupKey(safe);
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    // 追加の前に期限切れを片付ける。締切を過ぎた同じ案件が残っていて
    // 「重複（duplicate）」で追加できない、ということが起きないようにする。
    // （判定はキャッシュ上。期限切れが無ければDBは読まない）
    const items = (await purgeExpired()).remaining;
    // 同じ name+url+deadline の重複は作らない
    const dup = items.find((it) => dupKey(it) === dupLookupKey);
    if (dup) {
      const err = new Error('duplicate');
      err.dupNo = dup.no;
      throw err;
    }
    let no = wanted;
    if (no) {
      if (items.some((it) => String(it.no) === no)) throw new Error('duplicate_no');
    } else {
      let max = 0;
      for (const it of items) {
        const v = parseInt(String(it.no).replace(/\D/g, ''), 10);
        if (Number.isFinite(v) && v > max) max = v;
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
    const added = await hsetIfAbsent(no, JSON.stringify(item));
    if (!added) {
      // ほかの書き込みと No が重なった。指定Noなら重複、自動採番なら読み直して採番し直す。
      if (wanted) throw new Error('duplicate_no');
      cache = null;
      continue;
    }
    const meta = await setMeta({ last_change: { no, by: by || '', at: stamp, created: true } });
    cachePut(no, item, metaStampOf(meta), meta);
    return item;
  }
  throw new Error('duplicate_no');
}

async function deleteItem(no, by) {
  const key = normalizeNo(no);
  if (!key) throw new Error('bad_no');
  await syncCacheStamp();
  const current = await getItem(key);
  if (!current) throw new Error('no_not_found');
  await command(['HDEL', KEY_ITEMS, key]);
  const meta = await setMeta({ last_change: { no: key, by: by || '', deleted: true, at: nowIso() } });
  cacheRemove(key, metaStampOf(meta), meta);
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
//   日ごとの記録（sweep:applied_days）があればそれを、無ければ案件から数えた値を使う。
//   どちらか大きい方を出す（数え漏れで小さく出さないため。締切切れで案件が消えても記録は残る）。
async function getTodayApplied() {
  const day = jstDay(Date.now());
  let tally = null;
  try { tally = await readAppliedDay(day); } catch (e) { tally = null; }
  let aggregate = 0;
  try { aggregate = countAppliedOn(await listItems(), day); } catch (e) { aggregate = 0; }
  const count = tally === null ? aggregate : Math.max(tally, aggregate);
  return { date: day, count, tally, aggregate };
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
// 一時キーに書いてから RENAME で入れ替えるので、途中で失敗しても既存データは壊れない。
async function importItems(inputItems, mode, by) {
  const list = Array.isArray(inputItems) ? inputItems : [];
  if (!list.length) throw new Error('empty_import');
  const stamp = nowIso();
  const pairsOut = [];
  let seq = 0;
  for (const raw of list) {
    seq += 1;
    const no = normalizeNo(raw && raw.no) || String(seq);
    const safe = sanitizeItem(raw || {});
    if (!safe.name) continue;
    const saved = applyImportMeta(
      Object.assign({ failed: '', pad: '', failed_reason: '' }, safe, { no }),
      importMeta(raw),
      by,
      stamp
    );
    pairsOut.push(no, JSON.stringify(saved));
  }
  if (!pairsOut.length) throw new Error('empty_import');
  const tmp = KEY_ITEMS + ':import';
  const cmds = [['DEL', tmp], ['HSET', tmp, ...pairsOut]];
  const keepRows = [];
  if (mode === 'merge') {
    const existing = await command(['HGETALL', KEY_ITEMS]);
    const incoming = new Set();
    for (let i = 0; i < pairsOut.length; i += 2) incoming.add(pairsOut[i]);
    const keepPairs = [];
    for (const [no, value] of pairs(existing)) {
      if (incoming.has(String(no))) continue;
      keepPairs.push(no, value);
      const kept = parseItem(value);
      if (kept) {
        kept.no = normalizeNo(kept.no || no);
        keepRows.push({ field: String(no), item: withDefaults(kept) });
      }
    }
    if (keepPairs.length) cmds.push(['HSET', tmp, ...keepPairs]);
  }
  cmds.push(['RENAME', tmp, KEY_ITEMS]);
  await pipeline(cmds);
  const meta = await setMeta({
    imported_count: pairsOut.length / 2,
    import_mode: mode === 'merge' ? 'merge' : 'replace',
    last_change: { by: by || '', at: stamp, import: true },
  });
  // 入れた内容は手元にあるので、キャッシュはDBを読み直さずに作り直す
  const rows = keepRows;
  for (let i = 0; i + 1 < pairsOut.length; i += 2) {
    const item = parseItem(pairsOut[i + 1]);
    if (!item) continue;
    item.no = normalizeNo(item.no || pairsOut[i]);
    rows.push({ field: String(pairsOut[i]), item: withDefaults(item) });
  }
  cache = buildCache(metaStampOf(meta), rows, meta);
  return { count: pairsOut.length / 2, meta };
}

// ============================================================
// 疎通確認（?health=1）向けの軽い情報
//   全件は取らず、HLEN（件数）と sweep:meta（版）を1往復だけで読む。
// ============================================================
async function healthInfo() {
  const out = await pipeline([['HLEN', KEY_ITEMS], ['GET', KEY_META]]);
  const itemCount = Number(out && out[0] ? out[0].result : 0) || 0;
  const raw = out && out[1] ? out[1].result : null;
  let meta = {};
  if (raw) {
    try { meta = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch (e) { meta = {}; }
  }
  if (!meta || typeof meta !== 'object') meta = {};
  return {
    itemCount,
    version: metaStampOf(meta),
    updated_at: meta.updated_at || null,
  };
}

module.exports = {
  FIELDS,
  FAILED_REASON_MAX,
  OWNERS,
  HIDDEN_OWNERS,
  CAPS,
  KEY_ITEMS,
  KEY_META,
  KEY_COUNTER,
  KEY_APPLIED_DAYS,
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
  getItemForRead,
  healthInfo,
  metaStampOf,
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
};
