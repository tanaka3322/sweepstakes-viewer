"use strict";
// 振り分け・並べ替えの判定（画面から使う純粋な関数）
//
// 画面（index.html）とローカルテスト（tests/）で同じ判定を使うために分けてある。
// ブラウザでは window.SWEEP_LOGIC、Node では module.exports で読める。
(function (root) {
  var TAB_NAMES = {
    unassigned: "未振り分け",
    assigned: "振り分け済み",
    done: "応募済み",
    daily: "毎日応募",
    failed: "×（できなかった）",
    skip: "やらない",
  };
  var HIDDEN_OWNERS = ["やらない", "応募しない"];
  var OWNER_FILTERS = ["全員", "本人", "むぎ", "きなこ", "パッド"];
  // 毎日応募タブは担当が決まっていない案件も混ざるので、「未振り分け」も選べる。
  var UNASSIGNED_FILTER = "未振り分け";
  var DAILY_FILTERS = ["全員", "未振り分け", "本人", "むぎ", "きなこ", "パッド"];

  function parseDeadline(s) {
    if (!s) return null;
    var m = String(s).match(/(\d{4})\/(\d{1,2})\/(\d{1,2})(?:\s+(\d{1,2}):(\d{2}))?/);
    if (!m) return null;
    return new Date(+m[1], +m[2] - 1, +m[3], +(m[4] || 23), +(m[5] || 59), 59);
  }
  function startOfDay(d) { var x = new Date(d); x.setHours(0, 0, 0, 0); return x; }
  function daysLeft(dl, now) {
    if (!dl) return null;
    return Math.round((startOfDay(dl) - startOfDay(now)) / 86400000);
  }

  function ownerOf(it) { return String((it && it.owner) || "").trim(); }
  // 登録者（created_by）。旧データは空なので、そのときはカードに何も出さない。
  function creatorOf(it) { return String((it && it.created_by) || "").trim(); }

  // 可否（1/2/3）の言い換え。画面の担当ボタンと詳細欄で同じものを使う。
  var CAP_LABEL = { "1": "できる", "2": "たぶんできる", "3": "できない" };
  // 担当ボタンの2行目に出す短い言い換え（4列に並べても折り返さない長さ）。
  var CAP_SHORT = { "1": "できる", "2": "たぶん", "3": "できない" };

  function pad2(n) { return n < 10 ? "0" + n : "" + n; }
  // 時刻（ISO）を JST の "YYYY/MM/DD HH:MM" に。読めなければ空文字。
  function fmtJst(iso) {
    if (!iso) return "";
    var t = Date.parse(String(iso));
    if (!isFinite(t)) return "";
    var d = new Date(t + 9 * 3600 * 1000);
    return d.getUTCFullYear() + "/" + pad2(d.getUTCMonth() + 1) + "/" + pad2(d.getUTCDate())
      + " " + pad2(d.getUTCHours()) + ":" + pad2(d.getUTCMinutes());
  }

  // カードの「詳細」（折りたたみ）に出す行。カード上に出ていない
  // decision / agent_can / evidence / mugi・kinako・pad / created_* / updated_* をここに集める。
  // 値が無い行は返さない（旧データで空欄が並ばないように）。
  function detailPairs(it) {
    var o = it || {};
    var rows = [];
    var dec = String(o.decision || "").trim();
    if (dec) rows.push({ label: "判定", value: dec });
    var can = String(o.agent_can || "").trim();
    if (can) rows.push({ label: "代行", value: can });
    var caps = [];
    [["むぎ", "mugi"], ["きなこ", "kinako"], ["パッド", "pad"]].forEach(function (p) {
      var v = String(o[p[1]] == null ? "" : o[p[1]]).trim();
      if (CAP_LABEL[v]) caps.push(p[0] + " " + CAP_LABEL[v]);
    });
    if (caps.length) rows.push({ label: "可否", value: caps.join(" ／ ") });
    var ev = String(o.evidence || "").trim();
    if (ev) rows.push({ label: "根拠", value: ev });
    var fr = String(o.failed_reason || "").trim();
    if (fr) rows.push({ label: "×の理由", value: fr });
    var made = [creatorOf(o), fmtJst(o.created_at)].filter(Boolean).join(" ／ ");
    if (made) rows.push({ label: "登録", value: made });
    var mod = [String(o.updated_by || "").trim(), fmtJst(o.updated_at)].filter(Boolean).join(" ／ ");
    if (mod) rows.push({ label: "更新", value: mod });
    return rows;
  }
  function isSkip(it) { return HIDDEN_OWNERS.indexOf(ownerOf(it)) >= 0; }
  function isUnassigned(it) {
    var o = ownerOf(it);
    return o === "" || o === "未振り分け" || o === "未定" || o === "保留" || o === "-" || o === "—";
  }
  function isDone(it) { return String((it && it.status) || "").startsWith("応募済"); }
  function isDaily(it) {
    var v = String((it && it.daily) || "").trim();
    return v.indexOf("○") >= 0 || v.indexOf("◯") >= 0;
  }
  function isFailed(it) { return String((it && it.failed) || "").trim() === "×"; }
  function dailyActive(it, now) {
    if (!isDaily(it)) return false;
    var left = daysLeft(parseDeadline(it.deadline), now || new Date());
    return left === null || left >= 0;
  }

  // 振り分けの優先順位：やらない／応募しない ＞ × ＞ 毎日応募 ＞ 未振り分け／応募済み／振り分け済み
  function tabOf(it, now) {
    if (isSkip(it)) return "skip";
    if (isFailed(it)) return "failed";
    if (dailyActive(it, now)) return "daily";
    if (isUnassigned(it)) return "unassigned";
    if (isDone(it)) return "done";
    return "assigned";
  }

  // ===== X案件の判定（「X案件をパッドへ」ボタン用・2026-12-23） =====
  // 実データ（2026-12-23時点の全2279件・未振り分け113件）で確かめた規則：
  //  1. category に X の区分がある（「②本人協力（X）」「②本人協力（会員登録／X）」「Xフォロー…」など）→ X案件
  //     （X区分の958件のうち747件がパッド担当。Xの投稿・リポストはパッドが代行する）
  //  2. url が x.com / twitter.com の投稿 → X案件（区分が「その他」等でも投稿先がXのものがある）
  //  3. user_must などに「Xアカウントでフォロー」「公式Xをフォロー」「Xに投稿」など
  //     X上での操作が書かれている → X案件（区分が「その他」「会員登録」の混在案件。例: No.8929・8952・8973）
  //  誤って拾わないための守り：
  //    ・英単語や型番の中の X（FAX・NEXON・Airdog X1D・ブースタープロX2）と「Xフォロー不要」は拾わない
  //    ・Instagram の「リポスト」は X の語が無いので拾わない（例: No.8988）
  //    ・「連絡先（メールアドレスまたはXアカウント）」のように聞くだけで操作の語が近くに無いものは拾わない（例: No.8038）
  var X_CATEGORY_RE = /(?:^|[^A-Za-z])(?:X|Ｘ|Twitter|ツイッター|𝕏)(?=[^A-Za-z]|$)/;
  var X_URL_RE = /^https?:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\//i;
  var X_TERM_SRC = "公式X|Xアカウント|X（旧|X\\(旧|旧Twitter|Twitter|ツイッター|𝕏|(?:^|[^A-Za-z0-9_])[XＸ](?=$|[でにをのはもへ（(、。\\s])";
  var X_ACTION_SRC = "フォロー|リポスト|リツイート|引用|投稿|ポスト|ツイート";
  // X の語の近く（同じ文の中・25文字以内）に操作があるか／操作の近くに X の語があるか
  var X_TERM_ACTION_RE = new RegExp("(?:" + X_TERM_SRC + ")[^。\\n]{0,25}(?:" + X_ACTION_SRC + ")");
  var X_ACTION_TERM_RE = new RegExp("(?:" + X_ACTION_SRC + ")[^。\\n]{0,15}(?:" + X_TERM_SRC + ")");
  function isXItem(it) {
    var o = it || {};
    if (X_CATEGORY_RE.test(String(o.category || ""))) return true;
    if (X_URL_RE.test(String(o.url || "").trim())) return true;
    var text = [o.user_must, o.name, o.agent_can].filter(Boolean).join("。");
    return X_TERM_ACTION_RE.test(text) || X_ACTION_TERM_RE.test(text);
  }

  // 締切を過ぎているか（画面の「期限切れ」と同じく、締切の日時を過ぎたもの）
  function isPastDeadline(it, now) {
    var dl = parseDeadline(it && it.deadline);
    if (!dl) return false;
    return dl.getTime() < (now || new Date()).getTime();
  }

  // 「X案件をパッドへ」ボタンの対象＝いま「未振り分け」タブに入るX案件（期限切れは除く）。
  // 未振り分けタブの判定（tabOf === "unassigned"）をそのまま使うので、画面のタブとずれない。
  function xpadTargets(list, now) {
    var n = now || new Date();
    return (list || []).filter(function (it) {
      return tabOf(it, n) === "unassigned" && !isPastDeadline(it, n) && isXItem(it);
    });
  }

  // キリ番（応募数の区切り）。100ごと・1000ごと・3桁以上のゾロ目（111・777・2222 など）。
  function isKiri(n) {
    var v = Number(n);
    if (!Number.isInteger(v) || v <= 0) return false;
    if (v % 1000 === 0) return true;
    if (v >= 100 && v % 100 === 0) return true;
    if (v >= 100 && /^(\d)\1+$/.test(String(v))) return true;
    return false;
  }

  // 現在値より大きい直近のキリ番（今がキリ番なら次へ進める）
  function nextKiri(n) {
    var v = Number(n);
    if (!Number.isFinite(v)) v = 0;
    for (var i = 1; i <= 1000; i += 1) {
      if (isKiri(v + i)) return v + i;
    }
    return v;
  }

  // 画面表示用：キリ番までの残り件数
  function kiriLeft(n) {
    var v = Number(n) || 0;
    return Math.max(0, nextKiri(v) - v);
  }

  // 人別フィルター（振り分け済み・×・毎日応募タブ用）。「全員」はそのまま返す。
  // 「未振り分け」は担当が空・未振り分け・未定・保留などの案件をまとめて返す。
  function filterByOwner(list, who) {
    var arr = list || [];
    if (!who || who === "全員") return arr.slice();
    if (who === UNASSIGNED_FILTER) {
      return arr.filter(function (it) { return isUnassigned(it); });
    }
    return arr.filter(function (it) { return ownerOf(it) === who; });
  }

  // タブごとのフィルターの選択肢。空配列のタブはフィルター行を出さない。
  function filtersForTab(tab) {
    if (tab === "daily") return DAILY_FILTERS.slice();
    if (tab === "assigned" || tab === "failed") return OWNER_FILTERS.slice();
    return [];
  }

  // ===== 検索（No・キャンペーン名・主催） =====
  // 「272」「No.272」「#272」「no272」「ＮＯ．２７２」のどれでも No に当たるようにする。
  // 全角の英数字・記号（ＮＯ．２７２）は半角に直してから見る。
  // ※ api/items/index.js の matchesQuery と同じ規則（画面とAPIで揃える）。
  function toHalfDigits(s) {
    return String(s == null ? "" : s)
      .replace(/[\uFF01-\uFF5E]/g, function (c) { return String.fromCharCode(c.charCodeAt(0) - 0xFEE0); })
      .replace(/\u3000/g, " ");
  }
  function matchesQuery(item, q) {
    var needle = toHalfDigits(q).trim().toLowerCase();
    if (!needle) return true;
    var o = item || {};
    if (String(o.name || "").toLowerCase().indexOf(needle) >= 0) return true;
    if (String(o.sponsor || "").toLowerCase().indexOf(needle) >= 0) return true;
    var no = toHalfDigits(o.no == null ? "" : o.no).trim();
    if (!no) return false;
    // 「272」「#272」「No.272」「no272」だけを No 検索として扱う
    // （名前に数字が混ざる語で No が大量に当たらないように）
    var m = needle.match(/^(?:no[.\s:：]*|#)?(\d+)$/);
    if (!m) return false;
    var digits = m[1];
    if (no === digits) return true;
    // 先頭ゼロの違い（0272 と 272）を吸収
    if (String(parseInt(no, 10)) === String(parseInt(digits, 10))) return true;
    return no.indexOf(digits) >= 0;   // 数字だけの入力は No の部分一致も拾う
  }

  // ===== 並び順 =====
  // 画面表示用に締切を計算してから、期限切れを末尾・残りは締切が近い順に並べる
  function decorate(items, now) {
    var n = now || new Date();
    return (items || []).map(function (it) {
      var dl = parseDeadline(it.deadline);
      return Object.assign({}, it, { _dl: dl, _left: daysLeft(dl, n) });
    });
  }
  function sortForList(list) {
    return list.slice().sort(function (a, b) {
      var ae = a._left !== null && a._left !== undefined && a._left < 0;
      var be = b._left !== null && b._left !== undefined && b._left < 0;
      if (ae !== be) return ae ? 1 : -1;
      if (a._dl && b._dl) return a._dl - b._dl;
      if (a._dl) return -1;
      if (b._dl) return 1;
      return 0;
    });
  }

  // No の数値（並べ替えの同着処理用）。数字が無ければ最後に回す。
  function noKey(it) {
    var m = String((it && it.no) == null ? "" : it.no).match(/\d+/);
    return m ? parseInt(m[0], 10) : Number.POSITIVE_INFINITY;
  }

  // 締切が近い順（昇順）。日付として読めない締切（随時・要確認・空欄など）は末尾。
  // 同じ締切（またはともに読めない）のときは No の小さい順で安定させる。
  function compareDeadlineAsc(a, b) {
    var ad = a && a._dl !== undefined && a._dl !== null ? a._dl : parseDeadline(a && a.deadline);
    var bd = b && b._dl !== undefined && b._dl !== null ? b._dl : parseDeadline(b && b.deadline);
    if (!ad !== !bd) return ad ? -1 : 1;
    if (ad && bd && ad.getTime() !== bd.getTime()) return ad.getTime() - bd.getTime();
    var na = noKey(a);
    var nb = noKey(b);
    if (na !== nb) return na < nb ? -1 : 1;
    return String((a && a.no) || "").localeCompare(String((b && b.no) || ""));
  }

  // タブごとの並び順。未振り分けは「締切が近い順」で見たいので締切昇順にする。
  function sortForTab(list, tab) {
    var arr = (list || []).slice();
    if (tab === "unassigned") return arr.sort(compareDeadlineAsc);
    return sortForList(arr);
  }

  // 7セグ表示で「先行ゼロ」とみなす桁数。"000197" → 3（左の 000 が先行ゼロ）。
  // 値が 0 のときは最後の1桁だけ点灯扱いにする（"000000" → 5）。
  function leadZeros(text) {
    var s = String(text == null ? "" : text);
    var i = 0;
    while (i < s.length - 1 && s.charAt(i) === "0") i += 1;
    return i;
  }

  // 7セグ表示用のゼロ埋め。59 → "000059"（width 既定6桁）。
  // 桁を超える数（例: 1234567）はそのまま返し、画面側で桁を増やして描く。
  function formatCounter(n, width) {
    var w = width || 6;
    var v = Number(n);
    if (!Number.isFinite(v)) v = 0;
    v = Math.max(0, Math.floor(v));
    var s = String(v);
    while (s.length < w) s = "0" + s;
    return s;
  }

  // 7セグの点灯セグメント（a=上, b=右上, c=右下, d=下, e=左下, f=左上, g=中）
  var SEVEN_SEG = {
    "0": "abcdef",
    "1": "bc",
    "2": "abged",
    "3": "abgcd",
    "4": "fgbc",
    "5": "afgcd",
    "6": "afgedc",
    "7": "abc",
    "8": "abcdefg",
    "9": "abcdfg",
    "-": "g",
  };
  // 1文字ぶんの点灯セグメントを配列で返す（知らない文字は消灯のまま＝[]）
  function sevenSeg(ch) {
    var v = SEVEN_SEG[String(ch)];
    return v ? v.split("") : [];
  }

  var api = {
    TAB_NAMES: TAB_NAMES,
    HIDDEN_OWNERS: HIDDEN_OWNERS,
    OWNER_FILTERS: OWNER_FILTERS,
    DAILY_FILTERS: DAILY_FILTERS,
    UNASSIGNED_FILTER: UNASSIGNED_FILTER,
    parseDeadline: parseDeadline,
    startOfDay: startOfDay,
    daysLeft: daysLeft,
    ownerOf: ownerOf,
    creatorOf: creatorOf,
    CAP_LABEL: CAP_LABEL,
    CAP_SHORT: CAP_SHORT,
    matchesQuery: matchesQuery,
    toHalfDigits: toHalfDigits,
    fmtJst: fmtJst,
    detailPairs: detailPairs,
    isSkip: isSkip,
    isUnassigned: isUnassigned,
    isDone: isDone,
    isDaily: isDaily,
    isFailed: isFailed,
    dailyActive: dailyActive,
    tabOf: tabOf,
    isXItem: isXItem,
    isPastDeadline: isPastDeadline,
    xpadTargets: xpadTargets,
    isKiri: isKiri,
    nextKiri: nextKiri,
    kiriLeft: kiriLeft,
    filterByOwner: filterByOwner,
    filtersForTab: filtersForTab,
    formatCounter: formatCounter,
    SEVEN_SEG: SEVEN_SEG,
    sevenSeg: sevenSeg,
    decorate: decorate,
    sortForList: sortForList,
    sortForTab: sortForTab,
    compareDeadlineAsc: compareDeadlineAsc,
    noKey: noKey,
    leadZeros: leadZeros,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.SWEEP_LOGIC = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
