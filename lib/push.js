'use strict';
// Web Push 通知・アプリアイコンバッジ（未振り分け件数）の配信
//
// Upstash の帯域を増やさないため、専用の軽量キーだけを使う（HGETALL や全件の読み直しはしない）:
//   sweep:push_subs  … 購読の配列（JSON文字列。1件数百バイト）
//   sweep:push_state … 状態（JSON文字列 { count, notified, updated_at, last_push, last_seen_at }）
//     count    … いま分かっている未振り分け件数
//     notified … 最後にバッジ／通知へ反映した件数（これと違う件数になったら通知する）
// 既存の sweep:items / sweep:meta / sweep:cache の仕組みには触らない。

const KEY_SUBS = 'sweep:push_subs';
const KEY_STATE = 'sweep:push_state';
const MAX_SUBS = 10;
const DEFAULT_SUBJECT = 'mailto:amuzak3150@gmail.com';
const BY_MAX = 20;
// 通知の「by ○○」に使わない値（画面からの操作・自動処理・不明など、人名として出さないもの）
const BY_IGNORE = ['サイト', '画面', 'アプリ', 'web', 'api', 'system', '自動', '不明', 'unknown', '-', '—', 'ー', '・'];

// 通知の末尾に付ける担当者名を1つ分に整える。空や人名でない値は '' にする。
function cleanBy(value) {
  if (value === undefined || value === null) return '';
  const s = String(value).trim().replace(/^by\s+/i, '').slice(0, BY_MAX).trim();
  if (!s) return '';
  const low = s.toLowerCase();
  if (BY_IGNORE.indexOf(s) >= 0 || BY_IGNORE.indexOf(low) >= 0) return '';
  return s;
}

// 何人分かを「きなこ・ゆず」のようにまとめる（重複は除く）。空なら ''。
function joinBy(value) {
  const list = Array.isArray(value) ? value : [value];
  const names = [];
  for (const v of list) {
    if (v === undefined || v === null) continue;
    for (const part of String(v).split(/[・、,，|\/]/)) {
      const s = cleanBy(part);
      if (s && names.indexOf(s) < 0) names.push(s);
    }
  }
  return names.join('・');
}

// テスト用に送信だけ差し替えられるようにしておく（本番は web-push で送る）
let testSender = null;
function setSenderForTest(fn) { testSender = fn || null; }

// store.js をあとから読み込む（store.js → push.js の循環参照を避けるため、呼び出し時に読む）
function command(cmd) {
  const store = require('./store');
  return store.redisCommand(cmd);
}

function vapidConfig() {
  const publicKey = String(process.env.VAPID_PUBLIC_KEY || '').trim();
  const privateKey = String(process.env.VAPID_PRIVATE_KEY || '').trim();
  const subject = String(process.env.VAPID_SUBJECT || DEFAULT_SUBJECT).trim();
  return { publicKey, privateKey, subject, configured: Boolean(publicKey && privateKey) };
}

// 画面に渡してよい情報（公開鍵と、設定済みかどうかだけ。秘密鍵は返さない）
function publicInfo() {
  const v = vapidConfig();
  return { configured: v.configured, publicKey: v.configured ? v.publicKey : '' };
}

async function readState() {
  const raw = await command(['GET', KEY_STATE]);
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  try {
    const v = JSON.parse(String(raw));
    return v && typeof v === 'object' ? v : null;
  } catch (e) {
    return null;
  }
}

async function writeState(state) {
  await command(['SET', KEY_STATE, JSON.stringify(state)]);
}

function cleanSubscription(input) {
  if (!input || typeof input !== 'object') return null;
  const endpoint = String(input.endpoint || '').trim();
  if (!/^https:\/\//i.test(endpoint) || endpoint.length > 1024) return null;
  try { new URL(endpoint); } catch (e) { return null; }
  const keys = input.keys && typeof input.keys === 'object' ? input.keys : null;
  if (!keys) return null;
  const p256dh = String(keys.p256dh || '').trim();
  const auth = String(keys.auth || '').trim();
  if (!p256dh || !auth || p256dh.length > 256 || auth.length > 128) return null;
  const exp = input.expirationTime;
  return {
    endpoint,
    keys: { p256dh, auth },
    expirationTime: typeof exp === 'number' && Number.isFinite(exp) ? exp : null,
  };
}

async function readSubs() {
  const raw = await command(['GET', KEY_SUBS]);
  if (!raw) return [];
  let list = raw;
  if (typeof list === 'string') {
    try { list = JSON.parse(list); } catch (e) { return []; }
  }
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    const clean = cleanSubscription(item);
    if (!clean) continue;
    out.push(Object.assign(clean, item && item.added_at ? { added_at: String(item.added_at) } : {}));
  }
  return out;
}

async function writeSubs(list) {
  await command(['SET', KEY_SUBS, JSON.stringify(list)]);
}

// 購読の登録（同じ endpoint は置き換える。上限を超えたら古いものから落とす）
async function subscribe(input) {
  const sub = cleanSubscription(input);
  if (!sub) throw new Error('bad_subscription');
  const list = await readSubs();
  const next = list.filter((s) => s.endpoint !== sub.endpoint);
  next.push(Object.assign({}, sub, { added_at: new Date().toISOString() }));
  const trimmed = next.slice(-MAX_SUBS);
  await writeSubs(trimmed);
  return { subscription: sub, subscribers: trimmed.length };
}

async function unsubscribe(endpoint) {
  const ep = String(endpoint || '').trim();
  if (!ep) throw new Error('bad_subscription');
  const list = await readSubs();
  const next = list.filter((s) => s.endpoint !== ep);
  if (next.length !== list.length) await writeSubs(next);
  return { removed: list.length - next.length, subscribers: next.length };
}

function buildPayload(count, prev, opts) {
  const o = opts || {};
  const diff = typeof prev === 'number' ? count - prev : null;
  // 誰が追加・更新したか。テスト通知と、名前が分からないときは付けない。
  const by = o.test ? '' : joinBy(o.by);
  let body;
  if (o.test) body = 'テスト通知です。未振り分けは ' + count + '件です。';
  else if (count === 0) body = '未振り分けは 0件になりました（前回 ' + prev + '件）';
  else if (diff !== null && diff > 0) body = '未振り分けが ' + count + '件になりました（+' + diff + '件）';
  else if (diff !== null && diff < 0) body = '未振り分けが ' + count + '件になりました（' + diff + '件／前回 ' + prev + '件）';
  else body = '未振り分けは ' + count + '件です。';
  if (by) body += ' by ' + by;
  const payload = {
    type: o.type || 'sweep-badge',
    count,
    prev: typeof prev === 'number' ? prev : null,
    title: o.test ? '懸賞リスト：テスト通知' : '未振り分け ' + count + '件',
    body,
    url: '/',
    tag: 'sweep-unassigned',
    ts: Date.now(),
  };
  if (o.test) payload.test = true;
  if (by) payload.by = by;
  return payload;
}

function statusOfError(e) {
  const n = Number(e && (e.statusCode || (e.response && e.response.statusCode)));
  return Number.isFinite(n) ? n : null;
}

// すべての購読へ1つの知らせを送る。404/410 の購読は消す対象として返す。
async function sendToSubs(subs, payload) {
  const v = vapidConfig();
  if (!testSender && !v.configured) return { sent: 0, failed: subs.length, gone: [], errors: [] };
  const body = JSON.stringify(payload);
  const options = { TTL: 3600, urgency: 'high' };
  let webpush = null;
  if (!testSender) {
    webpush = require('web-push');
    webpush.setVapidDetails(v.subject, v.publicKey, v.privateKey);
  }
  let sent = 0;
  const gone = [];
  const errors = [];
  for (const sub of subs) {
    try {
      if (testSender) await testSender(sub, body, options);
      else await webpush.sendNotification(sub, body, options);
      sent += 1;
    } catch (e) {
      const code = statusOfError(e);
      if (code === 404 || code === 410) gone.push(sub.endpoint);
      else errors.push({ endpoint: String(sub.endpoint || '').slice(0, 80), statusCode: code, error: String((e && e.message) || e).slice(0, 200) });
    }
  }
  return { sent, failed: errors.length, gone, errors };
}

// 件数が変わったときだけ通知する本体。
//   silent … 通知は送らず、見たものとして notified を今の件数に合わせる（アプリを開いているとき）
async function applyCountToState(state, count, opts) {
  const o = opts || {};
  const now = new Date().toISOString();
  // 初回（状態が無い）は基準を作るだけ。デプロイ直後にまとめて通知しない。
  if (!state || typeof state !== 'object' || !Number.isInteger(state.notified)) {
    const st = Object.assign({}, state && typeof state === 'object' ? state : {}, { count, notified: count, updated_at: now });
    await writeState(st);
    return { ok: true, initialized: true, pushed: false, changed: false, count, prev: null };
  }
  const prev = state.notified;
  const changed = count !== prev;
  if (!changed) {
    // 件数が同じなら書き込みもしない（読み取りだけのときに Redis へ余分な書き込みを出さない）
    if (state.count !== count) {
      await writeState(Object.assign({}, state, { count, updated_at: now }));
    }
    return { ok: true, initialized: true, pushed: false, changed: false, count, prev };
  }
  if (o.silent) {
    const st = Object.assign({}, state, { count, notified: count, updated_at: now, last_seen_at: now });
    await writeState(st);
    return { ok: true, initialized: true, pushed: false, changed: true, silent: true, count, prev };
  }
  const subs = await readSubs();
  if (!subs.length || !vapidConfig().configured) {
    // 送り先が無い／キー未設定のときは、今の件数を反映済みにする（あとで購読したときに古い差分を蒸し返さない）
    const st = Object.assign({}, state, { count, notified: count, updated_at: now });
    await writeState(st);
    return {
      ok: true, initialized: true, pushed: false, changed: true, count, prev,
      subscribers: subs.length, configured: vapidConfig().configured,
    };
  }
  const payload = buildPayload(count, prev, o);
  const result = await sendToSubs(subs, payload);
  let remainingSubs = subs;
  if (result.gone.length) {
    const goneSet = new Set(result.gone);
    remainingSubs = subs.filter((s) => !goneSet.has(s.endpoint));
    await writeSubs(remainingSubs);
  }
  const st = Object.assign({}, state, { count, updated_at: now });
  // 1件でも届いた（または届いた購読がもう無い）なら通知済みにする。全部失敗なら次の変化でもう一度試す。
  if (result.sent > 0 || result.failed === 0) st.notified = count;
  st.last_push = {
    at: now, count, prev, sent: result.sent, failed: result.failed, gone: result.gone.length,
    subscribers: remainingSubs.length,
  };
  if (o.source) st.last_push.source = String(o.source).slice(0, 40);
  if (payload.by) st.last_push.by = payload.by;
  await writeState(st);
  return {
    ok: true, initialized: true, pushed: result.sent > 0, changed: true, count, prev,
    sent: result.sent, failed: result.failed, gone: result.gone.length, subscribers: remainingSubs.length,
  };
}

// 今の件数を反映する（同じ件数なら何も書かない）
async function syncCount(count, opts) {
  if (!Number.isInteger(count) || count < 0) {
    return { ok: false, error: 'bad_count', pushed: false };
  }
  const state = await readState();
  return applyCountToState(state, count, opts);
}

// 状態の件数に増減を足す（書き込みを受けたインスタンスにキャッシュが無いとき用）。
// 状態がまだ無いときは initialized:false を返し、呼び出し側で正しい数を数え直してもらう。
async function adjustCount(delta, opts) {
  if (!Number.isInteger(delta) || delta === 0) return { ok: true, initialized: true, pushed: false, changed: false, adjusted: 0 };
  const state = await readState();
  if (!state || !Number.isInteger(state.count)) return { ok: true, initialized: false, pushed: false, changed: false };
  const next = Math.max(0, state.count + delta);
  const out = await applyCountToState(state, next, opts);
  out.adjusted = delta;
  out.initialized = true;
  return out;
}

// 今の件数をそのまま届ける（テスト通知・管理用）。notified は変えない。
async function sendTest(count, opts) {
  const o = opts || {};
  const n = Number.isInteger(count) && count >= 0 ? count : 0;
  const all = await readSubs();
  const targets = o.endpoint ? all.filter((s) => s.endpoint === String(o.endpoint)) : all;
  if (!targets.length) return { ok: true, sent: 0, failed: 0, gone: 0, subscribers: all.length };
  const payload = buildPayload(n, null, { test: true });
  const result = await sendToSubs(targets, payload);
  let remainingSubs = all;
  if (result.gone.length) {
    const goneSet = new Set(result.gone);
    remainingSubs = all.filter((s) => !goneSet.has(s.endpoint));
    await writeSubs(remainingSubs);
  }
  return {
    ok: true, sent: result.sent, failed: result.failed, gone: result.gone.length,
    errors: result.errors, subscribers: remainingSubs.length, count: n,
  };
}

module.exports = {
  KEY_SUBS,
  KEY_STATE,
  MAX_SUBS,
  BY_IGNORE,
  cleanBy,
  joinBy,
  publicInfo,
  vapidConfig,
  readState,
  writeState,
  readSubs,
  writeSubs,
  subscribe,
  unsubscribe,
  syncCount,
  adjustCount,
  sendTest,
  buildPayload,
  setSenderForTest,
};
