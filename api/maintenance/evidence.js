'use strict';
// POST /api/maintenance/evidence … 旧形式の evidence を sweep:evidence へ移すバックフィル（2026-12-21）
//   合言葉（x-chat-passcode）が必要。本文: { cursor?, max_no?, count? }
//   応答: { ok, cursor, done, scanned, migrated, max_no, metaVersion }
//   done:false のときは、返った cursor と max_no を付けてもう一度呼ぶ（HSCAN で少しずつ進む）。
//   done:true になったら、fatal フラグ（max_no / dups_ready / evidence_split）も立っている。
//   何度呼んでも安全（移行済みの項目は何もしない）。

const store = require('../../lib/store');
const { send, readBody, queryOf, authorized, fail } = require('../../lib/http');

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
    const cursor = body.cursor !== undefined && body.cursor !== null ? String(body.cursor) : (query.cursor !== undefined ? String(query.cursor) : '0');
    const maxNo = body.max_no !== undefined ? body.max_no : query.max_no;
    const count = body.count !== undefined ? body.count : query.count;
    const out = await store.migrateEvidenceStep(cursor, maxNo, count);
    return send(res, 200, Object.assign({ ok: true }, out));
  } catch (err) {
    return fail(res, err);
  }
};
