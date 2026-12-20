'use strict';
// GET /api/push/key … 通知・バッジ設定のための情報
//   { ok:true, configured, publicKey, count, exact, subscribers, notified, last_push, last_seen_at }
//   ・publicKey は購読（pushManager.subscribe）に使う VAPID 公開鍵。秘密鍵は返さない。
//   ・count は「未振り分け」タブの件数（キリ番カウンターではない）。
//   ・合言葉（x-chat-passcode）が必要。画面の「🔔 通知・バッジ設定」からも開く。

const store = require('../../lib/store');
const push = require('../../lib/push');
const { send, readBody, queryOf, authorized, fail } = require('../../lib/http');

module.exports = async (req, res) => {
  const method = (req.method || 'GET').toUpperCase();
  const query = queryOf(req);
  const body = readBody(req);

  try {
    if (!authorized(req, body, query)) {
      return send(res, 401, { ok: false, error: 'bad_passcode' });
    }
    if (method !== 'GET') {
      res.setHeader('Allow', 'GET');
      return send(res, 405, { ok: false, error: 'method_not_allowed' });
    }
    const info = push.publicInfo();
    let count = null;
    let exact = false;
    try {
      const c = await store.unassignedCountNow();
      count = c.count;
      exact = c.exact;
    } catch (e) { /* count は取れなくても鍵は返す */ }
    const state = await push.readState().catch(() => null);
    const subs = await push.readSubs().catch(() => []);
    return send(res, 200, Object.assign({ ok: true }, info, {
      count,
      exact,
      subscribers: subs.length,
      notified: state && Number.isInteger(state.notified) ? state.notified : null,
      last_push: state && state.last_push ? state.last_push : null,
      last_seen_at: state && state.last_seen_at ? state.last_seen_at : null,
    }));
  } catch (err) {
    return fail(res, err);
  }
};
