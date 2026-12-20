'use strict';
// POST /api/push/test … テスト通知を送る（購読中の端末へ。notified は変えない）
//   本文: { endpoint?, by? }
//   応答: { ok:true, pushed, sent, failed, gone, subscribers, count }
//   件数はサーバーが数えた「未振り分け」タブの件数（画面から渡された数は使わない）。

const store = require('../../lib/store');
const push = require('../../lib/push');
const { send, readBody, queryOf, authorized, actor, fail } = require('../../lib/http');

module.exports = async (req, res) => {
  const method = (req.method || 'POST').toUpperCase();
  const query = queryOf(req);
  const body = readBody(req);

  try {
    if (!authorized(req, body, query)) {
      return send(res, 401, { ok: false, error: 'bad_passcode' });
    }
    if (method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return send(res, 405, { ok: false, error: 'method_not_allowed' });
    }
    let count = 0;
    try {
      const c = await store.unassignedCountNow();
      count = c.count;
    } catch (e) { /* 0件として送る */ }
    const endpoint = body.endpoint ? String(body.endpoint) : '';
    const out = await push.sendTest(count, { endpoint });
    return send(res, 200, {
      ok: true,
      pushed: out.sent > 0,
      sent: out.sent,
      failed: out.failed,
      gone: out.gone,
      subscribers: out.subscribers,
      configured: push.publicInfo().configured,
      count,
      by: actor(req, body) || undefined,
      errors: out.errors && out.errors.length ? out.errors : undefined,
    });
  } catch (err) {
    return fail(res, err);
  }
};
