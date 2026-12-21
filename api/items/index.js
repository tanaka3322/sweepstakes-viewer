'use strict';
// GET  /api/items      … 全件取得（?q= 名前・主催の部分一致／?include_hidden=1 で「やらない」「応募しない」も含む／?failed=1 で「×」だけ）
//                        読み取りのたびに締切切れ（JST）を Redis から完全削除し、消した分を purged で返す
// POST /api/items      … 1件追加（No省略時は自動採番。追加前に締切切れを片付ける）／{items:[…],mode:"replace"|"merge"} でまとめて投入

const store = require('../../lib/store');
const { send, sendNotModified, etagOf, ifNoneMatchHit, readBody, queryOf, authorized, actor, isAppRequest, fail } = require('../../lib/http');

// 画面・外部連携の動作確認用の版（package.json の version と揃える）
const APP_VERSION = '1.6.0';
// 本番でどのコミットが動いているか（Vercel が入れる環境変数。ローカルでは null）
const APP_COMMIT = String(process.env.VERCEL_GIT_COMMIT_SHA || '').slice(0, 7) || null;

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
      // 全件（約3MB）は取らず、HLEN（件数）と sweep:meta（版）だけで疎通を見る
      const configured = store.isConfigured();
      let reachable = false;
      let itemCount = null;
      let evidenceCount = null;
      let indexed = null;
      let evidenceSplit = null;
      let version = null;
      let error = null;
      if (configured) {
        try {
          const info = await store.healthInfo();
          reachable = true;
          itemCount = info.itemCount;
          evidenceCount = info.evidenceCount;
          indexed = info.indexed;
          evidenceSplit = info.evidence_split;
          version = info.version;
        } catch (e) {
          error = String((e && e.message) || e);
        }
      }
      return send(res, configured && reachable ? 200 : 503, {
        ok: configured && reachable,
        backend: 'upstash-redis',
        app: APP_VERSION,
        commit: APP_COMMIT,
        configured,
        reachable,
        itemCount,
        evidenceCount,
        indexed,
        evidence_split: evidenceSplit,
        version,
        error,
      });
    }

    if (!authorized(req, body, query)) {
      return send(res, 401, { ok: false, error: 'bad_passcode' });
    }

    if (method === 'GET') {
      // 締切切れは読み取りのたびに削除するが、前回の削除から十分たっていなければ
      // 実際には消さずに一覧から外すだけ（書き込み＝rev を減らす。2026-12-09）。
      // ?fresh=1 はキャッシュの猶予を飛ばしてDBから読み直す（書き込み側の確認用）。
      // 外部の道具が使う ?t=<時刻> のキャッシュ避けも同じ意味に扱う（従来どおり「いまの内容」を返す）。
      const fresh = String(query.fresh || '') === '1' || query.t !== undefined;
      // 画面（アプリ）から開いたときは、バッジはアプリ側で合わせるので通知は送らない
      const silent = isAppRequest(req);
      const purge = await store.purgeExpired(undefined, { fresh, silent });
      // アプリを開いたときは、いま表示する件数を「見た」としてそろえる（通知は送らない）。
      // ただし猶予中で手元の内容が古いかもしれない（stale）ときは、正しい版に当てないので触らない。
      if (silent && store.lastCacheState() !== 'stale') await store.syncBadgeFromCache({ silent: true });
      let items = purge.remaining;
      const includeHidden = String(query.include_hidden || '') === '1';
      if (!includeHidden) {
        items = items.filter((it) => !store.HIDDEN_OWNERS.includes(String(it.owner || '').trim()));
      }
      items = items.filter((it) => matchesQuery(it, String(query.q || '').trim()));
      // failed=1 … 応募しようとしてできなかった「×」だけを返す（×は非表示にしない）
      const onlyFailed = String(query.failed || '') === '1';
      if (onlyFailed) items = items.filter((it) => String(it.failed || '') === '×');
      // 一覧では evidence（長文の根拠）を返さない（中身は空文字）。詳細表示や1件取得では返る。
      // 従来どおり全件の evidence も欲しい呼び出しは ?evidence=1（または ?include_evidence=1）を付ける。
      //   ※このときだけ sweep:evidence を1回 HGETALL する（約1MB）。
      const includeEvidence = String(query.evidence || '') === '1' || String(query.include_evidence || '') === '1';
      if (includeEvidence) items = await store.attachEvidence(items);
      const meta = purge.meta || {};
      // ETag：全件の中身（版）と検索条件が同じなら、本文を送らず 304 を返せる。
      // この取得で消した締切切れ（purged）も含めるので、同じ版でも中身が違えば別の値になる。
      const stamp = purge.stamp || store.metaStampOf(meta);
      const cond = [
        'q=' + String(query.q || ''),
        'hidden=' + (includeHidden ? '1' : '0'),
        'failed=' + (onlyFailed ? '1' : '0'),
        'ev=' + (includeEvidence ? '1' : '0'),
      ].join('&');
      const etag = etagOf(stamp + '|' + cond + '|' + purge.purged.map((p) => String(p.no)).sort().join(',')
        + '|x=' + (purge.excluded || []).slice().sort().join(','));
      // 計測用：HIT（版が同じ）／STALE（猶予で手元の内容）／MISS（全件を読み直した）
      res.setHeader('X-Sweep-Cache', store.lastCacheState());
      if (ifNoneMatchHit(req, etag)) return sendNotModified(res, etag);
      res.setHeader('ETag', etag);
      res.setHeader('X-Sweep-ETag', etag);
      return send(res, 200, {
        ok: true,
        source: 'db',
        // 本文にも ETag を入れる：Vercel の圧縮/キャッシュが応答ヘッダーを置き換えても、
        // 画面が次の取得で If-None-Match（X-Sweep-If-None-Match）に使えるようにするため。
        etag,
        count: items.length,
        evidence_included: includeEvidence,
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
        const out = await store.importItems(body.items, mode, actor(req, body), { silent: isAppRequest(req) });
        // まとめ投入の応答に全件を含めるために、もう一度全件を読み直す（HGETALL）ことはしない。
        // 応答の items は、手元にある分（replace なら全件、merge なら更新分＋キャッシュがあれば全件）だけ。
        return send(res, 200, {
          ok: true,
          mode,
          imported: out.count,
          count: out.totalCount === undefined ? out.count : out.totalCount,
          items: out.items || [],
          updated_at: out.meta.updated_at,
        });
      }
      // 1件追加
      const src = body.item && typeof body.item === 'object' ? body.item : body;
      const item = await store.addItem(src, actor(req, body), src && src.no, { silent: isAppRequest(req) });
      return send(res, 201, { ok: true, item });
    }

    res.setHeader('Allow', 'GET, POST');
    return send(res, 405, { ok: false, error: 'method_not_allowed' });
  } catch (err) {
    return fail(res, err);
  }
};
