'use strict';
// POST   /api/push/subscribe … 通知の購読を登録する
//   本文: { subscription:{ endpoint, keys:{p256dh,auth}, expirationTime? }, count?, by? }
//   応答: { ok:true, subscribed:true, subscribers, count }
//   ・count（画面が持っている未振り分け件数）を基準にして、登録直後に溜まっている分を通知しない。
// DELETE /api/push/subscribe … 購読を解除する
//   本文: { endpoint }（または ?endpoint=）
//   応答: { ok:true, removed, subscribers }

const push = require('../../lib/push');
const { send, readBody, queryOf, authorized, actor, fail } = require('../../lib/http');

function toCount(v) {
  if (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 1000000) return v;
  if (typeof v === 'string' && /^\d+$/.test(v.trim())) {
    const n = Number(v.trim());
    if (Number.isInteger(n) && n >= 0 && n <= 1000000) return n;
  }
  return null;
}

module.exports = async (req, res) => {
  const method = (req.method || 'POST').toUpperCase();
  const query = queryOf(req);
  const body = readBody(req);

  try {
    if (!authorized(req, body, query)) {
      return send(res, 401, { ok: false, error: 'bad_passcode' });
    }

    if (method === 'POST') {
      const sub = body.subscription && typeof body.subscription === 'object' ? body.subscription : body;
      const out = await push.subscribe(sub);
      // 基準の件数（前回通知件数 notified）を今の件数に合わせる（通知は送らない）。
      // 画面から送られた count を優先（画面の一覧から数えた値で、追加の全件読みをしない）。
      let base = toCount(body.count);
      if (base === null) {
        const state = await push.readState().catch(() => null);
        if (state && Number.isInteger(state.count)) base = state.count;
      }
      if (base !== null) await push.syncCount(base, { silent: true });
      return send(res, 200, {
        ok: true,
        subscribed: true,
        subscribers: out.subscribers,
        count: base,
        configured: push.publicInfo().configured,
        by: actor(req, body) || undefined,
      });
    }

    if (method === 'DELETE') {
      const endpoint = String(body.endpoint || query.endpoint || '').trim();
      const out = await push.unsubscribe(endpoint);
      return send(res, 200, { ok: true, removed: out.removed, subscribers: out.subscribers });
    }

    res.setHeader('Allow', 'POST, DELETE');
    return send(res, 405, { ok: false, error: 'method_not_allowed' });
  } catch (err) {
    return fail(res, err);
  }
};
