'use strict';
// GET  /api/items      … 全件取得（?q= 名前・主催の部分一致／?include_hidden=1 で「やらない」「応募しない」も含む／?failed=1 で「×」だけ）
//                        読み取りのたびに締切切れ（JST）を Redis から完全削除し、消した分を purged で返す
// POST /api/items      … 1件追加（No省略時は自動採番。追加前に締切切れを片付ける）／{items:[…],mode:"replace"|"merge"} でまとめて投入

const store = require('../../lib/store');
const { send, readBody, queryOf, authorized, actor, fail } = require('../../lib/http');

// 検索（?q=）。キャンペーン名・主催の部分一致に加えて、No でも当たるようにする。
// 「272」「#272」「No.272」「no272」「ＮＯ．２７２」のどれでも No にマッチ。
// 全角の英数字・記号は半角に直してから見る。
// ※ public/logic.js の matchesQuery と同じ規則（画面とAPIで揃える）。
function toHalfDigits(s) {
  return String(s == null ? '' : s)
    .replace(/[\uFF01-\uFF5E]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
    .replace(/\u3000/g, ' ');
}

function matchesQuery(item, q) {
  const needle = toHalfDigits(q).trim().toLowerCase();
  if (!needle) return true;
  if (String(item.name || '').toLowerCase().includes(needle)) return true;
  if (String(item.sponsor || '').toLowerCase().includes(needle)) return true;
  const no = toHalfDigits(item.no == null ? '' : item.no).trim();
  if (!no) return false;
  // 「272」「#272」「No.272」だけを No 検索として扱う（名前に数字が混ざる語で No が大量に当たらないように）
  const m = needle.match(/^(?:no[.\s:：]*|#)?(\d+)$/);
  if (!m) return false;
  const digits = m[1];
  if (no === digits) return true;
  // 先頭ゼロの違い（0272 と 272）を吸収
  if (String(parseInt(no, 10)) === String(parseInt(digits, 10))) return true;
  return no.includes(digits);   // 数字だけの入力は No の部分一致も拾う
}

module.exports = async (req, res) => {
  const method = (req.method || 'GET').toUpperCase();
  const query = queryOf(req);
  const body = readBody(req);

  try {
    if (method === 'GET' && query.health) {
      const configured = store.isConfigured();
      let reachable = false;
      let itemCount = null;
      let error = null;
      if (configured) {
        try {
          const items = await store.listItems();
          reachable = true;
          itemCount = items.length;
        } catch (e) {
          error = String((e && e.message) || e);
        }
      }
      return send(res, configured && reachable ? 200 : 503, {
        ok: configured && reachable,
        backend: 'upstash-redis',
        configured,
        reachable,
        itemCount,
        error,
      });
    }

    if (!authorized(req, body, query)) {
      return send(res, 401, { ok: false, error: 'bad_passcode' });
    }

    if (method === 'GET') {
      // 読み取りのたびに締切切れを Redis から完全削除する（期限切れ0件なら書き込みなし）
      const purge = await store.purgeExpired();
      let items = purge.remaining;
      const includeHidden = String(query.include_hidden || '') === '1';
      if (!includeHidden) {
        items = items.filter((it) => !store.HIDDEN_OWNERS.includes(String(it.owner || '').trim()));
      }
      items = items.filter((it) => matchesQuery(it, String(query.q || '').trim()));
      // failed=1 … 応募しようとしてできなかった「×」だけを返す（×は非表示にしない）
      const onlyFailed = String(query.failed || '') === '1';
      if (onlyFailed) items = items.filter((it) => String(it.failed || '') === '×');
      const meta = await store.getMeta();
      return send(res, 200, {
        ok: true,
        source: 'db',
        count: items.length,
        items,
        updated_at: meta.updated_at || null,
        // この取得で実際に消した締切切れ（0件なら count:0）。消した中身も返して確認できるようにする
        purged: { count: purge.purged.length, items: purge.purged },
      });
    }

    if (method === 'POST') {
      // まとめて投入（初回移行・復旧用）
      if (Array.isArray(body.items)) {
        const mode = body.mode === 'merge' ? 'merge' : 'replace';
        const out = await store.importItems(body.items, mode, actor(req, body));
        const saved = await store.listItems();
        return send(res, 200, {
          ok: true,
          mode,
          imported: out.count,
          count: saved.length,
          items: saved,
          updated_at: out.meta.updated_at,
        });
      }
      // 1件追加
      const src = body.item && typeof body.item === 'object' ? body.item : body;
      const item = await store.addItem(src, actor(req, body), src && src.no);
      return send(res, 201, { ok: true, item });
    }

    res.setHeader('Allow', 'GET, POST');
    return send(res, 405, { ok: false, error: 'method_not_allowed' });
  } catch (err) {
    return fail(res, err);
  }
};
