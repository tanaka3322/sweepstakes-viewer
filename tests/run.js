"use strict";
// ローカルテスト（擬似Redis＋本物の server.js / api / lib をそのまま動かす）
//
//   node tests/run.js
//
// 見るもの:
//   - failed の設定・解除（× / 空欄 / true / false）
//   - 不正値は 400 bad_value、存在しないNoは 404 no_not_found
//   - 通常GETでも×は返る／?failed=1 で×だけ
//   - bulk で failed をまとめて更新（1件失敗しても他は通る）
//   - owner は変えない
//   - パッド（owner:"パッド"・pad:"1"/"2"/"3"）の設定・検証・一括更新・人別フィルター
//   - 既存72件（failed・pad未設定）が壊れない
//   - 画面の優先順位（やらない ＞ × ＞ 毎日応募 ＞ 未振り分け／応募済み／振り分け済み）と人別フィルター
//   - 締切切れの自動完全削除（JST境界・時刻あり・応募済みも消える・読めない締切は残る・0件なら書き込まない）
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { spawn } = require("child_process");
const { createFakeRedis } = require("./fake-redis");
const logic = require("../public/logic");
const deadline = require("../lib/deadline");

// テスト側の独立した期限切れ判定（lib/deadline.js をそのまま使わずに突き合わせる）
function pastDeadline(str, atMs) {
  const m = String(str == null ? "" : str).match(/(\d{4})\/(\d{1,2})\/(\d{1,2})(?:\s+(\d{1,2}):(\d{2}))?/);
  if (!m) return false;
  const ms = Date.UTC(+m[1], +m[2] - 1, +m[3], m[4] !== undefined ? +m[4] : 23, m[5] !== undefined ? +m[5] : 59, 59) - 9 * 3600 * 1000;
  return atMs > ms;
}

// JST の日付・日時文字列（テスト用の締切を作る）
function jstDate(ms) {
  const d = new Date(ms + 9 * 3600 * 1000);
  const p = (n) => String(n).padStart(2, "0");
  return d.getUTCFullYear() + "/" + p(d.getUTCMonth() + 1) + "/" + p(d.getUTCDate());
}
function jstDateTime(ms) {
  const d = new Date(ms + 9 * 3600 * 1000);
  const p = (n) => String(n).padStart(2, "0");
  return jstDate(ms) + " " + p(d.getUTCHours()) + ":" + p(d.getUTCMinutes());
}

const ROOT = path.join(__dirname, "..");
const PASS = "kinako3150";

// index.html から cardHtml（とその小物）を取り出して、実際にカードを描かせる。
// 文字列の有無だけでなく「登録者・詳細が出る／空欄なら出ない／エスケープされる」を確かめるため。
function loadCardHtml(html) {
  function grab(sig) {
    const start = html.indexOf(sig);
    assert.ok(start >= 0, "画面に " + sig + " が無い");
    let depth = 0;
    for (let i = html.indexOf("{", start); i < html.length; i += 1) {
      if (html[i] === "{") depth += 1;
      else if (html[i] === "}") {
        depth -= 1;
        if (depth === 0) return html.slice(start, i + 1);
      }
    }
    throw new Error(sig + " の終わりが見つからない");
  }
  const src = [
    grab("function esc(s)"),
    grab("function safeUrl(u)"),
    grab("function capVal(it, who)"),
    grab("function cardHtml(it)"),
  ].join("\n");
  const sandbox = {
    LOGIC: logic,
    TAB: "assigned",
    OWNER_CHOICES: ["本人", "むぎ", "きなこ", "パッド"],
    CAP_LABEL: logic.CAP_LABEL,
    CAP_SHORT: logic.CAP_SHORT,
    BUSY: new Set(),
    isUnassigned: logic.isUnassigned,
    isDone: logic.isDone,
    isDaily: logic.isDaily,
    isFailed: logic.isFailed,
    isSkip: logic.isSkip,
  };
  vm.createContext(sandbox);
  vm.runInContext(src + "\nthis.cardHtml = cardHtml;", sandbox);
  return sandbox.cardHtml;
}

// index.html の renderFilter / filtered をそのまま取り出し、最小のDOMを付けて動かす。
// 「どのタブでどのボタンが出るか・押したら何件残るか・バッジの数字」を実際のコードで確かめるため。
function loadFilterUi(html) {
  function grab(sig) {
    const start = html.indexOf(sig);
    assert.ok(start >= 0, "画面に " + sig + " が無い");
    let depth = 0;
    for (let i = html.indexOf("{", start); i < html.length; i += 1) {
      if (html[i] === "{") depth += 1;
      else if (html[i] === "}") {
        depth -= 1;
        if (depth === 0) return html.slice(start, i + 1);
      }
    }
    throw new Error(sig + " の終わりが見つからない");
  }
  const src = [grab("function renderFilter()"), grab("function filtered()")].join("\n");

  return function run(items, tab, ownerFilter) {
    // renderFilter が触るのは #filter（.lab と button[data-filter] の .cnt）と #q だけ
    const button = (name) => {
      const b = {
        dataset: { filter: name }, hidden: false, on: false,
        cnt: { textContent: "-" },
        classList: { toggle(cls, val) { if (cls === "on") b.on = !!val; } },
        querySelector(sel) { return sel === ".cnt" ? b.cnt : null; },
      };
      return b;
    };
    const buttons = ["全員", "未振り分け", "本人", "むぎ", "きなこ", "パッド"].map(button);
    const lab = { textContent: "人別：" };
    const filterEl = {
      hidden: false, wrapOn: false,
      classList: { toggle(cls, val) { if (cls === "wrap") filterEl.wrapOn = !!val; } },
      querySelector: (sel) => (sel === ".lab" ? lab : null),
      querySelectorAll: (sel) => (sel === "button[data-filter]" ? buttons : []),
    };
    const q = { value: "" };
    const document = { getElementById: (id) => (id === "filter" ? filterEl : id === "q" ? q : null) };
    const sandbox = {
      LOGIC: logic, ITEMS: items, TAB: tab, OWNER_FILTER: ownerFilter, document: document,
      tabOf: (it) => logic.tabOf(it, new Date()),
    };
    vm.createContext(sandbox);
    vm.runInContext(src + "\nthis.renderFilter = renderFilter; this.filtered = filtered;", sandbox);
    sandbox.renderFilter();
    const list = sandbox.filtered();
    const badges = {};
    for (const b of buttons) badges[b.dataset.filter] = { hidden: b.hidden, on: b.on, cnt: b.cnt.textContent };
    return { list, badges, label: lab.textContent, rowHidden: filterEl.hidden, wrap: filterEl.wrapOn };
  };
}

let passed = 0;
const failures = [];
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log("  ok  " + name);
  } catch (e) {
    failures.push({ name, error: e });
    console.log("  NG  " + name + "\n      " + String((e && e.message) || e).split("\n").join("\n      "));
  }
}

function makeClient(base) {
  async function call(method, urlPath, body, extraHeaders) {
    const opt = { method, headers: Object.assign({ "x-chat-passcode": PASS }, extraHeaders || {}) };
    if (body !== undefined) {
      opt.headers["Content-Type"] = "application/json";
      opt.body = JSON.stringify(body);
    }
    const res = await fetch(base + urlPath, opt);
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch (e) { json = null; }
    return { status: res.status, json, headers: res.headers };
  }
  return {
    get: (p) => call("GET", p),
    call: (m, p, b) => call(m, p, b),
    getWith: (p, headers) => call("GET", p, undefined, headers),
    getNoPass: async (p) => {
      const res = await fetch(base + p);
      const text = await res.text();
      return { status: res.status, json: text ? JSON.parse(text) : null };
    },
    patch: (no, body) => call("PATCH", "/api/items/" + encodeURIComponent(no), body),
    post: (p, body) => call("POST", p, body),
    del: (no) => call("DELETE", "/api/items/" + encodeURIComponent(no)),
  };
}

async function waitForServer(child, url) {
  const started = Date.now();
  let log = "";
  child.stdout.on("data", (d) => { log += d; });
  child.stderr.on("data", (d) => { log += d; });
  while (Date.now() - started < 15000) {
    if (log.includes("http://localhost")) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("server did not start: " + log);
}

async function main() {
  const seedPath = path.join(ROOT, "data", "seed.json");
  const seedDoc = JSON.parse(fs.readFileSync(seedPath, "utf8"));
  const seedItems = seedDoc.items;
  // 締切切れの自動削除が入ったので、「今」を基準に seed のうち残る件数を先に出しておく
  const seedExpired = seedItems.filter((it) => pastDeadline(it.deadline, Date.now()));
  const seedAlive = seedItems.filter((it) => !pastDeadline(it.deadline, Date.now()));
  const seedAppliedAlive = seedAlive.filter((it) => String(it.status || "").trim().startsWith("応募済")).length;

  // --- seed.json 自体の確認（既存72件が failed:"" で揃っているか） ---
  await test("seed.json は72件すべて failed:'' を持つ", () => {
    assert.strictEqual(seedItems.length, 72);
    assert.ok(seedItems.every((it) => it.failed === ""), "failed が無い項目がある");
    assert.ok(seedDoc.fields.includes("failed"));
  });

  const redis = createFakeRedis();
  const redisPort = await redis.listen();
  const appPort = 3299;
  const child = spawn(process.execPath, ["server.js"], {
    cwd: ROOT,
    env: Object.assign({}, process.env, {
      PORT: String(appPort),
      KV_REST_API_URL: "http://127.0.0.1:" + redisPort,
      KV_REST_API_TOKEN: "test-token",
      SWEEP_PASSCODE: PASS,
      // キャッシュ猶予は短く（猶予切れを確かめられるように）、締切切れの自動削除の間隔は 0（従来どおり
      // 読み取りのたびに消す）にして、既存の検証をそのまま使う。間隔をあける動きは別のサーバーで確かめる。
      SWEEP_CACHE_GRACE_MS: "1200",
      SWEEP_PURGE_MIN_INTERVAL_MS: "0",
    }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  const base = "http://127.0.0.1:" + appPort;
  let client = null;

  try {
    await waitForServer(child, base);
    client = makeClient(base);

    // 起点：移行直後と同じ72件をDBへ入れる（failed 未設定の既存データの再現）
    const legacy = seedItems.map((it) => {
      const copy = Object.assign({}, it);
      delete copy.failed;               // 既存DBには failed が無い状態
      return copy;
    });
    const imported = await client.post("/api/items", { items: legacy, mode: "replace", by: "test" });
    await test("既存72件（failed未設定）を投入できる", () => {
      assert.strictEqual(imported.status, 200);
      assert.strictEqual(imported.json.ok, true);
      assert.strictEqual(imported.json.count, 72);
    });

    const initial = await client.get("/api/items?include_hidden=1");
    await test("既存データは failed:'' として返る（期限内の件数・項目が増えても壊れない）", () => {
      assert.strictEqual(initial.status, 200);
      assert.strictEqual(initial.json.count, seedAlive.length, "期限内の " + seedAlive.length + " 件が残るはず");
      // 最初の読み取りで、締切切れの seed が実際に消えている（応募済みも含む）
      assert.strictEqual(initial.json.purged.count, seedExpired.length, "締切切れの削除件数が合わない");
      assert.deepStrictEqual(
        initial.json.purged.items.map((p) => String(p.no)).sort((a, b) => a - b),
        seedExpired.map((it) => String(it.no)).sort((a, b) => a - b),
        "消したNoが締切切れの一覧と違う"
      );
      assert.ok(initial.json.items.every((it) => it.failed === ""), "failed が '' でない項目がある");
    // pad は後から追加した項目。既存データに無くても '' として返り、エラーにならない
    assert.ok(initial.json.items.every((it) => it.pad === ""), "pad が '' でない項目がある");
      // seed の締切は固定日付なので、時間が経つと消える。期限内に残っている先頭の案件で中身を確かめる。
      const aliveSeed = seedAlive[0];
      if (aliveSeed) {
        const same = initial.json.items.find((it) => it.no === aliveSeed.no);
        assert.ok(same, "期限内の seed No." + aliveSeed.no + " が残っていない");
        assert.strictEqual(same.name, aliveSeed.name);
        assert.strictEqual(same.owner, aliveSeed.owner);
      }
    });

  // --- まとめ投入（移行・復旧）で登録者・日時のメタ情報を落とさない ---
  const keep = initial.json.items.find((it) => it.no === "1") || initial.json.items[0];
  const keepNo = String(keep.no);

  await test("まとめ投入（merge）は created_by / created_at / updated_by / updated_at をそのまま残す", async () => {
    const restore = Object.assign({}, keep, {
      created_at: "2026-11-11T01:23:45.678Z",
      created_by: "九",
      updated_at: "2026-11-21T02:34:56.789Z",
      updated_by: "パッド",
    });
    const out = await client.post("/api/items", { items: [restore], mode: "merge", by: "とりこみ" });
    assert.strictEqual(out.status, 200, JSON.stringify(out.json));
    const got = await client.get("/api/items/" + encodeURIComponent(keepNo));
    assert.strictEqual(got.status, 200);
    assert.strictEqual(got.json.item.created_by, "九");
    assert.strictEqual(got.json.item.created_at, "2026-11-11T01:23:45.678Z");
    assert.strictEqual(got.json.item.updated_by, "パッド");
    assert.strictEqual(got.json.item.updated_at, "2026-11-21T02:34:56.789Z");
    // 中身（担当・応募状況など）は変わらない
    assert.strictEqual(got.json.item.owner, keep.owner);
    assert.strictEqual(got.json.item.status, keep.status);
    assert.strictEqual(got.json.item.name, keep.name);
  });

  await test("まとめ投入: メタ情報が未指定なら now / actor で補い、空を明示したら埋めない", async () => {
    // 未指定 → 今の時刻・操作した人で補う（新規に投入するときの従来動作）
    const plain = Object.assign({}, keep, { no: keepNo });
    for (const f of ["created_at", "created_by", "updated_at", "updated_by"]) delete plain[f];
    const a = await client.post("/api/items", { items: [plain], mode: "merge", by: "とりこみ" });
    assert.strictEqual(a.status, 200, JSON.stringify(a.json));
    const gotA = (await client.get("/api/items/" + encodeURIComponent(keepNo))).json.item;
    assert.strictEqual(gotA.created_by, "とりこみ");
    assert.strictEqual(gotA.updated_by, "とりこみ");
    assert.ok(gotA.created_at && gotA.updated_at, "日時が補われていない");

    // 空を明示 → 旧データの「登録者なし」を勝手に埋めない
    const blank = Object.assign({}, keep, { no: keepNo, created_at: null, created_by: "", updated_by: "パッド" });
    const b = await client.post("/api/items", { items: [blank], mode: "merge", by: "とりこみ" });
    assert.strictEqual(b.status, 200, JSON.stringify(b.json));
    const gotB = (await client.get("/api/items/" + encodeURIComponent(keepNo))).json.item;
    assert.strictEqual(gotB.created_by, undefined, "空を明示したのに登録者が入った");
    assert.strictEqual(gotB.updated_by, "パッド");
    assert.strictEqual(gotB.owner, keep.owner);
  });


    await test("合言葉なしの書き込みは401 bad_passcode", async () => {
      const out = await client.getNoPass("/api/items");
      assert.strictEqual(out.status, 401);
      assert.strictEqual(out.json.error, "bad_passcode");
    });

    // --- 検索（?q=）は No でも当たる ---
    await test("API: ?q= は No（272・No.272・#272・no272）でも当たる", async () => {
      const no = initial.json.items[5].no;
      for (const q of [no, "No." + no, "no." + no, "#" + no, "no" + no]) {
        const out = await client.get("/api/items?include_hidden=1&q=" + encodeURIComponent(q));
        assert.strictEqual(out.status, 200, q + " でエラー");
        assert.ok(out.json.items.some((it) => it.no === no), q + " で No." + no + " が返らない");
      }
    });

    await test("API: ?q= は名前・主催の部分一致も今までどおり", async () => {
      const namedSeed = seedAlive.find((it) => it && it.name && String(it.name).length >= 4) || seedAlive[0];
      const needle = namedSeed ? String(namedSeed.name).slice(0, 4) : "ピルクル";
      const named = await client.get("/api/items?include_hidden=1&q=" + encodeURIComponent(needle));
      assert.ok(named.json.count >= 1, "名前の検索が効かない");
      if (namedSeed) assert.ok(named.json.items.some((it) => it.no === namedSeed.no), "検索した期限内の案件が返らない");
      const none = await client.get("/api/items?include_hidden=1&q=999999");
      assert.strictEqual(none.json.count, 0, "存在しない No が0件にならない");
    });

    // --- failed の設定・解除 ---
    // seed の締切は固定日付なので、時間が経つと読むだけで消える（期限切れは auto purge）。
    // そのため No は固定せず、期限内に残っている案件を後ろから選ぶ（パッドの検証は前から選ぶので衝突しない）。
    const aliveForFailed = initial.json.items.map((it) => it.no);
    const pickNoFromEnd = (want, back) =>
      aliveForFailed.includes(want) ? want : aliveForFailed[aliveForFailed.length - 1 - back];
    const noA = pickNoFromEnd("2", 0);
    const noB = pickNoFromEnd("3", 1);
    const noC = pickNoFromEnd("4", 2);
    const noD = pickNoFromEnd("5", 3);
    const noE = pickNoFromEnd("6", 4);
    const noF = pickNoFromEnd("7", 5);
    const before2 = initial.json.items.find((it) => it.no === noA);
    const set2 = await client.patch(noA, { failed: "×", by: "test" });
    await test("PATCH で failed=× を設定でき、返却に failed が入る", () => {
      assert.strictEqual(set2.status, 200);
      assert.strictEqual(set2.json.item.failed, "×");
      assert.strictEqual(set2.json.item.no, noA);
    });

    await test("×にしても owner と他の項目は変わらない", () => {
      assert.strictEqual(set2.json.item.owner, before2.owner);
      assert.strictEqual(set2.json.item.name, before2.name);
      assert.strictEqual(set2.json.item.deadline, before2.deadline);
      assert.strictEqual(set2.json.item.daily, before2.daily);
      assert.strictEqual(set2.json.item.updated_by, "test");
    });

    const afterSet = await client.get("/api/items/" + noA);
    await test("GET /api/items/○ で failed=× が読み戻せる", () => {
      assert.strictEqual(afterSet.status, 200);
      assert.strictEqual(afterSet.json.item.failed, "×");
    });

    const normalGet = await client.get("/api/items");
    await test("通常の GET /api/items でも×の案件は消えない", () => {
      assert.strictEqual(normalGet.status, 200);
      const hit = normalGet.json.items.find((it) => it.no === noA);
      assert.ok(hit, "No." + noA + " が通常GETに無い");
      assert.strictEqual(hit.failed, "×");
    });

    const onlyFailed = await client.get("/api/items?failed=1");
    await test("GET /api/items?failed=1 は×だけを返す", () => {
      assert.strictEqual(onlyFailed.status, 200);
      assert.strictEqual(onlyFailed.json.count, 1);
      assert.deepStrictEqual(onlyFailed.json.items.map((it) => it.no), [noA]);
      assert.ok(onlyFailed.json.items.every((it) => it.failed === "×"));
    });

    await test("PATCH {failed:''} で解除できる（?failed=1 が0件に戻る）", async () => {
      const out = await client.patch(noA, { failed: "", by: "test" });
      assert.strictEqual(out.status, 200);
      assert.strictEqual(out.json.item.failed, "");
      const list = await client.get("/api/items?failed=1");
      assert.strictEqual(list.json.count, 0);
    });

    await test("true は×、false は空欄に正規化される", async () => {
      const on = await client.patch(noB, { failed: true });
      assert.strictEqual(on.json.item.failed, "×");
      const off = await client.patch(noB, { failed: false });
      assert.strictEqual(off.json.item.failed, "");
    });

    await test("不正値は 400 bad_value（○・△・2・null以外の数字）", async () => {
      for (const bad of ["○", "◯", "△", "2", "××"]) {
        const out = await client.patch(noC, { failed: bad });
        assert.strictEqual(out.status, 400, "値 " + JSON.stringify(bad) + " が通ってしまった");
        assert.strictEqual(out.json.error, "bad_value");
      }
      const still = await client.get("/api/items/" + noC);
      assert.strictEqual(still.json.item.failed, "");
    });

    await test("存在しないNoへの failed 設定は 404 no_not_found", async () => {
      const out = await client.patch("999", { failed: "×" });
      assert.strictEqual(out.status, 404);
      assert.strictEqual(out.json.error, "no_not_found");
    });

    // --- bulk ---
    const owner5 = (await client.get("/api/items/" + noD)).json.item.owner;
    await test("bulk で failed をまとめて更新（1件失敗しても他は通る）", async () => {
      const out = await client.post("/api/items/bulk", {
        updates: [
          { no: noD, failed: "×" },
          { no: noE, failed: "×" },
          { no: "999", failed: "×" },
          { no: noF, failed: "△" },
        ],
        by: "bulk-test",
      });
      assert.strictEqual(out.status, 200);
      assert.strictEqual(out.json.requested, 4);
      assert.strictEqual(out.json.updated, 2);
      assert.strictEqual(out.json.failed.length, 2);
      const errs = out.json.failed.map((f) => f.no + ":" + f.error).sort();
      assert.deepStrictEqual(errs, [noF + ":bad_value", "999:no_not_found"].sort());
    });

    await test("bulk後の?failed=1 は指定の2件", async () => {
      const out = await client.get("/api/items?failed=1");
      assert.strictEqual(out.json.count, 2);
      assert.deepStrictEqual(out.json.items.map((it) => it.no).sort(), [noD, noE].sort());
      const five = out.json.items.find((it) => it.no === noD);
      assert.strictEqual(five.owner, owner5);
    });

    await test("bulk で解除もできる", async () => {
      const out = await client.post("/api/items/bulk", {
        updates: [{ no: noD, failed: "" }, { no: noE, failed: "" }],
        by: "bulk-test",
      });
      assert.strictEqual(out.json.updated, 2);
      const list = await client.get("/api/items?failed=1");
      assert.strictEqual(list.json.count, 0);
    });

    // --- できなかった理由（failed_reason） ---
    const frUsed = new Set([noA, noB, noC, noD, noE, noF, "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "999"]);
    const frSpare = initial.json.items.map((it) => it.no).filter((no) => !frUsed.has(no));
    const frA = frSpare[0];
    const frB = frSpare[1];

    await test("PATCH で failed=× と理由を一緒に保存でき、読み戻せる", async () => {
      const out = await client.patch(frA, { failed: "×", failed_reason: "  画像認証で止まった  ", by: "test" });
      assert.strictEqual(out.status, 200);
      assert.strictEqual(out.json.item.failed, "×");
      assert.strictEqual(out.json.item.failed_reason, "画像認証で止まった", "前後の空白が残っている");
      const got = await client.get("/api/items/" + frA);
      assert.strictEqual(got.json.item.failed_reason, "画像認証で止まった");
      const listed = await client.get("/api/items?failed=1&include_hidden=1");
      const hit = listed.json.items.find((it) => it.no === frA);
      assert.ok(hit, "×タブの一覧に理由つきの案件が無い");
      assert.strictEqual(hit.failed_reason, "画像認証で止まった");
    });

    await test("×を解除すると理由も自動で消える", async () => {
      const out = await client.patch(frA, { failed: "", by: "test" });
      assert.strictEqual(out.status, 200);
      assert.strictEqual(out.json.item.failed, "");
      assert.strictEqual(out.json.item.failed_reason, "", "理由が残っている");
    });

    await test("×のまま理由だけ書き換え・消せる（failed は変わらない）", async () => {
      await client.patch(frA, { failed: "×", failed_reason: "1回目" });
      const changed = await client.patch(frA, { failed_reason: "2回目" });
      assert.strictEqual(changed.json.item.failed, "×");
      assert.strictEqual(changed.json.item.failed_reason, "2回目");
      const cleared = await client.patch(frA, { failed_reason: "" });
      assert.strictEqual(cleared.json.item.failed, "×");
      assert.strictEqual(cleared.json.item.failed_reason, "");
      await client.patch(frA, { failed: "" });
    });

    await test("理由は500文字までに切り詰める", async () => {
      const out = await client.patch(frB, { failed: "×", failed_reason: "あ".repeat(600) });
      assert.strictEqual(out.status, 200);
      assert.strictEqual(out.json.item.failed_reason.length, 500);
      await client.patch(frB, { failed: "" });
    });

    await test("新規追加（POST）でも failed_reason を指定でき、未指定なら ''", async () => {
      const made = await client.post("/api/items", {
        item: { name: "テスト用(理由あり)", sponsor: "テスト", deadline: "2026/12/31 23:59", failed: "×", failed_reason: "CAPTCHA" },
        by: "test",
      });
      assert.strictEqual(made.status, 201);
      assert.strictEqual(made.json.item.failed_reason, "CAPTCHA");
      const plain = await client.post("/api/items", {
        item: { name: "テスト用(理由なし)", sponsor: "テスト", deadline: "2026/12/31 23:59" },
        by: "test",
      });
      assert.strictEqual(plain.json.item.failed_reason, "");
      await client.del(made.json.item.no);
      await client.del(plain.json.item.no);
    });

    await test("bulk でも failed_reason をまとめて更新できる", async () => {
      const out = await client.post("/api/items/bulk", {
        updates: [{ no: frA, failed: "×", failed_reason: "一括で入れた理由" }],
        by: "bulk-test",
      });
      assert.strictEqual(out.json.updated, 1);
      assert.strictEqual(out.json.items[0].failed_reason, "一括で入れた理由");
      await client.patch(frA, { failed: "" });
    });

    // --- パッド ---
    // 締切を過ぎた seed は読むと消えるので、担当・可否の検証には「期限内の案件」を使う
    // （seed の締切が過ぎた日にテストが壊れないように、No は期限内の一覧から選ぶ）。
    const aliveNos = initial.json.items.map((it) => it.no);
    const pickNo = (want, index) => (aliveNos.includes(want) ? want : aliveNos[index]);
    const padNo = pickNo("8", 0);
    const bulkNoA = pickNo("9", 1);
    const bulkNoB = pickNo("10", 2);
    const bulkNoBad = pickNo("11", 3);
    const owner8 = (await client.get("/api/items/" + padNo)).json.item.owner;
    await test("PATCH で owner='パッド'・pad='1' を設定でき、読み戻せる", async () => {
      const out = await client.patch(padNo, { owner: "パッド", pad: "1", by: "test" });
      assert.strictEqual(out.status, 200);
      assert.strictEqual(out.json.item.owner, "パッド");
      assert.strictEqual(out.json.item.pad, "1");
      const got = await client.get("/api/items/" + padNo);
      assert.strictEqual(got.json.item.owner, "パッド");
      assert.strictEqual(got.json.item.pad, "1");
      assert.strictEqual(got.json.item.name, initial.json.items.find((it) => it.no === padNo).name);
    });

    await test("pad は 2・3・空欄も受け付ける", async () => {
      const two = await client.patch(padNo, { pad: "2" });
      assert.strictEqual(two.json.item.pad, "2");
      const three = await client.patch(padNo, { pad: "3" });
      assert.strictEqual(three.json.item.pad, "3");
      const clear = await client.patch(padNo, { pad: "" });
      assert.strictEqual(clear.json.item.pad, "");
      await client.patch(padNo, { pad: "1" });
    });

    await test("pad の不正値は 400 bad_value（0・4・○・できる）", async () => {
      for (const bad of ["0", "4", "○", "できる"]) {
        const out = await client.patch(padNo, { pad: bad });
        assert.strictEqual(out.status, 400, "pad " + JSON.stringify(bad) + " が通ってしまった");
        assert.strictEqual(out.json.error, "bad_value");
      }
      const still = await client.get("/api/items/" + padNo);
      assert.strictEqual(still.json.item.pad, "1");
      assert.strictEqual(still.json.item.owner, "パッド");
    });

    await test("許可外の担当（ぱっど）は 400 bad_owner", async () => {
      const out = await client.patch(padNo, { owner: "ぱっど" });
      assert.strictEqual(out.status, 400);
      assert.strictEqual(out.json.error, "bad_owner");
      assert.ok(out.json.message.includes("パッド"), "エラー文言にパッドが無い");
    });

    await test("bulk で owner=パッド・pad をまとめて更新できる", async () => {
      const out = await client.post("/api/items/bulk", {
        updates: [
          { no: bulkNoA, owner: "パッド", pad: "2" },
          { no: bulkNoB, pad: "3" },
          { no: bulkNoBad, pad: "9" },
        ],
        by: "bulk-test",
      });
      assert.strictEqual(out.status, 200);
      assert.strictEqual(out.json.updated, 2);
      assert.deepStrictEqual(out.json.failed.map((f) => f.no + ":" + f.error), [bulkNoBad + ":bad_value"]);
      const nine = out.json.items.find((it) => it.no === bulkNoA);
      assert.strictEqual(nine.owner, "パッド");
      assert.strictEqual(nine.pad, "2");
    });

    // --- 新規追加 ---
    await test("新規追加（POST）で failed を指定でき、未指定なら ''", async () => {
      const made = await client.post("/api/items", {
        item: { name: "テスト用キャンペーン(failed)", sponsor: "テスト", deadline: "2026/12/31 23:59", failed: true },
        by: "test",
      });
      assert.strictEqual(made.status, 201);
      assert.strictEqual(made.json.item.failed, "×");
      const plain = await client.post("/api/items", {
        item: { name: "テスト用キャンペーン(通常)", sponsor: "テスト", deadline: "2026/12/31 23:59" },
        by: "test",
      });
      assert.strictEqual(plain.status, 201);
      assert.strictEqual(plain.json.item.failed, "");
      assert.strictEqual(plain.json.item.pad, "");
      const padded = await client.post("/api/items", {
        item: { name: "テスト用キャンペーン(パッド)", sponsor: "テスト", deadline: "2026/12/31 23:59", owner: "パッド", pad: "3" },
        by: "test",
      });
      assert.strictEqual(padded.status, 201);
      assert.strictEqual(padded.json.item.owner, "パッド");
      assert.strictEqual(padded.json.item.pad, "3");
      await client.del(made.json.item.no);
      await client.del(plain.json.item.no);
      await client.del(padded.json.item.no);
    });

    await test("不正な failed での新規追加は 400 bad_value", async () => {
      const out = await client.post("/api/items", {
        item: { name: "テスト用(不正)", sponsor: "テスト", deadline: "2026/12/31 23:59", failed: "○" },
        by: "test",
      });
      assert.strictEqual(out.status, 400);
      assert.strictEqual(out.json.error, "bad_value");
    });

    // --- 元に戻す（72件・failed は ''） ---
    const restored = await client.post("/api/items", { items: seedItems, mode: "replace", by: "test" });
    const final = await client.get("/api/items?include_hidden=1");
    await test("テスト後に期限内の件数・failed:'' へ戻せる（締切切れはまた消える）", () => {
      assert.strictEqual(restored.json.count, 72);
      assert.strictEqual(final.json.count, seedAlive.length);
      assert.strictEqual(final.json.purged.count, seedExpired.length);
      assert.ok(final.json.items.every((it) => it.failed === ""));
    });

    // ================= 応募キリ番カウンター =================
    const kiri0 = await client.get("/api/counter");
    await test("GET /api/counter は未設定ならDBの応募済件数を初期候補として返す（書き込みなし）", () => {
      assert.strictEqual(kiri0.status, 200);
      assert.strictEqual(kiri0.json.ok, true);
      assert.strictEqual(kiri0.json.count, seedAppliedAlive, "seedの期限内の応募済は" + seedAppliedAlive + "件");
      assert.strictEqual(kiri0.json.initialized, false);
      assert.strictEqual(kiri0.json.initial_candidate, seedAppliedAlive);
      assert.strictEqual(kiri0.json.updated_at, null);
    });

    const kiri0b = await client.get("/api/counter");
    await test("GET を繰り返しても値は変わらない（読み取りは書き込まない）", () => {
      assert.strictEqual(kiri0b.json.count, seedAppliedAlive);
      assert.strictEqual(kiri0b.json.initialized, false);
    });

    await test("合言葉なしの GET /api/counter は401 bad_passcode", async () => {
      const out = await client.getNoPass("/api/counter");
      assert.strictEqual(out.status, 401);
      assert.strictEqual(out.json.error, "bad_passcode");
    });

    await test("合言葉なしの POST /api/counter も401（値は変わらない）", async () => {
      const res = await fetch("http://127.0.0.1:3299/api/counter", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ delta: 5 }),
      });
      const json = await res.json();
      assert.strictEqual(res.status, 401);
      assert.strictEqual(json.error, "bad_passcode");
      const now = await client.get("/api/counter");
      assert.strictEqual(now.json.count, seedAppliedAlive);
      assert.strictEqual(now.json.initialized, false);
    });

    const add1 = await client.post("/api/counter", { delta: 1, by: "パッド", note: "テスト+1" });
    await test("POST {delta:1} で1件加算（未設定なら応募済件数から続ける）", () => {
      assert.strictEqual(add1.status, 200);
      assert.strictEqual(add1.json.ok, true);
      assert.strictEqual(add1.json.previous, seedAppliedAlive);
      assert.strictEqual(add1.json.count, seedAppliedAlive + 1);
      assert.strictEqual(add1.json.initialized, true);
      assert.strictEqual(add1.json.initialized_from_items, true);
      assert.strictEqual(add1.json.updated_by, "パッド");
      assert.strictEqual(add1.json.note, "テスト+1");
      assert.ok(add1.json.updated_at, "updated_at が無い");
      assert.strictEqual(add1.json.history.length, 1);
      assert.strictEqual(add1.json.history[0].delta, 1);
      assert.strictEqual(add1.json.history[0].count, seedAppliedAlive + 1);
    });

    const bulkAdd = await client.post("/api/counter", { delta: 7, by: "むぎ", note: "X懸賞7件応募" });
    await test("まとめて加算（delta:7）ができる", () => {
      assert.strictEqual(bulkAdd.status, 200);
      assert.strictEqual(bulkAdd.json.previous, seedAppliedAlive + 1);
      assert.strictEqual(bulkAdd.json.count, seedAppliedAlive + 8);
      assert.strictEqual(bulkAdd.json.updated_by, "むぎ");
    });

    const readBack = await client.get("/api/counter");
    await test("加算後の値は GET で読み戻せる（保存されている）", () => {
      assert.strictEqual(readBack.status, 200);
      assert.strictEqual(readBack.json.count, seedAppliedAlive + 8);
      assert.strictEqual(readBack.json.initialized, true);
      assert.strictEqual(readBack.json.updated_by, "むぎ");
      assert.strictEqual(readBack.json.history.length, 2);
      assert.strictEqual(readBack.json.history[1].note, "X懸賞7件応募");
    });

    // ================= 今日の応募数（JSTの当日・担当は問わない） =================
    const storeLib = require("../lib/store");
    const todayDay = storeLib.jstDay(Date.now());
    const todayLabel = todayDay.replace(/-/g, "/");   // 2026/12/07

    let baseToday = 0;
    const firstCounter = await client.get("/api/counter");
    await test("今日の応募数: today:{date,count} を返す（日付はJSTの当日）", () => {
      assert.ok(firstCounter.json.today, "today が無い");
      assert.strictEqual(firstCounter.json.today.date, todayDay);
      assert.strictEqual(typeof firstCounter.json.today.count, "number");
      assert.ok(firstCounter.json.today.count >= 0);
      baseToday = firstCounter.json.today.count;
    });

    const todayItem = await client.post("/api/items", {
      no: "9601", name: "今日の応募数テスト", sponsor: "テスト", prize: "-",
      deadline: "2026/12/31 23:59", status: "未応募", url: "https://example.com/today",
    });
    await test("今日の応募数: テスト用の案件を追加できる", () => {
      assert.strictEqual(todayItem.status, 201);
    });

    const appliedToday = await client.patch("9601", { status: "応募済（" + todayLabel + " むぎ代行）", by: "むぎ" });
    const afterApply = await client.get("/api/counter");
    await test("今日の応募数: 応募済にしたら自動で+1（PATCHだけで数える）", () => {
      assert.strictEqual(appliedToday.status, 200);
      assert.ok(appliedToday.json.item.applied_at, "applied_at が記録されていない");
      assert.strictEqual(afterApply.json.today.count, baseToday + 1);
      assert.ok(redis.log.some((c) => c[0] === "HINCRBY" && c[1] === "sweep:applied_days" && c[3] === "1"),
        "日ごとの記録に加算していない");
    });

    const sameAgain = await client.patch("9601", { status: "応募済（" + todayLabel + " むぎ代行）", by: "むぎ" });
    const afterSame = await client.get("/api/counter");
    await test("今日の応募数: 同じ応募済を書き直しても二重に数えない", () => {
      assert.strictEqual(sameAgain.status, 200);
      assert.strictEqual(afterSame.json.today.count, baseToday + 1);
    });

    const editedToday = await client.patch("9601", { status: "応募済（" + todayLabel + " むぎ代行）・確認", by: "むぎ" });
    const afterEdit = await client.get("/api/counter");
    await test("今日の応募数: 同じ日の文言修正でも増やさない", () => {
      assert.strictEqual(editedToday.status, 200);
      assert.strictEqual(afterEdit.json.today.count, baseToday + 1);
    });

    const ownerOnly = await client.patch("9601", { owner: "むぎ", by: "サイト" });
    const afterOwner = await client.get("/api/counter");
    await test("今日の応募数: 担当を変えるだけでは動かない", () => {
      assert.strictEqual(ownerOnly.status, 200);
      assert.strictEqual(afterOwner.json.today.count, baseToday + 1);
    });

    const reverted = await client.patch("9601", { status: "未応募", by: "むぎ" });
    const afterRevert = await client.get("/api/counter");
    await test("今日の応募数: 応募済を戻したら-1（応募していない状態に戻す）", () => {
      assert.strictEqual(reverted.status, 200);
      assert.strictEqual(reverted.json.item.applied_at, "", "applied_at が残っている");
      assert.strictEqual(afterRevert.json.today.count, baseToday);
    });

    const againSameDay = await client.patch("9601", { status: "応募済（" + todayLabel + " きなこ代行）", by: "きなこ" });
    const afterAgain = await client.get("/api/counter");
    await test("今日の応募数: 戻したあと同じ日に再応募すればまた+1", () => {
      assert.strictEqual(againSameDay.status, 200);
      assert.strictEqual(afterAgain.json.today.count, baseToday + 1);
    });

    await test("今日の応募数: 誰が応募しても同じ数に加わる（むぎ・きなこ・パッド・本人）", async () => {
      const before = (await client.get("/api/counter")).json.today.count;
      let add = 0;
      const pairs = [
        ["9602", "パッド"], ["9603", "きなこ"], ["9604", "本人"], ["9605", "むぎ"],
      ];
      for (const [no, who] of pairs) {
        await client.post("/api/items", { no, name: "担当別テスト " + no, deadline: "2026/12/31 23:59", status: "未応募" });
        await client.patch(no, { status: "応募済（" + todayLabel + " " + who + "代行）", by: who });
        add += 1;
      }
      const after = (await client.get("/api/counter")).json.today.count;
      assert.strictEqual(after, before + add);
    });

    await test("今日の応募数: 日付の決め方（applied_at → statusの日付 → updated_at）", () => {
      assert.strictEqual(storeLib.jstDay("2026-12-07T14:59:59.000Z"), "2026-12-07");
      assert.strictEqual(storeLib.jstDay("2026-12-07T15:00:00.000Z"), "2026-12-08");
      assert.strictEqual(storeLib.jstDay("2026-12-07T14:00:00.000Z"), "2026-12-07");
      assert.strictEqual(storeLib.jstDay(""), "");
      assert.strictEqual(storeLib.statusDay("応募済（2026/12/07 パッド代行）・14回目（最終）"), "2026-12-07");
      assert.strictEqual(storeLib.statusDay("応募済（2026/2/3）"), "2026-02-03");
      assert.strictEqual(storeLib.statusDay("応募済"), "");
      assert.strictEqual(storeLib.statusDay("未応募（2026/12/07）"), "");
      assert.strictEqual(storeLib.appliedDayOf({ status: "応募済（2026/12/06 むぎ代行）", updated_at: "2026-12-07T01:00:00.000Z" }), "2026-12-06");
      assert.strictEqual(storeLib.appliedDayOf({ status: "応募済", updated_at: "2026-12-07T01:00:00.000Z" }), "2026-12-07");
      assert.strictEqual(storeLib.appliedDayOf({ status: "応募済", applied_at: "2026-12-02T01:00:00.000Z", updated_at: "2026-12-07T01:00:00.000Z" }), "2026-12-02");
      assert.strictEqual(storeLib.appliedDayOf({ status: "未応募", updated_at: "2026-12-07T01:00:00.000Z" }), "");
    });

    await test("今日の応募数: 移行前のデータも status の日付で数えられる（集計の土台）", () => {
      const items = [
        { no: "1", status: "応募済（" + todayLabel + " むぎ代行）" },
        { no: "2", status: "応募済（2020/01/01 パッド代行）" },
        { no: "3", status: "未応募" },
      ];
      assert.strictEqual(storeLib.countAppliedOn(items, todayDay), 1);
      assert.strictEqual(storeLib.countAppliedOn(items, todayDay, "1"), 0);
    });

    // 今日の応募数の検証で入れた案件を片付ける（以降の件数チェックに影響させない）
    for (const no of ["9601", "9602", "9603", "9604", "9605", "9606", "9607", "9608"]) {
      await client.del(no);
    }

    const patched = await client.call("PATCH", "/api/counter", { delta: -2, by: "サイト" });
    await test("PATCH でも同じように加算できる（負のdeltaで減算）", () => {
      assert.strictEqual(patched.status, 200);
      assert.strictEqual(patched.json.previous, seedAppliedAlive + 8);
      assert.strictEqual(patched.json.count, seedAppliedAlive + 6);
      assert.strictEqual(patched.json.updated_by, "サイト");
    });

    const setTo = await client.post("/api/counter", { set: 120, by: "わきさか" });
    await test("POST {set:120} で任意の整数に合わせられる", () => {
      assert.strictEqual(setTo.status, 200);
      assert.strictEqual(setTo.json.previous, seedAppliedAlive + 6);
      assert.strictEqual(setTo.json.count, 120);
      assert.strictEqual(setTo.json.history[setTo.json.history.length - 1].set, 120);
    });

    const belowZero = await client.post("/api/counter", { delta: -121 });
    await test("0未満になる加算は 400 counter_negative で値は変わらない", async () => {
      assert.strictEqual(belowZero.status, 400);
      assert.strictEqual(belowZero.json.error, "counter_negative");
      const now = await client.get("/api/counter");
      assert.strictEqual(now.json.count, 120);
    });

    await test("不正値は 400 bad_counter（delta 0・小数・文字列／set 負数・小数／両方指定・どちらも無し）", async () => {
      const bads = [
        { delta: 0 }, { delta: 1.5 }, { delta: "abc" }, { delta: true },
        { set: -1 }, { set: 2.5 }, { set: "x" },
        { delta: 1, set: 5 }, {},
      ];
      for (const bad of bads) {
        const out = await client.post("/api/counter", bad);
        assert.strictEqual(out.status, 400, JSON.stringify(bad) + " が通ってしまった");
        assert.strictEqual(out.json.error, "bad_counter");
      }
      const now = await client.get("/api/counter");
      assert.strictEqual(now.json.count, 120);
    });

    const zeroSet = await client.post("/api/counter", { set: 0, by: "わきさか" });
    await test("set:0 は受け付け、そこから負の加算は400で止まる", async () => {
      assert.strictEqual(zeroSet.status, 200);
      assert.strictEqual(zeroSet.json.count, 0);
      const neg = await client.post("/api/counter", { delta: -1 });
      assert.strictEqual(neg.status, 400);
      assert.strictEqual(neg.json.error, "counter_negative");
      const now = await client.get("/api/counter");
      assert.strictEqual(now.json.count, 0);
    });

    await test("カウンターは懸賞データの追加・更新では変わらない", async () => {
      const made = await client.post("/api/items", {
        item: { name: "テスト用キャンペーン(カウンター)", sponsor: "テスト", deadline: "2026/12/31 23:59" },
        by: "test",
      });
      assert.strictEqual(made.status, 201);
      await client.patch(made.json.item.no, { status: "応募済（テスト）", by: "test" });
      const now = await client.get("/api/counter");
      assert.strictEqual(now.json.count, 0, "items の変更でカウンターが動いた");
      await client.del(made.json.item.no);
      const restoredItems = await client.get("/api/items?include_hidden=1");
      assert.strictEqual(restoredItems.json.count, seedAlive.length);
    });

    await test("GET, POST, PATCH 以外は 405", async () => {
      const out = await client.call("DELETE", "/api/counter", {});
      assert.strictEqual(out.status, 405);
      assert.strictEqual(out.json.error, "method_not_allowed");
    });

    // ================= 締切切れの自動完全削除 =================
    const nowMs = Date.now();
    const P_TIME = jstDateTime(nowMs - 3 * 3600 * 1000);   // 3時間前（時刻あり）
    const P_DAY = jstDate(nowMs - 40 * 86400000);          // 40日前（日付だけ）
    const F_DAY = jstDate(nowMs + 40 * 86400000);          // 40日後
    const purgeSeed = [
      { no: "901", name: "期限切れ・応募済み", deadline: P_TIME, status: "応募済（テスト）", owner: "むぎ" },
      { no: "902", name: "期限切れ・未応募", deadline: P_DAY, status: "未応募", owner: "きなこ" },
      { no: "903", name: "期限切れ・×", deadline: P_DAY, failed: "×", status: "未応募", owner: "パッド" },
      { no: "904", name: "期限切れ・やらない（非表示）", deadline: P_DAY, owner: "やらない" },
      { no: "905", name: "残る・要確認", deadline: "要確認" },
      { no: "906", name: "残る・随時", deadline: "随時" },
      { no: "907", name: "残る・先着", deadline: "先着" },
      { no: "908", name: "残る・なくなり次第", deadline: "なくなり次第終了" },
      { no: "909", name: "残る・空欄", deadline: "" },
      { no: "910", name: "残る・年なし", deadline: "11/20" },
      { no: "911", name: "残る・未来", deadline: F_DAY },
      { no: "912", name: "残る・締切なし", deadline: "締切なし（新規会員限定・登録後5日以内などの条件あり）" },
    ];
    const importedPurge = await client.post("/api/items", { items: purgeSeed, mode: "replace", by: "test" });
    await test("締切切れの検証用に12件を投入できる（投入自体は消さない）", () => {
      assert.strictEqual(importedPurge.status, 200);
      assert.strictEqual(importedPurge.json.count, 12);
    });

    redis.resetLog();
    const firstRead = await client.get("/api/items?include_hidden=1");
    await test("読み取りで締切切れだけが完全削除される（応募済み・×・やらないも消える）", () => {
      assert.strictEqual(firstRead.status, 200);
      assert.strictEqual(firstRead.json.count, 8);
      assert.strictEqual(firstRead.json.purged.count, 4);
      assert.deepStrictEqual(firstRead.json.purged.items.map((p) => p.no).sort(), ["901", "902", "903", "904"]);
      assert.deepStrictEqual(firstRead.json.items.map((it) => it.no).sort(), ["905", "906", "907", "908", "909", "910", "911", "912"]);
    });

    await test("削除は Redis の HDEL で行われ、キリ番カウンターには触らない", () => {
      const hdel = redis.log.find((c) => c[0] === "HDEL" && c[1] === "sweep:items");
      assert.ok(hdel, "HDEL sweep:items が無い");
      assert.deepStrictEqual(hdel.slice(2).sort(), ["901", "902", "903", "904"]);
      assert.ok(!redis.log.some((c) => c[1] === "sweep:counter"), "カウンターのキーに触っている");
    });

    redis.resetLog();
    const secondRead = await client.get("/api/items?include_hidden=1");
    await test("期限切れ0件のときは余分な書き込みをしない（HDEL・SET を出さない）", () => {
      assert.strictEqual(secondRead.json.count, 8);
      assert.strictEqual(secondRead.json.purged.count, 0);
      const writes = redis.log.filter((c) => ["HDEL", "HSET", "SET", "DEL", "RENAME"].includes(c[0]));
      assert.deepStrictEqual(writes, [], "余分な書き込みがある: " + JSON.stringify(writes));
    });

    await test("削除された案件は GET /api/items/901 でも 404（もう無い）", async () => {
      const gone = await client.get("/api/items/901");
      assert.strictEqual(gone.status, 404);
      assert.strictEqual(gone.json.error, "no_not_found");
    });

    const setKiri = await client.post("/api/counter", { set: 150, by: "test" });
    const addExpired = await client.post("/api/items", {
      item: { name: "期限切れ追加テスト", deadline: P_DAY, status: "応募済" },
      by: "test",
    });
    redis.resetLog();
    const afterPurge = await client.get("/api/items?include_hidden=1");
    await test("締切切れを消してもキリ番カウンターはそのまま（応募済みを消しても減らない）", async () => {
      assert.strictEqual(setKiri.json.count, 150);
      assert.strictEqual(addExpired.status, 201);
      assert.strictEqual(afterPurge.json.purged.count, 1);
      assert.strictEqual(afterPurge.json.purged.items[0].name, "期限切れ追加テスト");
      const kiri = await client.get("/api/counter");
      assert.strictEqual(kiri.json.count, 150);
      assert.ok(!redis.log.some((c) => c[0] === "SET" && c[1] === "sweep:counter"), "purge がカウンターを書き換えた");
    });

    await test("締切切れは重複扱いにならず、同じ内容をもう一度追加できる（重複チェック自体は生きている）", async () => {
      const dup = { name: "重複テスト（期限切れ）", url: "https://example.com/purge-dup", deadline: P_DAY };
      const first = await client.post("/api/items", { item: dup, by: "test" });
      assert.strictEqual(first.status, 201);
      const again = await client.post("/api/items", { item: dup, by: "test" });
      assert.strictEqual(again.status, 201, "締切切れが残っていて duplicate(409) になった");
      // 期限切れの1件目は消えているので、2件目も次の読み取りで1件だけ消える
      const list = await client.get("/api/items?include_hidden=1");
      assert.deepStrictEqual(list.json.purged.items.map((p) => p.name), [dup.name]);
      assert.strictEqual(list.json.items.filter((it) => it.name === dup.name).length, 0);
      const future = { name: "重複テスト（未来）", url: "https://example.com/purge-dup2", deadline: F_DAY };
      assert.strictEqual((await client.post("/api/items", { item: future })).status, 201);
      const dupFuture = await client.post("/api/items", { item: future });
      assert.strictEqual(dupFuture.status, 409);
      assert.strictEqual(dupFuture.json.error, "duplicate");
    });

    // ================= 軽量化（メモリキャッシュ・1件取得・health・ETag） =================
    // Upstash の帯域を減らすための仕組み。
    // 「全件（HGETALL sweep:items）を読んでいないこと」を擬似Redisのコマンド記録で確かめる。
    const noOfHgetAll = () => redis.log.filter((c) => c[0] === "HGETALL" && c[1] === "sweep:items");

    const warm = await client.get("/api/items?include_hidden=1");
    redis.resetLog();
    const cachedAgain = await client.get("/api/items?include_hidden=1");
    await test("軽量化: 2回目の GET /api/items は全件（HGETALL）を読まず、同じ内容を返す", () => {
      assert.strictEqual(cachedAgain.status, 200);
      assert.strictEqual(cachedAgain.json.count, warm.json.count);
      assert.deepStrictEqual(cachedAgain.json.items.map((it) => it.no), warm.json.items.map((it) => it.no));
      assert.deepStrictEqual(noOfHgetAll(), [], "HGETALL を読んでいる（キャッシュが効いていない）: " + JSON.stringify(redis.log));
      assert.ok(redis.log.some((c) => c[0] === "GET" && c[1] === "sweep:meta"), "sweep:meta を見ていない");
    });

    await test("軽量化: GET /api/items/<no> は1件（HGET）だけ読み、全件は読まない", async () => {
      const no = warm.json.items[0].no;
      redis.resetLog();
      const out = await client.get("/api/items/" + encodeURIComponent(no));
      assert.strictEqual(out.status, 200);
      assert.strictEqual(out.json.item.no, no);
      assert.ok(redis.log.some((c) => c[0] === "HGET" && c[1] === "sweep:items" && c[2] === no), "HGET で読んでいない: " + JSON.stringify(redis.log));
      assert.deepStrictEqual(noOfHgetAll(), [], "全件を読んでいる");
    });

    await test("軽量化: 書き込みのあと、次の GET は全件を読まずに新しい内容を返す", async () => {
      const target = warm.json.items[0];
      const set = await client.patch(target.no, { status: "応募済（キャッシュ確認）", by: "test" });
      assert.strictEqual(set.status, 200);
      redis.resetLog();
      const out = await client.get("/api/items?include_hidden=1");
      assert.strictEqual(out.status, 200);
      const hit = out.json.items.find((it) => it.no === target.no);
      assert.ok(hit, "更新した案件が一覧に無い");
      assert.strictEqual(hit.status, "応募済（キャッシュ確認）");
      assert.deepStrictEqual(noOfHgetAll(), [], "書き込み後に全件を読んでいる: " + JSON.stringify(redis.log));
      await client.patch(target.no, { status: target.status || "未応募", by: "test" });
    });

    await test("軽量化: 追加（POST）のあともキャッシュに反映され、全件を読み直さない", async () => {
      const made = await client.post("/api/items", {
        item: { name: "軽量化テスト（追加）", sponsor: "テスト", deadline: "2026/12/31 23:59" },
        by: "test",
      });
      assert.strictEqual(made.status, 201);
      redis.resetLog();
      const out = await client.get("/api/items?include_hidden=1");
      assert.ok(out.json.items.some((it) => it.no === made.json.item.no), "追加した案件が一覧に無い");
      assert.deepStrictEqual(noOfHgetAll(), [], "追加後に全件を読んでいる: " + JSON.stringify(redis.log));
      await client.del(made.json.item.no);
    });

    await test("軽量化: ?health=1 は件数（HLEN）だけで答え、全件を読まない", async () => {
      const before = await client.get("/api/items?include_hidden=1");
      redis.resetLog();
      const out = await client.get("/api/items?health=1");
      assert.strictEqual(out.status, 200);
      assert.strictEqual(out.json.ok, true);
      assert.strictEqual(out.json.itemCount, before.json.count, "health の件数と一覧の件数が違う");
      assert.ok(out.json.version, "version（版）が入っていない");
      assert.ok(out.json.app, "app（版）が入っていない");
      assert.deepStrictEqual(noOfHgetAll(), [], "health が全件を読んでいる: " + JSON.stringify(redis.log));
      assert.ok(redis.log.some((c) => c[0] === "HLEN" && c[1] === "sweep:items"), "HLEN を使っていない");
    });

    await test("軽量化: ETag が返り、同じ条件の再取得は 304（本文なし・全件を読まない）", async () => {
      redis.resetLog();
      const first = await client.get("/api/items?include_hidden=1");
      const tag = first.headers.get("x-sweep-etag");
      assert.ok(tag, "ETag が返っていない");
      redis.resetLog();
      const again = await client.getWith("/api/items?include_hidden=1", { "if-none-match": tag });
      assert.strictEqual(again.status, 304, "同じ内容なのに 304 でない");
      assert.strictEqual(again.json, null, "304 なのに本文がある");
      assert.deepStrictEqual(noOfHgetAll(), [], "304 を返すために全件を読んでいる");
      // 条件が違えば別の内容なので 200
      const other = await client.getWith("/api/items?include_hidden=1&q=" + encodeURIComponent("ピルクル"), { "if-none-match": tag });
      assert.strictEqual(other.status, 200);
      // 書き込みがあれば内容が変わるので 200 に戻る
      await client.patch(first.json.items[0].no, { status: "未応募", by: "test" });
      const afterWrite = await client.getWith("/api/items?include_hidden=1", { "if-none-match": tag });
      assert.strictEqual(afterWrite.status, 200, "書き込み後も 304 になっている");
    });

    await test("軽量化: X-Sweep-If-None-Match でも 304（VercelがETagを置き換える環境向け）", async () => {
      const first = await client.get("/api/items?include_hidden=1");
      const tag = first.headers.get("x-sweep-etag");
      assert.ok(tag, "X-Sweep-ETag が返っていない");
      // 本文にも同じ ETag が入っている（画面は本文から拾う）
      assert.strictEqual(first.json.etag, tag, "本文の etag がヘッダーと違う");
      const again = await client.getWith("/api/items?include_hidden=1", { "x-sweep-if-none-match": tag });
      assert.strictEqual(again.status, 304, "X-Sweep-If-None-Match で 304 にならない");
      assert.strictEqual(again.json, null, "304 なのに本文がある");
      const other = await client.getWith("/api/items?include_hidden=1", { "x-sweep-if-none-match": '"deadbeef"' });
      assert.strictEqual(other.status, 200, "違う値なのに 304 になった");
      assert.ok(other.json.etag, "本文に etag が無い");
    });

    await test("軽量化: キャッシュと本物のDBがずれていたら読み直す（ほかの書き込みを見逃さない）", async () => {
      await client.get("/api/items?include_hidden=1");           // キャッシュを作る
      // ほかのインスタンス（むぎ・きなこ）が直接書いた状況を、擬似Redisへ直接触って作る
      const no = warm.json.items[1].no;
      const current = await client.get("/api/items/" + encodeURIComponent(no));
      const changed = Object.assign({}, current.json.item, { status: "外部から変更" });
      await fetch("http://127.0.0.1:" + redisPort + "/pipeline", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify([
          ["HSET", "sweep:items", no, JSON.stringify(changed)],
          ["SET", "sweep:meta", JSON.stringify({ updated_at: new Date().toISOString(), rev: 999999 })],
        ]),
      });
      // 2026-12-09: キャッシュ猶予（テストでは1.2秒）の間は古い内容を返すのが正しい動き。
      // 猶予を過ぎれば自動で読み直す。
      await new Promise((r) => setTimeout(r, 1400));
      const out = await client.get("/api/items?include_hidden=1");
      const hit = out.json.items.find((it) => it.no === no);
      assert.strictEqual(hit.status, "外部から変更", "ほかの書き込みが反映されていない（キャッシュが古いまま）");
    });

    // ================= キャッシュ猶予（2026-12-09） =================
    // 1件の書き込みごとに全インスタンスが全件（2.2MB）を読み直さないよう、DBから読んでから
    // SWEEP_CACHE_GRACE_MS（テストでは1.2秒）の間は手元の内容を返す。
    // ・書いた本人のインスタンスは即反映（上の「書き込みのあとの GET」で確認済み）
    // ・ほかのインスタンスの書き込みは猶予の間だけ見えない（?fresh=1 で飛ばせる）
    async function externalWrite(no, changes, rev) {
      const current = await client.get("/api/items/" + encodeURIComponent(no));
      const changed = Object.assign({}, current.json.item, changes);
      const meta = JSON.parse(await (async () => {
        const r = await fetch("http://127.0.0.1:" + redisPort + "/", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify(["GET", "sweep:meta"]),
        });
        return (await r.json()).result;
      })());
      await fetch("http://127.0.0.1:" + redisPort + "/pipeline", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify([
          ["HSET", "sweep:items", no, JSON.stringify(changed)],
          ["SET", "sweep:meta", JSON.stringify(Object.assign({}, meta, { updated_at: new Date().toISOString(), rev }))],
        ]),
      });
    }
    const graceNo = warm.json.items[1].no;

    await test("キャッシュ猶予: ほかのインスタンスの書き込み直後は、猶予の間は古い内容を返し全件を読まない", async () => {
      const out0 = await client.get("/api/items?include_hidden=1&fresh=1");   // 猶予の起点
      assert.strictEqual(out0.status, 200);
      await externalWrite(graceNo, { status: "外部から変更A" }, 880001);
      redis.resetLog();
      const out = await client.get("/api/items?include_hidden=1");
      assert.strictEqual(out.status, 200);
      assert.strictEqual(out.headers.get("x-sweep-cache"), "stale", "猶予が効いていない");
      const hit = out.json.items.find((it) => it.no === graceNo);
      assert.notStrictEqual(hit.status, "外部から変更A", "猶予の間なのに新しい内容が返っている");
      assert.deepStrictEqual(noOfHgetAll(), [], "猶予の間に全件を読み直している: " + JSON.stringify(redis.log));
    });

    await test("キャッシュ猶予: ?fresh=1 は猶予を飛ばして、DBから読み直した最新を返す", async () => {
      redis.resetLog();
      const out = await client.get("/api/items?include_hidden=1&fresh=1");
      assert.strictEqual(out.status, 200);
      assert.strictEqual(out.headers.get("x-sweep-cache"), "miss", "fresh なのに読み直していない");
      assert.strictEqual(out.json.items.find((it) => it.no === graceNo).status, "外部から変更A");
      assert.strictEqual(noOfHgetAll().length, 1, "全件を読む回数が1回でない");
    });

    await test("キャッシュ猶予: 猶予が過ぎたら、次の読み取りで自動で読み直す", async () => {
      await externalWrite(graceNo, { status: "外部から変更B" }, 880002);
      await new Promise((r) => setTimeout(r, 1400));
      const out = await client.get("/api/items?include_hidden=1");
      assert.strictEqual(out.json.items.find((it) => it.no === graceNo).status, "外部から変更B");
      assert.strictEqual(out.headers.get("x-sweep-cache"), "miss");
    });

    await test("キャッシュ猶予: ?t=<時刻>（従来のキャッシュ避け）も猶予を飛ばす", async () => {
      await client.get("/api/items?include_hidden=1&fresh=1");            // 猶予の起点
      await externalWrite(graceNo, { status: "外部から変更C" }, 880003);
      const out = await client.get("/api/items?include_hidden=1&t=" + Date.now());
      assert.strictEqual(out.headers.get("x-sweep-cache"), "miss", "?t= で読み直していない");
      assert.strictEqual(out.json.items.find((it) => it.no === graceNo).status, "外部から変更C");
    });

    // ================= 一括更新（bulk）のまとめ書き込み（2026-12-09） =================
    // 1件ずつ patchItem を呼ぶと、書き込みと sweep:meta（rev）の更新が件数分だけ起き、
    // そのたびに他のインスタンスのキャッシュが捨てられていた。
    await test("bulk: まとめて更新しても sweep:meta の更新（rev）は1回だけ・全件も読まない", async () => {
      const nowList = (await client.get("/api/items?include_hidden=1&fresh=1")).json.items;
      const targets = nowList.slice(0, 12);
      assert.ok(targets.length >= 8, "対象が足りない");
      redis.resetLog();
      const out = await client.post("/api/items/bulk", {
        updates: targets.map((it) => ({ no: it.no, failed_reason: "" })),
        by: "bulk-batch-test",
      });
      assert.strictEqual(out.status, 200, JSON.stringify(out.json));
      assert.strictEqual(out.json.updated, targets.length, JSON.stringify(out.json.failed));
      assert.strictEqual(out.json.failed.length, 0);
      const metaSets = redis.log.filter((c) => c[0] === "SET" && c[1] === "sweep:meta");
      assert.strictEqual(metaSets.length, 1, "sweep:meta を " + metaSets.length + "回書いている（1回でよい）");
      const hset = redis.log.filter((c) => c[0] === "HSET" && c[1] === "sweep:items");
      assert.strictEqual(hset.length, 1, "HSET が " + hset.length + "回に分かれている");
      assert.strictEqual(hset[0].length, 2 + targets.length * 2, "HSET に全件が入っていない");
      const metaGets = redis.log.filter((c) => c[0] === "GET" && c[1] === "sweep:meta");
      assert.ok(metaGets.length <= 2, "sweep:meta を " + metaGets.length + "回読んでいる");
      assert.deepStrictEqual(redis.log.filter((c) => c[0] === "HGETALL"), [], "全件（HGETALL）を読んでいる");
    });

    await test("bulk: 同じNoが2回出てきたら順に重ねる（1件ずつ更新したときと同じ結果）", async () => {
      const nowList = (await client.get("/api/items?include_hidden=1&fresh=1")).json.items;
      const target = nowList.find((it) => String(it.status || "").trim().startsWith("応募済") === false) || nowList[0];
      const out = await client.post("/api/items/bulk", {
        updates: [
          { no: target.no, status: "未応募", failed_reason: "一括の1回目" },
          { no: target.no, owner: "むぎ" },
        ],
        by: "bulk-batch-test",
      });
      assert.strictEqual(out.json.updated, 2, JSON.stringify(out.json.failed));
      assert.strictEqual(out.json.items.length, 2);
      assert.strictEqual(out.json.items[1].owner, "むぎ");
      assert.strictEqual(out.json.items[1].failed_reason, "一括の1回目", "前の更新が消えている");
      const got = await client.get("/api/items/" + encodeURIComponent(target.no));
      assert.strictEqual(got.json.item.owner, "むぎ");
      assert.strictEqual(got.json.item.failed_reason, "一括の1回目");
      assert.strictEqual(got.json.item.status, "未応募");
      await client.post("/api/items/bulk", { updates: [{ no: target.no, failed_reason: "" }], by: "bulk-batch-test" });
    });

    await test("bulk: まとめて「応募済」にすると今日の応募数が件数分増える", async () => {
      const before = (await client.get("/api/counter")).json.today.count;
      const nowList = (await client.get("/api/items?include_hidden=1&fresh=1")).json.items;
      const targets = nowList
        .filter((it) => !String(it.status || "").trim().startsWith("応募済") && String(it.failed || "") !== "×")
        .slice(0, 3);
      assert.strictEqual(targets.length, 3, "対象が足りない");
      const out = await client.post("/api/items/bulk", {
        updates: targets.map((it) => ({ no: it.no, status: "応募済（一括テスト）" })),
        by: "bulk-batch-test",
      });
      assert.strictEqual(out.json.updated, 3, JSON.stringify(out.json.failed));
      const after = (await client.get("/api/counter")).json.today.count;
      assert.strictEqual(after, before + 3, "今日の応募数が " + (after - before) + "件しか増えていない");
      const back = await client.post("/api/items/bulk", {
        updates: targets.map((it) => ({ no: it.no, status: "未応募" })), by: "bulk-batch-test",
      });
      assert.strictEqual(back.json.updated, 3);
      assert.strictEqual((await client.get("/api/counter")).json.today.count, before, "戻したのに数が戻らない");
    });
  } finally {
    child.kill();
    await redis.close();
  }

  // ================= 締切切れ削除の頻度抑制（2026-12-09） =================
  // 削除の間隔を大きくしたサーバーで、「読み取りのたびに rev を進めない」ことを確かめる。
  // （上のサーバーは SWEEP_PURGE_MIN_INTERVAL_MS=0 で、従来どおり読み取りのたびに消す）
  const redis2 = createFakeRedis();
  const redisPort2 = await redis2.listen();
  const appPort2 = 3298;
  const child2 = spawn(process.execPath, ["server.js"], {
    cwd: ROOT,
    env: Object.assign({}, process.env, {
      PORT: String(appPort2),
      KV_REST_API_URL: "http://127.0.0.1:" + redisPort2,
      KV_REST_API_TOKEN: "test-token",
      SWEEP_PASSCODE: PASS,
      SWEEP_CACHE_GRACE_MS: "0",
      SWEEP_PURGE_MIN_INTERVAL_MS: String(6 * 60 * 60 * 1000),
    }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  const base2 = "http://127.0.0.1:" + appPort2;
  try {
    await waitForServer(child2, base2);
    const c2 = makeClient(base2);
    const nowMs2 = Date.now();
    const past2 = jstDate(nowMs2 - 40 * 86400000);
    const future2 = jstDate(nowMs2 + 40 * 86400000);
    const seed2 = [
      { no: "1", name: "残る1", deadline: future2, status: "未応募" },
      { no: "2", name: "残る2", deadline: future2, status: "未応募" },
      { no: "3", name: "期限切れ1", deadline: past2, status: "未応募" },
    ];
    await c2.post("/api/items", { items: seed2, mode: "replace", by: "test" });

    const first2 = await c2.get("/api/items?include_hidden=1");
    await test("削除の頻度: 最初の読み取りでは締切切れを1件消す", () => {
      assert.strictEqual(first2.json.purged.count, 1, JSON.stringify(first2.json.purged));
      assert.deepStrictEqual(first2.json.purged.items.map((p) => p.no), ["3"]);
      assert.strictEqual(first2.json.count, 2);
    });

    // 期限切れを直接1件足す（投入（importItems）は削除しない）
    await c2.post("/api/items", { items: [{ no: "4", name: "期限切れ2", deadline: past2 }], mode: "merge", by: "test" });
    const before2 = await c2.get("/api/items?health=1");
    redis2.resetLog();
    const second2 = await c2.get("/api/items?include_hidden=1");
    await test("削除の頻度: 前回から間が空いていなければ消さず、rev も進めない（一覧からは外す）", async () => {
      assert.strictEqual(second2.status, 200);
      assert.strictEqual(second2.json.purged.count, 0, "間隔を無視して消している");
      assert.strictEqual(second2.json.count, 2, "期限切れが一覧に残っている");
      assert.ok(!second2.json.items.some((it) => it.no === "4"), "期限切れが一覧に出ている");
      await new Promise((r) => setTimeout(r, 50));
      const after2 = await c2.get("/api/items?health=1");
      assert.strictEqual(after2.json.version, before2.json.version, "読み取りで rev が進んでいる");
      assert.ok(!redis2.log.some((c) => c[0] === "HDEL" && c[1] === "sweep:items"), "HDEL を出している: " + JSON.stringify(redis2.log));
    });

    await test("削除の頻度: ?fresh=1（キャッシュ読み直し）でも勝手に消さない", async () => {
      const out = await c2.get("/api/items?include_hidden=1&fresh=1");
      assert.strictEqual(out.json.purged.count, 0, "fresh で消している");
      assert.ok(!out.json.items.some((it) => it.no === "4"));
    });

    await test("削除の頻度: 追加（POST）の直前だけは間隔を待たずに消す（重複で追加できない状態を作らない）", async () => {
      redis2.resetLog();
      const made = await c2.post("/api/items", {
        item: { name: "追加テスト", deadline: future2, status: "未応募" }, by: "test",
      });
      assert.strictEqual(made.status, 201, JSON.stringify(made.json));
      const hdel = redis2.log.find((c) => c[0] === "HDEL" && c[1] === "sweep:items");
      assert.ok(hdel, "追加の直前に締切切れを消していない");
      assert.ok(hdel.slice(2).includes("4"), "期限切れのNoが HDEL に入っていない");
      const got = await c2.get("/api/items/4");
      assert.strictEqual(got.status, 404, "期限切れがDBに残っている");
    });
  } finally {
    child2.kill();
    await redis2.close();
  }

  // ================= アイコンバッジ（未振り分け件数）・Web Push（2026-12-20） =================
  const badgeLib = require("../lib/badge");
  const htmlPush = fs.readFileSync(path.join(ROOT, "public", "index.html"), "utf8");
  const os = require("os");

  await test("バッジ判定: サーバーの振り分けは画面の logic.tabOf と一致する", () => {
    const nowD = new Date(2026, 11, 20, 12, 0, 0);   // 2026-12-20 12:00（JSTの壁時計）
    const samples = [
      { owner: "", deadline: "2026/12/31" },
      { owner: "未振り分け", deadline: "要確認" },
      { owner: "未定", deadline: "随時" },
      { owner: "保留", deadline: "2026/12/31" },
      { owner: "-", deadline: "2026/12/31" },
      { owner: "—", deadline: "2026/12/31" },
      { owner: "むぎ", deadline: "2026/12/31" },
      { owner: "", deadline: "2026/12/20" },                 // 今日締切
      { owner: "", deadline: "2026/12/19" },                 // 昨日切れ（期限切れ）
      { owner: "", deadline: "2026/12/31", daily: "○" },      // 毎日応募（未来）→ daily
      { owner: "", deadline: "2026/12/20", daily: "◯" },      // 毎日応募（今日）→ daily
      { owner: "", deadline: "2026/12/19", daily: "○" },      // 毎日応募（切れた）→ 未振り分け扱い（一覧には出ない）
      { owner: "", deadline: "要確認", daily: "○" },          // 毎日応募（締切読めない）→ daily
      { owner: "", deadline: "2026/12/31", failed: "×" },     // failed
      { owner: "やらない", deadline: "2026/12/31" },          // skip
      { owner: "応募しない", deadline: "2026/12/31" },         // skip
      { owner: "", deadline: "2026/12/31", status: "応募済（2026/12/20）" },  // 担当なし＋応募済 → 画面では未振り分け
      { owner: "むぎ", deadline: "2026/12/31", status: "応募済（2026/12/20）" },
      { owner: "", deadline: "2026/02/30" },                 // 存在しない日付（画面は3/2に繰り上げる）
    ];
    for (const it of samples) {
      const label = JSON.stringify(it);
      assert.strictEqual(badgeLib.tabOf(it, nowD.getTime()), logic.tabOf(it, nowD), label + " の判定が画面と違う");
    }
    // 件数は期限切れを除く（一覧に出るものと同じ）
    const counted = samples.concat([{ owner: "", deadline: "2026/12/19" }]);
    const expect = counted.filter((it) => !deadline.isExpired(it.deadline, nowD.getTime()) && logic.tabOf(it, nowD) === "unassigned").length;
    assert.strictEqual(badgeLib.countUnassigned(counted, nowD.getTime()), expect);
  });

  await test("バッジ判定: 日付の変わり目（JST）で毎日応募→未振り分けが切り替わる", () => {
    const it = { owner: "", deadline: "2026/12/20", daily: "○" };
    // 2026/12/20 23:59:59.999 JST までは毎日応募
    assert.strictEqual(badgeLib.tabOf(it, Date.UTC(2026, 11, 20, 14, 59, 59, 999) + 1 - 1), "daily");
    // 2026/12/21 00:00:00 JST からは締切切れ（一覧から外れる）
    assert.strictEqual(badgeLib.tabOf(it, Date.UTC(2026, 11, 20, 15, 0, 0, 0)), "unassigned");
    assert.strictEqual(badgeLib.countUnassigned([it], Date.UTC(2026, 11, 20, 15, 0, 0, 0)), 0);
  });

  const captureFile = path.join(os.tmpdir(), "sweep-push-capture-" + process.pid + ".jsonl");
  const resetCapture = () => { try { fs.rmSync(captureFile, { force: true }); } catch (e) { /* ignore */ } };
  const readCapture = () => {
    if (!fs.existsSync(captureFile)) return [];
    return fs.readFileSync(captureFile, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  };
  const pushEnv = {
    SWEEP_PASSCODE: PASS,
    SWEEP_CACHE_GRACE_MS: "0",
    SWEEP_PURGE_MIN_INTERVAL_MS: "0",
    VAPID_PUBLIC_KEY: "test-vapid-public-key",
    VAPID_PRIVATE_KEY: "test-vapid-private-key",
    VAPID_SUBJECT: "mailto:test@example.com",
    SWEEP_PUSH_CAPTURE_FILE: captureFile,
  };
  async function callPush(baseUrl, method, p, body, extraHeaders) {
    const opt = { method, headers: Object.assign({ "x-chat-passcode": PASS }, extraHeaders || {}) };
    if (body !== undefined) {
      opt.headers["Content-Type"] = "application/json";
      opt.body = JSON.stringify(body);
    }
    const res = await fetch(baseUrl + p, opt);
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch (e) { json = null; }
    return { status: res.status, json };
  }

  resetCapture();
  const redis3 = createFakeRedis();
  const redisPort3 = await redis3.listen();
  const appPort3 = 3297;
  const spawnPushServer = () => spawn(process.execPath, [path.join(__dirname, "push-server.js")], {
    cwd: ROOT,
    env: Object.assign({}, process.env, pushEnv, {
      PORT: String(appPort3),
      KV_REST_API_URL: "http://127.0.0.1:" + redisPort3,
      KV_REST_API_TOKEN: "test-token",
    }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  const base3 = "http://127.0.0.1:" + appPort3;
  let child3 = spawnPushServer();
  try {
    await waitForServer(child3, base3);
    const future3 = jstDate(Date.now() + 40 * 86400000);
    const seed3 = [
      { no: "1", name: "未振り分け1", deadline: future3, status: "未応募", owner: "" },
      { no: "2", name: "未振り分け2", deadline: future3, status: "未応募", owner: "未振り分け" },
      { no: "3", name: "担当あり", deadline: future3, status: "未応募", owner: "むぎ" },
      { no: "4", name: "毎日応募（担当なし）", deadline: future3, status: "未応募", owner: "", daily: "○" },
      { no: "5", name: "できなかった（担当なし）", deadline: future3, status: "未応募", owner: "", failed: "×" },
      { no: "6", name: "やらない", deadline: future3, status: "未応募", owner: "やらない" },
      { no: "7", name: "締切読めない未振り分け", deadline: "要確認", status: "未応募", owner: "未振り分け" },
      { no: "8", name: "応募済みだが担当なし", deadline: future3, status: "応募済（2026/12/20 むぎ代行）", owner: "" },
      { no: "9", name: "毎日応募（未振り分け）", deadline: future3, status: "未応募", owner: "未振り分け", daily: "○" },
    ];
    await callPush(base3, "POST", "/api/items", { items: seed3, mode: "replace", by: "test" });
    assert.deepStrictEqual(readCapture(), [], "投入しただけで通知が飛んでいる");

    const key3 = await callPush(base3, "GET", "/api/push/key");
    await test("通知設定: GET /api/push/key が公開鍵・設定済み・現在の未振り分け件数を返す", () => {
      assert.strictEqual(key3.status, 200, JSON.stringify(key3.json));
      assert.strictEqual(key3.json.ok, true);
      assert.strictEqual(key3.json.configured, true);
      assert.strictEqual(key3.json.publicKey, "test-vapid-public-key");
      assert.strictEqual(key3.json.count, 4, "未振り分けは4件のはず（1・2・7・8）");
      assert.strictEqual(key3.json.subscribers, 0);
      assert.strictEqual(key3.json.notified, 4, "最初は今の件数を基準にする（通知しない）");
      assert.ok(!("privateKey" in key3.json), "秘密鍵を返している");
    });

    await test("通知設定: /api/push/key は合言葉が必要（401）", async () => {
      const res = await fetch(base3 + "/api/push/key");
      assert.strictEqual(res.status, 401);
    });

    const list3 = await callPush(base3, "GET", "/api/push/key", undefined);
    const items3 = await callPush(base3, "GET", "/api/items?include_hidden=1");
    await test("バッジの数字: APIの未振り分け件数は画面の「未振り分け」タブの数と完全に一致する", () => {
      const nowLocal = new Date();
      const clientCount = (items3.json.items || []).filter((it) => logic.tabOf(it, nowLocal) === "unassigned").length;
      assert.strictEqual(list3.json.count, clientCount, "API " + list3.json.count + "件 / 画面 " + clientCount + "件");
      assert.strictEqual(clientCount, 4);
    });

    await test("通知設定: 軽量化（key の取得で HGETALL を出さない）", async () => {
      redis3.resetLog();
      const out = await callPush(base3, "GET", "/api/push/key");
      assert.strictEqual(out.status, 200);
      assert.deepStrictEqual(redis3.log.filter((c) => c[0] === "HGETALL"), [], "HGETALL を読んでいる: " + JSON.stringify(redis3.log));
    });

    await test("通知設定: 不正な購読は 400 bad_subscription、合言葉なしも 401", async () => {
      const bad = await callPush(base3, "POST", "/api/push/subscribe", { subscription: { endpoint: "http://example.com/x", keys: { p256dh: "a", auth: "b" } } });
      assert.strictEqual(bad.status, 400);
      assert.strictEqual(bad.json.error, "bad_subscription");
      const noKeys = await callPush(base3, "POST", "/api/push/subscribe", { subscription: { endpoint: "https://example.com/x" } });
      assert.strictEqual(noKeys.status, 400);
      const res = await fetch(base3 + "/api/push/subscribe", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ subscription: { endpoint: "https://example.com/x", keys: { p256dh: "a", auth: "b" } } }),
      });
      assert.strictEqual(res.status, 401);
    });

    const sub1 = { endpoint: "https://push.example/sub1", keys: { p256dh: "p256dh-1", auth: "auth-1" }, expirationTime: null };
    const versionBeforeSub = (await callPush(base3, "GET", "/api/items?health=1")).json.version;
    redis3.resetLog();
    const subRes = await callPush(base3, "POST", "/api/push/subscribe", { subscription: sub1, count: 4, by: "テスト" });
    await test("購読登録: 専用キーに保存し、sweep:meta（キャッシュの版）を進めない・HGETALL も読まない", async () => {
      assert.strictEqual(subRes.status, 200, JSON.stringify(subRes.json));
      assert.strictEqual(subRes.json.subscribed, true);
      assert.strictEqual(subRes.json.subscribers, 1);
      assert.deepStrictEqual(redis3.log.filter((c) => c[0] === "HGETALL"), [], "HGETALL を読んでいる");
      assert.ok(redis3.log.some((c) => c[0] === "SET" && c[1] === "sweep:push_subs"), "購読が専用キーに保存されていない");
      assert.ok(!redis3.log.some((c) => c[0] === "SET" && c[1] === "sweep:meta"), "sweep:meta を書き換えている");
      const after = await callPush(base3, "GET", "/api/items?health=1");
      assert.strictEqual(after.json.version, versionBeforeSub, "購読登録でキャッシュの版が動いた");
      assert.deepStrictEqual(readCapture(), [], "購読登録で通知が飛んでいる");
    });

    await test("通知: 未振り分けが減ると件数つきで1回だけ送る（PATCH）", async () => {
      const before = readCapture().length;
      const out = await callPush(base3, "PATCH", "/api/items/1", { owner: "むぎ", by: "テスト" });
      assert.strictEqual(out.status, 200, JSON.stringify(out.json));
      const cap = readCapture();
      assert.strictEqual(cap.length, before + 1, "通知が1回だけでない: " + JSON.stringify(cap.slice(before)));
      const p = cap[cap.length - 1];
      assert.strictEqual(p.endpoint, sub1.endpoint);
      assert.strictEqual(p.body.count, 3);
      assert.strictEqual(p.body.prev, 4);
      assert.ok(String(p.body.title).includes("未振り分け 3件"), "タイトルが件数入りでない: " + p.body.title);
      assert.ok(String(p.body.body).includes("3件"), "本文に件数が無い: " + p.body.body);
      assert.strictEqual(p.body.url, "/");
      // 未振り分けに関係ない更新では送らない
      const same = await callPush(base3, "PATCH", "/api/items/3", { status: "未応募", by: "テスト" });
      assert.strictEqual(same.status, 200);
      assert.strictEqual(readCapture().length, before + 1, "件数が変わらないのに通知が飛んでいる");
    });

    await test("通知: ×の解除で未振り分けに戻ると増える／bulkは増減の合計で判定する", async () => {
      let n = readCapture().length;
      await callPush(base3, "PATCH", "/api/items/5", { failed: "", by: "テスト" });
      let cap = readCapture();
      assert.strictEqual(cap.length, n + 1);
      assert.strictEqual(cap[cap.length - 1].body.count, 4);
      assert.strictEqual(cap[cap.length - 1].body.prev, 3);
      // 相殺（2: 未振り分け→むぎ / 1: むぎ→未振り分け）では件数が変わらない → 通知しない
      n = readCapture().length;
      const cancel = await callPush(base3, "POST", "/api/items/bulk", {
        updates: [{ no: "2", owner: "むぎ" }, { no: "1", owner: "未振り分け" }], by: "テスト",
      });
      assert.strictEqual(cancel.status, 200);
      assert.strictEqual(cancel.json.updated, 2);
      assert.strictEqual(readCapture().length, n, "相殺なのに通知が飛んでいる");
      // 1件増える一括更新 → 1回だけ通知
      const up = await callPush(base3, "POST", "/api/items/bulk", {
        updates: [{ no: "3", owner: "未振り分け" }], by: "テスト",
      });
      assert.strictEqual(up.status, 200);
      cap = readCapture();
      assert.strictEqual(cap.length, n + 1);
      assert.strictEqual(cap[cap.length - 1].body.count, 5);
      assert.strictEqual(cap[cap.length - 1].body.prev, 4);
    });

    await test("通知: 追加（未振り分け）で増える・削除で減る・期限切れ追加は数えない", async () => {
      let n = readCapture().length;
      const added = await callPush(base3, "POST", "/api/items", {
        item: { name: "追加テスト", deadline: future3, owner: "", status: "未応募" }, by: "テスト",
      });
      assert.strictEqual(added.status, 201, JSON.stringify(added.json));
      let cap = readCapture();
      assert.strictEqual(cap.length, n + 1);
      assert.strictEqual(cap[cap.length - 1].body.count, 6);
      assert.strictEqual(cap[cap.length - 1].body.prev, 5);
      n = cap.length;
      const del = await callPush(base3, "DELETE", "/api/items/" + added.json.item.no, undefined);
      assert.strictEqual(del.status, 200);
      cap = readCapture();
      assert.strictEqual(cap.length, n + 1);
      assert.strictEqual(cap[cap.length - 1].body.count, 5);
      assert.strictEqual(cap[cap.length - 1].body.prev, 6);
      // 期限切れの案件は一覧に出ないので、追加しても数も通知も変えない
      n = cap.length;
      const expired = await callPush(base3, "POST", "/api/items", {
        item: { name: "期限切れ追加", deadline: jstDateTime(Date.now() - 60000), owner: "", status: "未応募" }, by: "テスト",
      });
      assert.strictEqual(expired.status, 201, JSON.stringify(expired.json));
      assert.strictEqual(readCapture().length, n, "期限切れの追加で通知が飛んでいる");
      const readAfter = await callPush(base3, "GET", "/api/items?include_hidden=1");
      assert.ok(readAfter.json.purged.count >= 1, "期限切れが消えていない");
      assert.strictEqual(readCapture().length, n, "期限切れの削除で通知が飛んでいる");
      assert.strictEqual((await callPush(base3, "GET", "/api/push/key")).json.count, 5);
    });

    await test("通知: 画面（x-sweep-app: 1）からの操作は通知せず、見た件数としてそろえる", async () => {
      const n = readCapture().length;
      const out = await callPush(base3, "PATCH", "/api/items/7", { owner: "むぎ", by: "サイト" }, { "x-sweep-app": "1" });
      assert.strictEqual(out.status, 200, JSON.stringify(out.json));
      assert.strictEqual(readCapture().length, n, "画面からの操作で自分に通知が飛んでいる");
      const key = await callPush(base3, "GET", "/api/push/key");
      assert.strictEqual(key.json.count, 4);
      assert.strictEqual(key.json.notified, 4, "画面で見た件数が基準に反映されていない");
      // 次の外部からの変更は、画面で見た 4件 と比べて通知する
      const ext = await callPush(base3, "PATCH", "/api/items/2", { owner: "未振り分け", by: "テスト" });
      assert.strictEqual(ext.status, 200);
      const cap = readCapture();
      assert.strictEqual(cap.length, n + 1);
      assert.strictEqual(cap[cap.length - 1].body.count, 5);
      assert.strictEqual(cap[cap.length - 1].body.prev, 4, "前回通知件数が画面で見た 4件 になっていない");
    });

    await test("通知: 書換のたびに全件（HGETALL）を読まない（キャッシュ上の件数を使う）", async () => {
      await callPush(base3, "GET", "/api/items?include_hidden=1");   // キャッシュを温める
      redis3.resetLog();
      await callPush(base3, "PATCH", "/api/items/2", { owner: "むぎ", by: "テスト" });
      assert.deepStrictEqual(redis3.log.filter((c) => c[0] === "HGETALL"), [], "書き込みで HGETALL を読んでいる: " + JSON.stringify(redis3.log));
      assert.ok(redis3.log.some((c) => c[0] === "GET" && c[1] === "sweep:push_state"), "軽量な状態キーを使っていない");
      assert.ok(!redis3.log.some((c) => c[1] === "sweep:counter"), "カウンターのキーに触っている");
    });

    await test("通知: テスト送信は notified を変えず、今の件数で送る", async () => {
      const keyBefore = (await callPush(base3, "GET", "/api/push/key")).json;
      const n = readCapture().length;
      const out = await callPush(base3, "POST", "/api/push/test", { by: "テスト" });
      assert.strictEqual(out.status, 200, JSON.stringify(out.json));
      assert.strictEqual(out.json.sent, 1);
      assert.strictEqual(out.json.pushed, true);
      const cap = readCapture();
      assert.strictEqual(cap.length, n + 1);
      assert.strictEqual(cap[cap.length - 1].body.test, true);
      assert.strictEqual(cap[cap.length - 1].body.count, keyBefore.count);
      const keyAfter = (await callPush(base3, "GET", "/api/push/key")).json;
      assert.strictEqual(keyAfter.notified, keyBefore.notified, "テスト送信で notified が変わった");
    });

    await test("通知: 410 Gone の購読は自動で消す（残りの購読には届く）", async () => {
      const subGone = { endpoint: "https://push.example/gone", keys: { p256dh: "p256dh-g", auth: "auth-g" } };
      const sub = await callPush(base3, "POST", "/api/push/subscribe", { subscription: subGone, count: 4 });
      assert.strictEqual(sub.status, 200);
      assert.strictEqual(sub.json.subscribers, 2);
      const out = await callPush(base3, "PATCH", "/api/items/3", { owner: "むぎ", by: "テスト" });
      assert.strictEqual(out.status, 200);
      const key = await callPush(base3, "GET", "/api/push/key");
      assert.strictEqual(key.json.subscribers, 1, "410 の購読が残っている");
      const cap = readCapture();
      assert.ok(cap.some((p) => p.endpoint === sub1.endpoint && p.body.count === 4), "残った購読に届いていない");
      assert.ok(!cap.some((p) => p.endpoint === subGone.endpoint), "410 の購読にも記録している");
    });

    // キャッシュが空のインスタンス（サーバーを起動し直した直後）の最初の書き込みでも
    // 全件を読まずに増減（delta）で件数が合い、通知が飛ぶことを確かめる。
    child3.kill();
    await new Promise((r) => child3.once("exit", r));
    resetCapture();
    redis3.resetLog();
    child3 = spawnPushServer();
    await waitForServer(child3, base3);
    await test("通知: キャッシュの無いインスタンスの書き込みも delta で件数が合い、HGETALL を出さない", async () => {
      const out = await callPush(base3, "PATCH", "/api/items/2", { owner: "", by: "テスト" });
      assert.strictEqual(out.status, 200, JSON.stringify(out.json));
      assert.deepStrictEqual(redis3.log.filter((c) => c[0] === "HGETALL"), [], "HGETALL を読んでいる: " + JSON.stringify(redis3.log));
      const cap = readCapture();
      assert.strictEqual(cap.length, 1, "通知が飛んでいない: " + JSON.stringify(cap));
      assert.strictEqual(cap[0].body.count, 4);
      assert.strictEqual(cap[0].body.prev, 3);
      const key = await callPush(base3, "GET", "/api/push/key");
      assert.strictEqual(key.json.count, 4);
      assert.strictEqual(key.json.notified, 4);
    });

    await test("購読解除: DELETE で消え、そのあとの変化では通知しない", async () => {
      const del = await callPush(base3, "DELETE", "/api/push/subscribe", { endpoint: sub1.endpoint });
      assert.strictEqual(del.status, 200, JSON.stringify(del.json));
      assert.strictEqual(del.json.removed, 1);
      assert.strictEqual(del.json.subscribers, 0);
      const empty = await callPush(base3, "DELETE", "/api/push/subscribe", { endpoint: "" });
      assert.strictEqual(empty.status, 400);
      assert.strictEqual(empty.json.error, "bad_subscription");
      const n = readCapture().length;
      const out = await callPush(base3, "PATCH", "/api/items/1", { owner: "むぎ", by: "テスト" });
      assert.strictEqual(out.status, 200);
      assert.strictEqual(readCapture().length, n, "購読が無いのに送っている");
      const key = await callPush(base3, "GET", "/api/push/key");
      assert.strictEqual(key.json.subscribers, 0);
      assert.strictEqual(key.json.notified, 3);
      const testNoSub = await callPush(base3, "POST", "/api/push/test", {});
      assert.strictEqual(testNoSub.status, 200);
      assert.strictEqual(testNoSub.json.sent, 0);
    });
  } finally {
    child3.kill();
    await redis3.close();
    resetCapture();
  }

  // ================= 通知の「by ○○」表示（2026-12-20） =================
  resetCapture();
  const redis4 = createFakeRedis();
  const redisPort4 = await redis4.listen();
  const appPort4 = 3296;
  const base4 = "http://127.0.0.1:" + appPort4;
  const spawnPushServer4 = () => spawn(process.execPath, [path.join(__dirname, "push-server.js")], {
    cwd: ROOT,
    env: Object.assign({}, process.env, pushEnv, {
      PORT: String(appPort4),
      KV_REST_API_URL: "http://127.0.0.1:" + redisPort4,
      KV_REST_API_TOKEN: "test-token",
    }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  const child4 = spawnPushServer4();
  try {
    await waitForServer(child4, base4);
    const future4 = jstDate(Date.now() + 40 * 86400000);
    const seed4 = [
      { no: "1", name: "未振り分け1", deadline: future4, status: "未応募", owner: "" },
      { no: "2", name: "未振り分け2", deadline: future4, status: "未応募", owner: "" },
      { no: "3", name: "担当あり", deadline: future4, status: "未応募", owner: "むぎ" },
      { no: "4", name: "×", deadline: future4, status: "未応募", owner: "", failed: "×" },
    ];
    await callPush(base4, "POST", "/api/items", { items: seed4, mode: "replace" });   // 担当者なしの投入（基準づくり。通知しない）
    const key4 = await callPush(base4, "GET", "/api/push/key");
    assert.strictEqual(key4.json.count, 2, "seed の未振り分けが2件でない: " + JSON.stringify(key4.json));
    assert.strictEqual(key4.json.notified, 2);
    const sub4 = { endpoint: "https://push.example/by-sub", keys: { p256dh: "p256dh-by", auth: "auth-by" }, expirationTime: null };
    const sub4Res = await callPush(base4, "POST", "/api/push/subscribe", { subscription: sub4, count: 2 });
    assert.strictEqual(sub4Res.status, 200, JSON.stringify(sub4Res.json));
    assert.deepStrictEqual(readCapture(), [], "基準づくりで通知が飛んでいる");

    await test("通知 by: buildPayload は by があるときだけ末尾に「 by ○○」を付ける", () => {
      const pushLib = require("../lib/push");
      assert.strictEqual(pushLib.buildPayload(5, 4, { by: "きなこ" }).body, "未振り分けが 5件になりました（+1件） by きなこ");
      assert.strictEqual(pushLib.buildPayload(4, 5, { by: "むぎ" }).body, "未振り分けが 4件になりました（-1件／前回 5件） by むぎ");
      assert.strictEqual(pushLib.buildPayload(0, 2, { by: "ゆず" }).body, "未振り分けは 0件になりました（前回 2件） by ゆず");
      assert.strictEqual(pushLib.buildPayload(5, 4, {}).body, "未振り分けが 5件になりました（+1件）");
      assert.strictEqual(pushLib.buildPayload(5, 4, { by: "サイト" }).body, "未振り分けが 5件になりました（+1件）");
      assert.strictEqual(pushLib.buildPayload(5, 4, { by: "" }).body, "未振り分けが 5件になりました（+1件）");
      assert.strictEqual(pushLib.buildPayload(5, 4, { by: ["きなこ", "ゆず", "きなこ", "サイト"] }).body, "未振り分けが 5件になりました（+1件） by きなこ・ゆず");
      assert.strictEqual(pushLib.buildPayload(5, null, { test: true, by: "きなこ" }).body, "テスト通知です。未振り分けは 5件です。");
      assert.strictEqual(pushLib.joinBy("九・ゆず"), "九・ゆず");
      assert.strictEqual(pushLib.joinBy("サイト"), "");
      assert.strictEqual(pushLib.cleanBy(" むぎ "), "むぎ");
      assert.strictEqual(pushLib.cleanBy("画面"), "");
    });

    await test("通知 by: PATCH の by（きなこ）が本文の末尾に付く", async () => {
      const out = await callPush(base4, "PATCH", "/api/items/1", { owner: "むぎ", by: "きなこ" });
      assert.strictEqual(out.status, 200, JSON.stringify(out.json));
      const cap = readCapture();
      assert.strictEqual(cap.length, 1, "通知が1回だけでない: " + JSON.stringify(cap));
      assert.strictEqual(cap[0].body.body, "未振り分けが 1件になりました（-1件／前回 2件） by きなこ");
      assert.strictEqual(cap[0].body.by, "きなこ");
      const key = await callPush(base4, "GET", "/api/push/key");
      assert.strictEqual(key.json.last_push.by, "きなこ", "last_push に by が残っていない");
    });

    await test("通知 by: サイトや空・by なし（特定不能）は付けない", async () => {
      const n = readCapture().length;
      const out = await callPush(base4, "PATCH", "/api/items/1", { owner: "", by: "サイト" });
      assert.strictEqual(out.status, 200, JSON.stringify(out.json));
      let cap = readCapture();
      assert.strictEqual(cap.length, n + 1, "通知が飛んでいない");
      assert.strictEqual(cap[cap.length - 1].body.body, "未振り分けが 2件になりました（+1件）");
      assert.ok(!("by" in cap[cap.length - 1].body), "サイトなのに by が入っている: " + JSON.stringify(cap[cap.length - 1].body));
      const out2 = await callPush(base4, "PATCH", "/api/items/2", { owner: "むぎ" });
      assert.strictEqual(out2.status, 200, JSON.stringify(out2.json));
      cap = readCapture();
      assert.strictEqual(cap.length, n + 2);
      assert.strictEqual(cap[cap.length - 1].body.body, "未振り分けが 1件になりました（-1件／前回 2件）");
      assert.ok(!("by" in cap[cap.length - 1].body), "by なしなのに by が入っている");
    });

    await test("通知 by: POST単体は body.by（むぎ）、無ければ item.created_by（パッド）／DELETE は by（九）", async () => {
      const a = await callPush(base4, "POST", "/api/items", {
        item: { name: "追加むぎ", deadline: future4, owner: "", status: "未応募" }, by: "むぎ",
      });
      assert.strictEqual(a.status, 201, JSON.stringify(a.json));
      let cap = readCapture();
      assert.strictEqual(cap[cap.length - 1].body.body, "未振り分けが 2件になりました（+1件） by むぎ");
      const b = await callPush(base4, "POST", "/api/items", {
        item: { name: "追加パッド", deadline: future4, owner: "", status: "未応募", created_by: "パッド" },
      });
      assert.strictEqual(b.status, 201, JSON.stringify(b.json));
      cap = readCapture();
      assert.strictEqual(cap[cap.length - 1].body.body, "未振り分けが 3件になりました（+1件） by パッド");
      const d = await callPush(base4, "DELETE", "/api/items/" + b.json.item.no, { by: "九" });
      assert.strictEqual(d.status, 200, JSON.stringify(d.json));
      cap = readCapture();
      assert.strictEqual(cap[cap.length - 1].body.body, "未振り分けが 2件になりました（-1件／前回 3件） by 九");
    });

    await test("通知 by: bulk は複数名を「きなこ・ゆず」にまとめ、同じ名前は繰り返さない", async () => {
      const itemsNow = await callPush(base4, "GET", "/api/items?include_hidden=1");
      const addedNo = (itemsNow.json.items.find((it) => it.name === "追加むぎ") || {}).no;
      assert.ok(addedNo, "追加した案件の No が見つからない");
      // 複数名混在 → 重複除去してまとめる
      const mixed = await callPush(base4, "POST", "/api/items/bulk", {
        updates: [{ no: "1", owner: "むぎ", by: "きなこ" }, { no: addedNo, owner: "むぎ", by: "ゆず" }],
      });
      assert.strictEqual(mixed.status, 200, JSON.stringify(mixed.json));
      let cap = readCapture();
      assert.strictEqual(cap[cap.length - 1].body.body, "未振り分けは 0件になりました（前回 2件） by きなこ・ゆず");
      // 上位の by（むぎ）を1件の一括更新に
      const top = await callPush(base4, "POST", "/api/items/bulk", {
        updates: [{ no: "3", owner: "" }], by: "むぎ",
      });
      assert.strictEqual(top.status, 200, JSON.stringify(top.json));
      cap = readCapture();
      assert.strictEqual(cap[cap.length - 1].body.body, "未振り分けが 1件になりました（+1件） by むぎ");
      // 同じ名前の一括更新（2件とも きなこ）→ 1回だけ
      const same = await callPush(base4, "POST", "/api/items/bulk", {
        updates: [{ no: "3", owner: "むぎ", by: "きなこ" }, { no: "4", owner: "むぎ", failed: "", by: "きなこ" }],
      });
      assert.strictEqual(same.status, 200, JSON.stringify(same.json));
      cap = readCapture();
      assert.strictEqual(cap[cap.length - 1].body.body, "未振り分けは 0件になりました（前回 1件） by きなこ");
      // 増える側の複数名
      const up = await callPush(base4, "POST", "/api/items/bulk", {
        updates: [{ no: "3", owner: "", by: "きなこ" }, { no: "4", owner: "", by: "ゆず" }],
      });
      assert.strictEqual(up.status, 200, JSON.stringify(up.json));
      cap = readCapture();
      assert.strictEqual(cap[cap.length - 1].body.body, "未振り分けが 2件になりました（+2件） by きなこ・ゆず");
    });

    await test("通知 by: まとめて投入は項目の created_by 等を重複なくまとめ、body.by を優先する", async () => {
      const imp = await callPush(base4, "POST", "/api/items", {
        mode: "merge",
        items: [
          { no: "10", name: "九の未振り分け1", deadline: future4, status: "未応募", owner: "", created_by: "九" },
          { no: "11", name: "ゆずの未振り分け", deadline: future4, status: "未応募", owner: "", created_by: "ゆず" },
          { no: "12", name: "九の未振り分け2", deadline: future4, status: "未応募", owner: "", created_by: "九" },
          { no: "13", name: "きなこ登録（サイト更新）", deadline: future4, status: "未応募", owner: "", created_by: "きなこ", updated_by: "サイト" },
        ],
      });
      assert.strictEqual(imp.status, 200, JSON.stringify(imp.json));
      let cap = readCapture();
      assert.strictEqual(cap[cap.length - 1].body.body, "未振り分けが 6件になりました（+4件） by 九・ゆず・きなこ");
      const imp2 = await callPush(base4, "POST", "/api/items", {
        mode: "merge", by: "パッド",
        items: [
          { no: "14", name: "パッド投入", deadline: future4, status: "未応募", owner: "", created_by: "九" },
        ],
      });
      assert.strictEqual(imp2.status, 200, JSON.stringify(imp2.json));
      cap = readCapture();
      assert.strictEqual(cap[cap.length - 1].body.body, "未振り分けが 7件になりました（+1件） by パッド");
    });
  } finally {
    child4.kill();
    await redis4.close();
    resetCapture();
  }

  // ================= evidence 分離・軽量書き込み（2026-12-21: Upstash通信量の抜本削減） =================
  // ・evidence（長文の根拠）を sweep:evidence に分け、一覧の HGETALL では読まない
  // ・PATCH / POST / bulk / merge の内部で不要な全件 HGETALL をしない
  // ・旧形式（sweep:items に evidence が入っている）からのバックフィルが安全に動く
  const redis5 = createFakeRedis();
  const redisPort5 = await redis5.listen();
  const appPort5 = 3294;
  const base5 = "http://127.0.0.1:" + appPort5;
  const makeServer5 = () => spawn(process.execPath, ["server.js"], {
    cwd: ROOT,
    env: Object.assign({}, process.env, {
      PORT: String(appPort5),
      KV_REST_API_URL: "http://127.0.0.1:" + redisPort5,
      KV_REST_API_TOKEN: "test-token",
      SWEEP_PASSCODE: PASS,
      SWEEP_CACHE_GRACE_MS: "1200",
      SWEEP_PURGE_MIN_INTERVAL_MS: "0",
    }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let child5 = makeServer5();
  const rawRedis5 = async (cmd) => {
    const r = await fetch("http://127.0.0.1:" + redisPort5 + "/", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(cmd),
    });
    const j = await r.json();
    return j && Object.prototype.hasOwnProperty.call(j, "result") ? j.result : null;
  };
  const noHgetAll5 = () => redis5.log.filter((c) => c[0] === "HGETALL" && c[1] === "sweep:items");
  const anyHgetAll5 = () => redis5.log.filter((c) => c[0] === "HGETALL");
  try {
    await waitForServer(child5, base5);
    const c5 = makeClient(base5);
    const store5 = require("../lib/store");
    const future5 = jstDate(Date.now() + 40 * 86400000);
    const seed5 = [
      { no: "1", name: "根拠あり1", deadline: future5, status: "未応募", owner: "", evidence: "根拠A：" + "確認済み".repeat(20) },
      { no: "2", name: "根拠あり2", deadline: future5, status: "未応募", owner: "", evidence: "根拠B" },
      { no: "3", name: "根拠あり3", deadline: future5, status: "未応募", owner: "むぎ", evidence: "根拠C" },
      { no: "4", name: "根拠なし4", deadline: future5, status: "未応募", owner: "むぎ", evidence: "" },
      { no: "5", name: "根拠あり5", deadline: future5, status: "未応募", owner: "やらない", evidence: "根拠E" },
    ];
    const imported5 = await c5.post("/api/items", { items: seed5, mode: "replace", by: "test" });

    await test("evidence分離: まとめ投入で evidence は別ハッシュに保存され、sweep:items の値には入らない", async () => {
      assert.strictEqual(imported5.status, 200, JSON.stringify(imported5.json));
      const raw1 = JSON.parse(await rawRedis5(["HGET", "sweep:items", "1"]));
      assert.ok(!Object.prototype.hasOwnProperty.call(raw1, "evidence"), "sweep:items に evidence が残っている");
      assert.strictEqual(raw1.name, "根拠あり1");
      assert.strictEqual(await rawRedis5(["HGET", "sweep:evidence", "1"]), seed5[0].evidence);
      assert.strictEqual(await rawRedis5(["HGET", "sweep:evidence", "2"]), "根拠B");
      assert.strictEqual(await rawRedis5(["HGET", "sweep:evidence", "4"]), null, "空の evidence は保存しない");
      const meta = JSON.parse(await rawRedis5(["GET", "sweep:meta"]));
      assert.strictEqual(meta.max_no, 5, "max_no が入っていない");
      assert.strictEqual(meta.dups_ready, true, "dups_ready が立っていない");
      assert.strictEqual(meta.evidence_split, true);
      const dup = await rawRedis5(["HGET", "sweep:dups", store5.dupHashOf(seed5[0])]);
      assert.strictEqual(dup, "1", "重複索引に入っていない");
    });

    await test("evidence分離: 一覧GETは evidence の中身を返さず、sweep:evidence は HGETALL しない", async () => {
      // 版を1つ進めて、次の一覧で必ず DB から全件読み直す（キャッシュが無い状態と同じ）
      const metaNow = JSON.parse(await rawRedis5(["GET", "sweep:meta"]));
      metaNow.rev = (Number(metaNow.rev) || 0) + 1;
      metaNow.updated_at = new Date().toISOString();
      await rawRedis5(["SET", "sweep:meta", JSON.stringify(metaNow)]);
      redis5.resetLog();
      const fresh = await c5.get("/api/items?include_hidden=1&fresh=1");
      assert.strictEqual(fresh.status, 200);
      assert.strictEqual(fresh.json.count, 5);
      assert.ok(fresh.json.items.every((it) => it.evidence === ""), "一覧に evidence の中身が入っている");
      assert.strictEqual(fresh.json.evidence_included, false);
      assert.ok(!JSON.stringify(fresh.json).includes("根拠A"), "一覧の本文に根拠が入っている");
      assert.strictEqual(noHgetAll5().length, 1, "一覧の全件読みが1回でない: " + noHgetAll5().length);
      assert.ok(!redis5.log.some((c) => c[0] === "HGETALL" && c[1] === "sweep:evidence"), "一覧で evidence ハッシュを読んでいる");
      // 通常の（fresh でない）一覧はキャッシュで HGETALL 0回
      redis5.resetLog();
      const warm = await c5.get("/api/items?include_hidden=1");
      assert.strictEqual(warm.status, 200);
      assert.deepStrictEqual(anyHgetAll5(), [], "2回目の一覧で HGETALL をしている");
    });

    await test("evidence分離: 1件取得 GET /api/items/<no> は evidence を HGET で返す（全件は読まない）", async () => {
      redis5.resetLog();
      const one = await c5.get("/api/items/1");
      assert.strictEqual(one.status, 200);
      assert.strictEqual(one.json.item.evidence, seed5[0].evidence);
      assert.ok(redis5.log.some((c) => c[0] === "HGET" && c[1] === "sweep:evidence" && c[2] === "1"), "evidence を HGET していない");
      assert.deepStrictEqual(anyHgetAll5(), [], "1件取得で HGETALL をしている");
    });

    await test("evidence分離: ?evidence=1 は全件の evidence を付けて返し、ETag も一覧と別になる", async () => {
      const plain = await c5.get("/api/items?include_hidden=1");
      redis5.resetLog();
      const withEv = await c5.get("/api/items?include_hidden=1&evidence=1");
      assert.strictEqual(withEv.status, 200);
      assert.strictEqual(withEv.json.evidence_included, true);
      assert.strictEqual(withEv.json.items.find((it) => it.no === "1").evidence, seed5[0].evidence);
      assert.strictEqual(withEv.json.items.find((it) => it.no === "4").evidence, "");
      assert.notStrictEqual(withEv.json.etag, plain.json.etag, "evidence 付きと無しで ETag が同じ");
      assert.ok(redis5.log.some((c) => c[0] === "HGETALL" && c[1] === "sweep:evidence"), "?evidence=1 で evidence ハッシュを読んでいない");
      assert.deepStrictEqual(noHgetAll5(), [], "?evidence=1 で sweep:items を全件読み直している");
      // 元のキャッシュ（一覧）は evidence で汚れていない
      const after = await c5.get("/api/items?include_hidden=1");
      assert.ok(after.json.items.every((it) => it.evidence === ""), "?evidence=1 のあと一覧に evidence が残った");
      // include_evidence=1 も同じ
      const alias = await c5.get("/api/items?include_hidden=1&include_evidence=1");
      assert.strictEqual(alias.json.items.find((it) => it.no === "2").evidence, "根拠B");
    });

    await test("evidence分離: PATCH で evidence を更新・消去でき、他の項目を変えても保持される", async () => {
      const p1 = await c5.patch("2", { evidence: "新しい根拠", by: "test" });
      assert.strictEqual(p1.status, 200, JSON.stringify(p1.json));
      assert.strictEqual(p1.json.item.evidence, "新しい根拠");
      assert.strictEqual(await rawRedis5(["HGET", "sweep:evidence", "2"]), "新しい根拠");
      const raw2 = JSON.parse(await rawRedis5(["HGET", "sweep:items", "2"]));
      assert.ok(!Object.prototype.hasOwnProperty.call(raw2, "evidence"), "PATCH 後も sweep:items に evidence が入っている");
      // ほかの項目（owner）だけ変えても evidence は残る
      const p2 = await c5.patch("2", { owner: "むぎ", by: "test" });
      assert.strictEqual(p2.status, 200);
      assert.strictEqual(p2.json.item.evidence, "新しい根拠", "owner 変更で evidence が消えた");
      assert.strictEqual(await rawRedis5(["HGET", "sweep:evidence", "2"]), "新しい根拠");
      // 空にすると evidence ハッシュから消える
      const p3 = await c5.patch("2", { evidence: "", by: "test" });
      assert.strictEqual(p3.status, 200);
      assert.strictEqual(p3.json.item.evidence, "");
      assert.strictEqual(await rawRedis5(["HGET", "sweep:evidence", "2"]), null);
    });

    await test("evidence分離: 単体追加（POST）で evidence を分けて保存し、応答には返す／重複も従来どおり409", async () => {
      redis5.resetLog();
      const made = await c5.post("/api/items", {
        item: { no: "10", name: "追加案件", url: "https://example.com/add", deadline: future5, evidence: "追加の根拠", owner: "", status: "未応募" },
        by: "test",
      });
      assert.strictEqual(made.status, 201, JSON.stringify(made.json));
      assert.strictEqual(made.json.item.evidence, "追加の根拠");
      const raw10 = JSON.parse(await rawRedis5(["HGET", "sweep:items", "10"]));
      assert.ok(!Object.prototype.hasOwnProperty.call(raw10, "evidence"), "追加で sweep:items に evidence が入った");
      assert.strictEqual(await rawRedis5(["HGET", "sweep:evidence", "10"]), "追加の根拠");
      const dup = await c5.post("/api/items", {
        item: { name: "追加案件", url: "https://example.com/add", deadline: future5 },
        by: "test",
      });
      assert.strictEqual(dup.status, 409);
      assert.strictEqual(dup.json.error, "duplicate");
      assert.strictEqual(dup.json.no, "10");
      const dupNo = await c5.post("/api/items", { item: { no: "10", name: "別案件", deadline: future5 } });
      assert.strictEqual(dupNo.status, 409);
      assert.strictEqual(dupNo.json.error, "duplicate_no");
      assert.deepStrictEqual(anyHgetAll5(), [], "追加・重複判定で HGETALL をしている");
    });

    await test("evidence分離: 一括更新（bulk）で evidence を分けて保存・消去し、全件は読まない", async () => {
      redis5.resetLog();
      const out = await c5.post("/api/items/bulk", {
        updates: [{ no: "3", evidence: "一括の根拠" }, { no: "1", evidence: "" }],
        by: "test",
      });
      assert.strictEqual(out.status, 200, JSON.stringify(out.json));
      assert.strictEqual(out.json.updated, 2);
      const r3 = out.json.items.find((it) => it.no === "3");
      const r1 = out.json.items.find((it) => it.no === "1");
      assert.strictEqual(r3.evidence, "一括の根拠");
      assert.strictEqual(r1.evidence, "");
      assert.strictEqual(await rawRedis5(["HGET", "sweep:evidence", "3"]), "一括の根拠");
      assert.strictEqual(await rawRedis5(["HGET", "sweep:evidence", "1"]), null);
      const raw3 = JSON.parse(await rawRedis5(["HGET", "sweep:items", "3"]));
      assert.ok(!Object.prototype.hasOwnProperty.call(raw3, "evidence"));
      assert.deepStrictEqual(anyHgetAll5(), [], "bulk で HGETALL を読んでいる");
    });

    await test("evidence分離: 削除・締切切れ削除で evidence も消える", async () => {
      const del = await c5.del("10");
      assert.strictEqual(del.status, 200, JSON.stringify(del.json));
      assert.strictEqual(del.json.deleted.evidence, "追加の根拠", "削除応答に evidence が無い");
      assert.strictEqual(await rawRedis5(["HGET", "sweep:evidence", "10"]), null, "削除で evidence が残った");
      const past = jstDateTime(Date.now() - 3 * 3600 * 1000);
      const added = await c5.post("/api/items", {
        item: { no: "11", name: "期限切れ根拠", deadline: past, evidence: "期限切れの根拠", owner: "", status: "未応募" },
      });
      assert.strictEqual(added.status, 201, JSON.stringify(added.json));
      const list = await c5.get("/api/items?include_hidden=1");
      assert.ok(list.json.purged.items.some((p) => p.no === "11"), "期限切れが消えていない");
      assert.strictEqual(await rawRedis5(["HGET", "sweep:evidence", "11"]), null, "期限切れ削除で evidence が残った");
    });

    await test("evidence分離: 旧形式（sweep:items に evidence）でも一覧は出さず、1件取得・PATCH で失われない", async () => {
      const legacy = {
        no: "20", name: "旧形式案件", sponsor: "", prize: "", deadline: future5, decision: "",
        category: "", agent_can: "", user_must: "", status: "未応募", url: "",
        evidence: "旧形式の根拠", owner: "", mugi: "", kinako: "", pad: "", daily: "", failed: "", failed_reason: "",
        created_at: "2026-12-01T00:00:00.000Z", updated_at: "2026-12-01T00:00:00.000Z",
      };
      await fetch("http://127.0.0.1:" + redisPort5 + "/pipeline", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify([
          ["HSET", "sweep:items", "20", JSON.stringify(legacy)],
          ["DEL", "sweep:evidence"],
          ["HSET", "sweep:evidence", "1", seed5[0].evidence],
          ["SET", "sweep:meta", JSON.stringify({ updated_at: new Date().toISOString(), rev: 777001, max_no: 20, dups_ready: true, evidence_split: true })],
        ]),
      });
      const list = await c5.get("/api/items?include_hidden=1&fresh=1");
      assert.strictEqual(list.json.items.find((it) => it.no === "20").evidence, "", "旧形式の evidence が一覧に出た");
      const one = await c5.get("/api/items/20");
      assert.strictEqual(one.status, 200);
      assert.strictEqual(one.json.item.evidence, "旧形式の根拠", "旧形式の evidence が1件取得で読めない");
      const patched = await c5.patch("20", { owner: "むぎ", by: "test" });
      assert.strictEqual(patched.status, 200, JSON.stringify(patched.json));
      assert.strictEqual(patched.json.item.evidence, "旧形式の根拠", "PATCH で旧形式の evidence が消えた");
      const raw20 = JSON.parse(await rawRedis5(["HGET", "sweep:items", "20"]));
      assert.ok(!Object.prototype.hasOwnProperty.call(raw20, "evidence"), "PATCH 後も旧形式の evidence が残っている");
      assert.strictEqual(await rawRedis5(["HGET", "sweep:evidence", "20"]), "旧形式の根拠", "PATCH で evidence が分離されなかった");
    });

    await test("バックフィル: /api/maintenance/evidence で旧形式の evidence を分離でき、繰り返しても壊れない", async () => {
      const legacy2 = [
        { no: "30", name: "旧形式30", deadline: future5, status: "未応募", owner: "", evidence: "旧30の根拠", url: "https://example.com/30" },
        { no: "31", name: "旧形式31", deadline: future5, status: "未応募", owner: "", evidence: "旧31の根拠", url: "https://example.com/31" },
        { no: "32", name: "旧形式32", deadline: future5, status: "未応募", owner: "", evidence: "", url: "https://example.com/32" },
      ];
      for (const it of legacy2) {
        const full = Object.assign({ sponsor: "", prize: "", decision: "", category: "", agent_can: "", user_must: "", mugi: "", kinako: "", pad: "", daily: "", failed: "", failed_reason: "", created_at: "2026-12-01T00:00:00.000Z", updated_at: "2026-12-01T00:00:00.000Z" }, it);
        await rawRedis5(["HSET", "sweep:items", it.no, JSON.stringify(full)]);
      }
      await rawRedis5(["SET", "sweep:meta", JSON.stringify({ updated_at: new Date().toISOString(), rev: 777002, max_no: 20, dups_ready: false, evidence_split: false })]);
      // 合言葉なしは 401
      const noPass = await fetch(base5 + "/api/maintenance/evidence", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      assert.strictEqual(noPass.status, 401);
      // cursor を進めながら最後まで（count=1 で複数回に分ける）
      let cur = "0";
      let maxNoArg = 0;
      let rounds = 0;
      let migratedTotal = 0;
      let done = false;
      while (!done && rounds < 200) {
        const step = await c5.post("/api/maintenance/evidence", { cursor: cur, max_no: maxNoArg, count: 1 });
        assert.strictEqual(step.status, 200, JSON.stringify(step.json));
        rounds += 1;
        migratedTotal += step.json.migrated;
        maxNoArg = step.json.max_no;
        cur = step.json.cursor;
        done = step.json.done;
      }
      assert.strictEqual(done, true, "バックフィルが終わらない");
      assert.ok(rounds > 1, "複数回に分かれていない");
      assert.ok(migratedTotal >= 2, "旧形式が移行されていない: " + migratedTotal);
      for (const it of legacy2) {
        const raw = JSON.parse(await rawRedis5(["HGET", "sweep:items", it.no]));
        assert.ok(!Object.prototype.hasOwnProperty.call(raw, "evidence"), "No." + it.no + " に evidence が残っている");
        if (it.evidence) assert.strictEqual(await rawRedis5(["HGET", "sweep:evidence", it.no]), it.evidence);
        assert.strictEqual(await rawRedis5(["HGET", "sweep:dups", store5.dupHashOf(it)]), it.no, "重複索引に無い: " + it.no);
      }
      const meta = JSON.parse(await rawRedis5(["GET", "sweep:meta"]));
      assert.strictEqual(meta.max_no, 32);
      assert.strictEqual(meta.dups_ready, true);
      assert.strictEqual(meta.evidence_split, true);
      // もう一度最初から流しても何も起きない（移行0件・データは同じ）
      const again = await c5.post("/api/maintenance/evidence", { cursor: "0", max_no: meta.max_no, count: 500 });
      let d2 = again.json;
      let guard = 0;
      let mig2 = d2.migrated;
      while (!d2.done && guard < 100) {
        d2 = (await c5.post("/api/maintenance/evidence", { cursor: d2.cursor, max_no: d2.max_no, count: 500 })).json;
        mig2 += d2.migrated;
        guard += 1;
      }
      assert.strictEqual(d2.done, true);
      assert.strictEqual(mig2, 0, "再実行でまた移行された（冪等でない）");
      const withEv = await c5.get("/api/items?include_hidden=1&evidence=1&fresh=1");
      assert.strictEqual(withEv.json.items.find((it) => it.no === "30").evidence, "旧30の根拠");
    });

  } finally {
    child5.kill();
    await new Promise((r) => child5.once("exit", r));
  }

  // キャッシュが空のインスタンス（サーバー起動直後）でも、軽い操作で全件 HGETALL を出さないことを確かめる。
  child5 = makeServer5();
  try {
    await waitForServer(child5, base5);
    const c5 = makeClient(base5);
    const todayDay5 = require("../lib/store").jstDay(Date.now());
    // カウンターと今日の応募数の記録を、サーバーに触らず直接用意する
    // （POST /api/counter の初回は未設定の初期候補で全件を読む経路なので、ここでは使わない）
    await rawRedis5(["SET", "sweep:counter", JSON.stringify({
      count: 1000, updated_at: new Date().toISOString(), updated_by: "test", note: "テスト", history: [],
    })]);
    await rawRedis5(["HSET", "sweep:applied_days", todayDay5, "3"]);

    await test("冷えたインスタンス: GET /api/counter は全件 HGETALL をせず、最新のカウンターを返す", async () => {
      redis5.resetLog();
      const out = await c5.get("/api/counter");
      assert.strictEqual(out.status, 200, JSON.stringify(out.json));
      assert.strictEqual(out.json.count, 1000);
      assert.strictEqual(out.json.initialized, true);
      assert.deepStrictEqual(anyHgetAll5(), [], "counter で HGETALL をしている: " + JSON.stringify(redis5.log.map((c) => c.slice(0, 3))));
      assert.ok(redis5.log.some((c) => c[0] === "HGET" && c[1] === "sweep:applied_days"), "今日の応募数の記録を読んでいない");
    });

    await test("冷えたインスタンス: GET /api/push/key は全件 HGETALL をしない", async () => {
      redis5.resetLog();
      const out = await c5.get("/api/push/key");
      assert.strictEqual(out.status, 200, JSON.stringify(out.json));
      assert.deepStrictEqual(anyHgetAll5(), [], "push/key で HGETALL をしている");
    });

    await test("冷えたインスタンス: GET /api/items/<no> は1件だけ読み、evidence も返す", async () => {
      redis5.resetLog();
      const out = await c5.get("/api/items/30");
      assert.strictEqual(out.status, 200, JSON.stringify(out.json));
      assert.strictEqual(out.json.item.evidence, "旧30の根拠");
      assert.deepStrictEqual(anyHgetAll5(), [], "1件取得で HGETALL をしている");
    });

    await test("冷えたインスタンス: PATCH（応募済への変更）で全件 HGETALL をせず、今日の応募数が増える", async () => {
      const before = await c5.get("/api/counter");
      assert.strictEqual(before.json.today.count, 3);
      redis5.resetLog();
      const no = "30";
      const out = await c5.patch(no, { status: "応募済（" + todayDay5.replace(/-/g, "/") + " テスト）", evidence: "PATCH後", by: "test" });
      assert.strictEqual(out.status, 200, JSON.stringify(out.json));
      assert.deepStrictEqual(anyHgetAll5(), [], "PATCH で HGETALL をしている: " + JSON.stringify(redis5.log.map((c) => c.slice(0, 3))));
      assert.ok(redis5.log.some((c) => c[0] === "HINCRBY" && c[1] === "sweep:applied_days"), "今日の応募数を加算していない");
      const after = await c5.get("/api/counter");
      assert.strictEqual(after.json.today.count, 4, "今日の応募数が増えていない");
      // 未振り分けのまま（owner 空）なので件数は変わらない。owner を変えても HGETALL しない
      redis5.resetLog();
      const own = await c5.patch(no, { owner: "むぎ", by: "test" });
      assert.strictEqual(own.status, 200);
      assert.deepStrictEqual(anyHgetAll5(), [], "owner の PATCH で HGETALL をしている");
    });

    await test("冷えたインスタンス: bulk 更新で全件 HGETALL をしない", async () => {
      redis5.resetLog();
      const out = await c5.post("/api/items/bulk", {
        updates: [{ no: "31", owner: "きなこ" }, { no: "32", owner: "パッド", evidence: "一括の根拠32" }],
        by: "test",
      });
      assert.strictEqual(out.status, 200, JSON.stringify(out.json));
      assert.strictEqual(out.json.updated, 2);
      assert.strictEqual(out.json.items.find((it) => it.no === "32").evidence, "一括の根拠32");
      assert.deepStrictEqual(anyHgetAll5(), [], "bulk で HGETALL をしている");
    });

    await test("冷えたインスタンス: 単体追加（自動採番）と重複判定で全件 HGETALL をしない", async () => {
      redis5.resetLog();
      const made = await c5.post("/api/items", {
        item: { name: "冷えた追加", url: "https://example.com/cold", deadline: future5s(), evidence: "冷えた根拠", owner: "", status: "未応募" },
        by: "test",
      });
      assert.strictEqual(made.status, 201, JSON.stringify(made.json));
      assert.strictEqual(made.json.item.no, "33", "自動採番が max_no+1 になっていない");
      assert.strictEqual(made.json.item.evidence, "冷えた根拠");
      assert.deepStrictEqual(anyHgetAll5(), [], "追加で HGETALL をしている");
      assert.strictEqual(await rawRedis5(["HGET", "sweep:evidence", "33"]), "冷えた根拠");
      redis5.resetLog();
      const dup = await c5.post("/api/items", { item: { name: "冷えた追加", url: "https://example.com/cold", deadline: future5s() } });
      assert.strictEqual(dup.status, 409);
      assert.strictEqual(dup.json.no, "33");
      assert.deepStrictEqual(anyHgetAll5(), [], "重複判定で HGETALL をしている");
    });

    await test("冷えたインスタンス: まとめ投入（merge）で全件 HGETALL や全件の書き直しをしない", async () => {
      redis5.resetLog();
      const out = await c5.post("/api/items", {
        mode: "merge",
        by: "test",
        items: [
          { no: "34", name: "merge34", deadline: future5s(), owner: "", status: "未応募", evidence: "merge根拠34" },
          { no: "35", name: "merge35", deadline: future5s(), owner: "", status: "未応募", evidence: "" },
        ],
      });
      assert.strictEqual(out.status, 200, JSON.stringify(out.json));
      assert.strictEqual(out.json.imported, 2);
      assert.ok(out.json.count >= 8, "count が全件数でない: " + out.json.count);
      assert.deepStrictEqual(anyHgetAll5(), [], "merge で HGETALL をしている");
      const hsetItems = redis5.log.filter((c) => c[0] === "HSET" && c[1] === "sweep:items");
      const writtenFields = hsetItems.reduce((a, c) => a + (c.length - 2) / 2, 0);
      assert.strictEqual(writtenFields, 2, "merge で入ってきた2件以外も書き直している（" + writtenFields + "件）");
      assert.strictEqual(await rawRedis5(["HGET", "sweep:evidence", "34"]), "merge根拠34");
      assert.strictEqual(await rawRedis5(["HGET", "sweep:evidence", "35"]), null);
    });

    await test("冷えたインスタンス: 一覧GETは sweep:items だけを読み、レスポンスは evidence なしで小さくなる", async () => {
      redis5.resetLog();
      const res = await fetch(base5 + "/api/items?include_hidden=1", { headers: { "x-chat-passcode": PASS } });
      const text = await res.text();
      assert.strictEqual(res.status, 200);
      const json = JSON.parse(text);
      assert.strictEqual(noHgetAll5().length, 1, "全件読みが1回でない");
      assert.ok(!redis5.log.some((c) => c[0] === "HGETALL" && c[1] === "sweep:evidence"), "一覧で evidence ハッシュを読んでいる");
      const resEv = await fetch(base5 + "/api/items?include_hidden=1&evidence=1", { headers: { "x-chat-passcode": PASS } });
      const textEv = await resEv.text();
      assert.ok(textEv.length > text.length, "evidence 付きのほうが大きくない");
      assert.ok(!JSON.stringify(json).includes("旧31の根拠"), "一覧に根拠の中身が入っている");
      assert.ok(textEv.includes("旧31の根拠"), "evidence=1 に根拠が入っていない");
    });
  } finally {
    child5.kill();
    await redis5.close();
  }

  function future5s() { return jstDate(Date.now() + 40 * 86400000); }

  // ================= PWA（manifest・アイコン・Service Worker・画面の設定UI） =================
  await test("PWA: manifest.json とアイコン（192/512・apple-touch-icon 180）が揃っている", () => {
    const manifestPath = path.join(ROOT, "public", "manifest.json");
    assert.ok(fs.existsSync(manifestPath), "public/manifest.json が無い");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    assert.strictEqual(manifest.display, "standalone");
    assert.strictEqual(manifest.start_url, "/");
    assert.strictEqual(manifest.scope, "/");
    const pngSize = (file) => {
      const b = fs.readFileSync(file);
      assert.strictEqual(b.slice(1, 4).toString("ascii"), "PNG", file + " が PNG でない");
      return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
    };
    const icons = Array.isArray(manifest.icons) ? manifest.icons : [];
    const bySize = {};
    for (const ic of icons) {
      assert.strictEqual(ic.type, "image/png");
      const file = path.join(ROOT, "public", String(ic.src).replace(/^\//, ""));
      assert.ok(fs.existsSync(file), "アイコンが無い: " + ic.src);
      const m = /^(\d+)x(\d+)$/.exec(ic.sizes);
      assert.ok(m, "sizes の書き方が違う: " + ic.sizes);
      const size = pngSize(file);
      assert.deepStrictEqual(size, { w: Number(m[1]), h: Number(m[2]) }, ic.src + " の実寸が sizes と違う");
      bySize[ic.sizes] = ic;
    }
    assert.ok(bySize["192x192"], "192x192 のアイコンが無い");
    assert.ok(bySize["512x512"], "512x512 のアイコンが無い");
    assert.ok(icons.some((ic) => ic.purpose === "maskable"), "maskable アイコンが無い");
    const apple = path.join(ROOT, "public", "apple-touch-icon.png");
    assert.ok(fs.existsSync(apple), "public/apple-touch-icon.png が無い");
    assert.deepStrictEqual(pngSize(apple), { w: 180, h: 180 }, "apple-touch-icon が 180x180 でない");
  });

  await test("PWA: index.html が manifest・apple-touch-icon・ホーム画面用メタを読み込む", () => {
    for (const s of [
      '<link rel="manifest" href="/manifest.json">',
      '<link rel="apple-touch-icon"',
      'name="apple-mobile-web-app-capable" content="yes"',
      'name="apple-mobile-web-app-title" content="懸賞リスト"',
    ]) {
      assert.ok(htmlPush.includes(s), "head に " + s + " が無い");
    }
  });

  await test("PWA: sw.js は /sw.js（スコープ /）で、push で setAppBadge/clearAppBadge と showNotification を実行する", () => {
    const swPath = path.join(ROOT, "public", "sw.js");
    assert.ok(fs.existsSync(swPath), "public/sw.js が無い（/sw.js で配信されない）");
    const sw = fs.readFileSync(swPath, "utf8");
    for (const s of [
      'addEventListener(\'push\'',
      "self.navigator.setAppBadge",
      "self.navigator.clearAppBadge",
      "self.registration.showNotification",
      "addEventListener('notificationclick'",
    ]) {
      assert.ok(sw.includes(s), "sw.js に " + s + " が無い");
    }
    // push ハンドラの中でバッジ更新→showNotification の順に呼ぶ
    const pushAt = sw.indexOf("addEventListener('push'");
    const badgeAt = sw.indexOf("applyBadge(count)", pushAt);
    const showAt = sw.indexOf("showNotification(title, options)", pushAt);
    assert.ok(pushAt >= 0 && badgeAt > pushAt && showAt > badgeAt, "push でバッジ更新のあと通知していない");
    const vercel = JSON.parse(fs.readFileSync(path.join(ROOT, "vercel.json"), "utf8"));
    const swHeader = (vercel.headers || []).find((h) => h.source === "/sw.js");
    assert.ok(swHeader, "vercel.json に /sw.js のヘッダーが無い");
    assert.ok(swHeader.headers.some((h) => h.key === "Service-Worker-Allowed" && h.value === "/"), "Service-Worker-Allowed: / が無い");
    assert.ok(swHeader.headers.some((h) => h.key === "Cache-Control" && /no-cache/.test(h.value)), "sw.js がキャッシュされうる");
  });

  await test("画面: 「🔔 通知・バッジ設定」ボタンと有効化の流れ（許可→購読→保存）がある", () => {
    for (const s of [
      'id="pushOpen"',
      "🔔 通知・バッジ設定",
      'id="pushEnable"',
      'id="pushTest"',
      'id="pushDisable"',
      'navigator.serviceWorker.register("/sw.js", { scope: "/" })',
      "await Notification.requestPermission()",
      "reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToU8(keyOut.publicKey) })",
      "reqAt(PUSH_API, \"GET\", \"/key\"",
      "reqAt(PUSH_API, \"POST\", \"/subscribe\"",
      "reqAt(PUSH_API, \"POST\", \"/test\"",
      "reqAt(PUSH_API, \"DELETE\", \"/subscribe\"",
      'opt.headers["x-sweep-app"] = "1"',
      "syncAppBadge(c.unassigned);",
      "navigator.setAppBadge(v)",
      "navigator.clearAppBadge()",
    ]) {
      assert.ok(htmlPush.includes(s), "画面に " + s + " が無い");
    }
  });

  await test("画面: 通知・バッジ設定ボタンはヘッダーではなくページ最下部のフッターにあり、高さ40px以上", () => {
    const headerStart = htmlPush.indexOf("<header>");
    const headerEnd = htmlPush.indexOf("</header>");
    assert.ok(headerStart >= 0 && headerEnd > headerStart, "<header> が見つからない");
    const headerHtml = htmlPush.slice(headerStart, headerEnd);
    assert.ok(!headerHtml.includes('id="pushOpen"'), "通知・バッジ設定ボタンがまだヘッダーにある");
    assert.ok(!headerHtml.includes("通知・バッジ設定"), "ヘッダーに通知設定の文言が残っている");
    const footerStart = htmlPush.indexOf("<footer>");
    const footerEnd = htmlPush.indexOf("</footer>");
    assert.ok(footerStart >= 0 && footerEnd > footerStart, "<footer> が見つからない");
    const footerHtml = htmlPush.slice(footerStart, footerEnd);
    assert.ok(footerHtml.includes('id="pushOpen"'), "通知・バッジ設定ボタンがフッターに無い");
    assert.ok(footerHtml.includes("🔔 通知・バッジ設定"), "ボタンのラベルが変わっている");
    // 一覧（main）より後＝コンテンツをすべてスクロールした最下部にある
    const mainEnd = htmlPush.indexOf("</main>");
    assert.ok(mainEnd >= 0 && htmlPush.indexOf('id="pushOpen"') > mainEnd, "ボタンが一覧より前にある");
    // ボタンの高さは40px以上（min-height）
    const m = /\.pushbtn\{[^}]*min-height:\s*(\d+)px/.exec(htmlPush);
    assert.ok(m, ".pushbtn の min-height が見つからない");
    assert.ok(Number(m[1]) >= 40, "通知・バッジ設定ボタンの高さが40px未満: " + m[1]);
    // 控えめな見た目（背景を塗らず、文字色は控えめ）
    const rule = /\.pushbtn\{[^}]*\}/.exec(htmlPush);
    assert.ok(rule && /background:transparent/.test(rule[0]) && /color:var\(--muted\)/.test(rule[0]), "ボタンが控えめな見た目になっていない: " + (rule && rule[0]));
  });

  await test("画面（実実行）：syncAppBadge は未振り分け件数を setAppBadge、0件なら clearAppBadge で消す", () => {
    const start = htmlPush.indexOf("function syncAppBadge(n){");
    assert.ok(start >= 0, "syncAppBadge が無い");
    let depth = 0;
    let end = start;
    for (let i = htmlPush.indexOf("{", start); i < htmlPush.length; i += 1) {
      if (htmlPush[i] === "{") depth += 1;
      else if (htmlPush[i] === "}") { depth -= 1; if (depth === 0) { end = i + 1; break; } }
    }
    const calls = [];
    const sandbox = {
      navigator: {
        setAppBadge: (n) => { calls.push(["set", n]); return Promise.resolve(); },
        clearAppBadge: () => { calls.push(["clear"]); return Promise.resolve(); },
      },
      document: { getElementById: () => null },
    };
    vm.createContext(sandbox);
    vm.runInContext(htmlPush.slice(start, end) + "\nthis.syncAppBadge = syncAppBadge;", sandbox);
    sandbox.syncAppBadge(5);
    sandbox.syncAppBadge(0);
    sandbox.syncAppBadge(12);
    assert.deepStrictEqual(calls, [["set", 5], ["clear"], ["set", 12]]);
  });

  // ================= 画面ロジック（優先順位・人別フィルター） =================
  const now = new Date(2026, 10, 19, 12, 0, 0); // 2026-11-19 12:00
  const baseItem = { no: "1", name: "x", deadline: "2026/12/09 17:00", status: "未応募", owner: "むぎ", daily: "", failed: "" };

  await test("優先順位: やらない ＞ × ＞ 毎日応募", () => {
    const it = Object.assign({}, baseItem, { owner: "やらない", failed: "×", daily: "○" });
    assert.strictEqual(logic.tabOf(it, now), "skip");
  });

  await test("優先順位: × ＞ 毎日応募（×にした時点で毎日応募から×へ移る）", () => {
    const it = Object.assign({}, baseItem, { failed: "×", daily: "○", owner: "きなこ" });
    assert.strictEqual(logic.tabOf(it, now), "failed");
  });

  await test("毎日応募: daily=○ かつ締切当日まで", () => {
    assert.strictEqual(logic.tabOf(Object.assign({}, baseItem, { daily: "○" }), now), "daily");
    const today = Object.assign({}, baseItem, { daily: "○", deadline: "2026/11/19 23:59" });
    assert.strictEqual(logic.tabOf(today, now), "daily");
  });

  await test("毎日応募: 締切を過ぎたら毎日応募から外れる（未振り分けへ）", () => {
    const expired = Object.assign({}, baseItem, { daily: "○", deadline: "2026/11/18 23:59", owner: "未振り分け" });
    assert.strictEqual(logic.tabOf(expired, now), "unassigned");
  });

  await test("未振り分け／応募済み／振り分け済み", () => {
    assert.strictEqual(logic.tabOf(Object.assign({}, baseItem, { owner: "未振り分け" }), now), "unassigned");
    assert.strictEqual(logic.tabOf(Object.assign({}, baseItem, { owner: "むぎ", status: "応募済（2026/11/11 むぎ代行）" }), now), "done");
    assert.strictEqual(logic.tabOf(Object.assign({}, baseItem, { owner: "むぎ", status: "未応募" }), now), "assigned");
  });

  await test("人別フィルター: 全員／本人／むぎ／きなこ／パッド", () => {
    const list = [
      Object.assign({}, baseItem, { no: "1", owner: "本人" }),
      Object.assign({}, baseItem, { no: "2", owner: "むぎ" }),
      Object.assign({}, baseItem, { no: "3", owner: "きなこ" }),
      Object.assign({}, baseItem, { no: "4", owner: "未振り分け" }),
      Object.assign({}, baseItem, { no: "5", owner: "パッド", pad: "1" }),
    ];
    assert.deepStrictEqual(logic.OWNER_FILTERS, ["全員", "本人", "むぎ", "きなこ", "パッド"]);
    assert.strictEqual(logic.filterByOwner(list, "全員").length, 5);
    assert.deepStrictEqual(logic.filterByOwner(list, "むぎ").map((it) => it.no), ["2"]);
    assert.deepStrictEqual(logic.filterByOwner(list, "本人").map((it) => it.no), ["1"]);
    assert.deepStrictEqual(logic.filterByOwner(list, "きなこ").map((it) => it.no), ["3"]);
    assert.deepStrictEqual(logic.filterByOwner(list, "パッド").map((it) => it.no), ["5"]);
  });

  await test("担当パッドの案件は「振り分け済み」に入り、人別フィルターの件数になる", () => {
    const list = [
      Object.assign({}, baseItem, { no: "1", owner: "パッド", pad: "1" }),
      Object.assign({}, baseItem, { no: "2", owner: "パッド", pad: "2" }),
      Object.assign({}, baseItem, { no: "3", owner: "むぎ" }),
      Object.assign({}, baseItem, { no: "4", owner: "パッド", failed: "×" }),
      Object.assign({}, baseItem, { no: "5", owner: "パッド", status: "応募済（2026/11/20 パッド代行）" }),
    ];
    assert.strictEqual(logic.tabOf(list[0], now), "assigned");
    assert.strictEqual(logic.tabOf(list[3], now), "failed");
    assert.strictEqual(logic.tabOf(list[4], now), "done");
    const assigned = list.filter((it) => logic.tabOf(it, now) === "assigned");
    assert.strictEqual(logic.filterByOwner(assigned, "パッド").length, 2);
    const failed = list.filter((it) => logic.tabOf(it, now) === "failed");
    assert.strictEqual(logic.filterByOwner(failed, "パッド").length, 1);
  });

  await test("フィルターの選択肢: 毎日応募は未振り分けも選べる（他のタブは従来どおり）", () => {
    assert.deepStrictEqual(logic.DAILY_FILTERS, ["全員", "未振り分け", "本人", "むぎ", "きなこ", "パッド"]);
    assert.deepStrictEqual(logic.filtersForTab("daily"), ["全員", "未振り分け", "本人", "むぎ", "きなこ", "パッド"]);
    assert.deepStrictEqual(logic.filtersForTab("assigned"), ["全員", "本人", "むぎ", "きなこ", "パッド"]);
    assert.deepStrictEqual(logic.filtersForTab("failed"), ["全員", "本人", "むぎ", "きなこ", "パッド"]);
    for (const tab of ["unassigned", "done", "skip"]) {
      assert.deepStrictEqual(logic.filtersForTab(tab), [], tab + " にフィルターを出している");
    }
    // 返した配列を書き換えても元の定義は壊れない
    logic.filtersForTab("daily").push("x");
    assert.deepStrictEqual(logic.filtersForTab("daily"), logic.DAILY_FILTERS);
  });

  await test("人別フィルター: 「未振り分け」は担当が空・未振り分け・未定・保留をまとめて返す", () => {
    const list = [
      Object.assign({}, baseItem, { no: "1", owner: "" }),
      Object.assign({}, baseItem, { no: "2", owner: "未振り分け" }),
      Object.assign({}, baseItem, { no: "3", owner: "未定" }),
      Object.assign({}, baseItem, { no: "4", owner: "保留" }),
      Object.assign({}, baseItem, { no: "5", owner: "むぎ" }),
      Object.assign({}, baseItem, { no: "6", owner: "やらない" }),
    ];
    assert.deepStrictEqual(logic.filterByOwner(list, "未振り分け").map((it) => it.no), ["1", "2", "3", "4"]);
    assert.deepStrictEqual(logic.filterByOwner(list, "むぎ").map((it) => it.no), ["5"]);
    assert.strictEqual(logic.filterByOwner(list, "全員").length, 6);
  });

  await test("毎日応募タブ: 未振り分け／むぎ／きなこ／パッドで絞れ、件数も人別に出る", () => {
    const list = [
      Object.assign({}, baseItem, { no: "1", owner: "未振り分け", daily: "○" }),
      Object.assign({}, baseItem, { no: "2", owner: "", daily: "○" }),
      Object.assign({}, baseItem, { no: "3", owner: "むぎ", daily: "○" }),
      Object.assign({}, baseItem, { no: "4", owner: "きなこ", daily: "○" }),
      Object.assign({}, baseItem, { no: "5", owner: "パッド", pad: "1", daily: "○" }),
      Object.assign({}, baseItem, { no: "6", owner: "本人", daily: "○" }),
      Object.assign({}, baseItem, { no: "7", owner: "むぎ", daily: "" , status: "応募済（2026/11/19 むぎ代行）" }),   // 毎日応募ではない
    ];
    const daily = list.filter((it) => logic.tabOf(it, now) === "daily");
    assert.deepStrictEqual(daily.map((it) => it.no), ["1", "2", "3", "4", "5", "6"], "毎日応募の振り分けが想定と違う");
    assert.strictEqual(logic.filterByOwner(daily, "全員").length, 6);
    assert.deepStrictEqual(logic.filterByOwner(daily, "未振り分け").map((it) => it.no), ["1", "2"]);
    assert.deepStrictEqual(logic.filterByOwner(daily, "むぎ").map((it) => it.no), ["3"]);
    assert.deepStrictEqual(logic.filterByOwner(daily, "きなこ").map((it) => it.no), ["4"]);
    assert.deepStrictEqual(logic.filterByOwner(daily, "パッド").map((it) => it.no), ["5"]);
    assert.deepStrictEqual(logic.filterByOwner(daily, "本人").map((it) => it.no), ["6"]);
    // 絞ったあとも並びは締切が近い順のまま
    const sorted = logic.sortForTab(logic.filterByOwner(daily, "未振り分け"), "daily");
    assert.deepStrictEqual(sorted.map((it) => it.no), ["1", "2"]);
  });

  await test("並び順: 締切が近い順・期限切れは末尾", () => {
    const list = logic.decorate([
      Object.assign({}, baseItem, { no: "a", deadline: "2026/12/09 17:00" }),
      Object.assign({}, baseItem, { no: "b", deadline: "2026/11/20 23:59" }),
      Object.assign({}, baseItem, { no: "c", deadline: "2026/11/10 23:59" }),
      Object.assign({}, baseItem, { no: "d", deadline: "2026/11/25 23:59" }),
    ], now);
    assert.deepStrictEqual(logic.sortForList(list).map((it) => it.no), ["b", "d", "a", "c"]);
  });

  // 画面HTMLの構造（タブ・フィルター・ボタンの取りこぼし防止）
  const html = fs.readFileSync(path.join(ROOT, "public", "index.html"), "utf8");

  // ================= 未振り分けの並び順（締切が近い順） =================
  await test("未振り分け: 締切が近い順（昇順）・読めない締切は末尾", () => {
    const list = logic.decorate([
      Object.assign({}, baseItem, { no: "31", deadline: "2026/12/09 17:00" }),
      Object.assign({}, baseItem, { no: "32", deadline: "随時" }),
      Object.assign({}, baseItem, { no: "33", deadline: "2026/11/23 23:59" }),
      Object.assign({}, baseItem, { no: "34", deadline: "" }),
      Object.assign({}, baseItem, { no: "35", deadline: "2026/11/25 10:00" }),
    ], now);
    assert.deepStrictEqual(logic.sortForTab(list, "unassigned").map((it) => it.no),
      ["33", "35", "31", "32", "34"], "締切昇順→読めないものが末尾になっていない");
  });

  await test("未振り分け: 同じ締切は No の小さい順（安定）", () => {
    const list = logic.decorate([
      Object.assign({}, baseItem, { no: "42", deadline: "2026/11/25 23:59" }),
      Object.assign({}, baseItem, { no: "7", deadline: "2026/11/25 23:59" }),
      Object.assign({}, baseItem, { no: "100", deadline: "2026/11/25 23:59" }),
    ], now);
    assert.deepStrictEqual(logic.sortForTab(list, "unassigned").map((it) => it.no), ["7", "42", "100"]);
  });

  await test("未振り分け以外のタブは従来どおり（sortForTab は sortForList と同じ）", () => {
    const list = logic.decorate([
      Object.assign({}, baseItem, { no: "51", deadline: "2026/12/09 17:00" }),
      Object.assign({}, baseItem, { no: "52", deadline: "2026/11/10 23:59" }),
      Object.assign({}, baseItem, { no: "53", deadline: "2026/11/25 23:59" }),
    ], now);
    for (const tab of ["assigned", "done", "daily", "failed", "skip"]) {
      assert.deepStrictEqual(logic.sortForTab(list, tab).map((it) => it.no),
        logic.sortForList(list).map((it) => it.no), tab + " の並びが従来と違う");
    }
  });

  await test("画面: 未振り分けは締切順ソート（sortForTab）を通している", () => {
    assert.ok(html.includes("LOGIC.sortForTab(list, TAB)"), "画面が sortForTab を使っていない");
    assert.ok(!html.includes("return LOGIC.sortForList(list);"), "古い並べ替えが残っている");
  });

  // ================= No 検索 =================
  await test("No検索: 「272」「No.272」「#272」「no272」「全角」で No に当たる", () => {
    const it = { no: "272", name: "テスト懸賞", sponsor: "主催会社" };
    for (const q of ["272", "No.272", "no.272", "No272", "no272", "#272", "ＮＯ．２７２", " 272 "]) {
      assert.strictEqual(logic.matchesQuery(it, q), true, q + " が No.272 に当たらない");
    }
    assert.strictEqual(logic.matchesQuery(it, "273"), false, "273 が No.272 に当たっている");
    assert.strictEqual(logic.matchesQuery({ no: "7", name: "x" }, "272"), false);
    assert.strictEqual(logic.matchesQuery(it, ""), true, "空欄は全件（絞らない）");
  });

  await test("No検索: 数字だけは No の部分一致も拾い、名前・主催の検索は今までどおり", () => {
    assert.strictEqual(logic.matchesQuery({ no: "272", name: "x" }, "27"), true, "部分一致しない");
    assert.strictEqual(logic.matchesQuery({ no: "1270", name: "x" }, "270"), true, "部分一致しない");
    assert.strictEqual(logic.matchesQuery({ no: "7", name: "ピルクル 8本入り" }, "ピルクル"), true);
    assert.strictEqual(logic.matchesQuery({ no: "7", name: "x", sponsor: "ヤクルト" }, "ヤクルト"), true);
    assert.strictEqual(logic.matchesQuery({ no: "7", name: "現金1万円が当たる" }, "現金1万円"), true);
    // 名前に数字が混ざる語で No が大量に当たらない（No検索は数字だけ／No.表記のときだけ）
    assert.strictEqual(logic.matchesQuery({ no: "1000", name: "x" }, "現金1万円"), false);
  });

  await test("画面: 検索欄は No でも絞り込め、プレースホルダも No を案内する", () => {
    assert.ok(html.includes("list.filter(it => LOGIC.matchesQuery(it, q))"), "画面が No 検索を使っていない");
    assert.ok(html.includes('placeholder="No.・キャンペーン名・主催で検索"'), "検索欄の案内が No になっていない");
    assert.ok(!html.includes('placeholder="キャンペーン名・主催で検索"'), "古い案内が残っている");
  });

  await test("画面: ×タブ・人別フィルター・×ボタン・ロジック読み込みがある", () => {
    assert.ok(html.includes('data-tab="failed"'), "×タブが無い");
    assert.ok(html.includes('id="filter"'), "人別フィルターが無い");
    for (const who of ["全員", "本人", "むぎ", "きなこ", "パッド"]) {
      assert.ok(html.includes('data-filter="' + who + '"'), "フィルター " + who + " が無い");
    }
    assert.ok(html.includes('data-filter="パッド">パッド<span class="cnt">-</span></button>'), "パッドのフィルターボタンが仕様どおりでない");
    assert.ok(html.includes("× できなかった"), "×ボタンが無い");
    assert.ok(html.includes("×を解除"), "×を解除ボタンが無い");
    assert.ok(html.includes('src="logic.js"'), "logic.js を読んでいない");
  });

  await test("画面: 毎日応募タブでも担当（未振り分け・むぎ・きなこ・パッド）で絞り込める", () => {
    // 「未振り分け」のボタンを追加し、振り分け済み・×タブでは隠す（毎日応募だけ出す）
    assert.ok(html.includes('data-filter="未振り分け"'), "「未振り分け」のフィルターボタンが無い");
    assert.ok(html.includes('data-filter="未振り分け" hidden>'), "「未振り分け」が既定で出てしまう（振り分け済み等では隠す）");
    assert.ok(html.includes('.filter button[hidden]{ display:none; }'), "使わない選択肢を隠すCSSが無い");
    // タブごとの選択肢（logic.filtersForTab）でフィルター行を描き、毎日応募でも絞り込む
    assert.ok(html.includes("const choices = LOGIC.filtersForTab(TAB);"), "画面がタブごとの選択肢（filtersForTab）を使っていない");
    assert.ok(html.includes('if(choices.length) list = LOGIC.filterByOwner(list, choices.indexOf(OWNER_FILTER) >= 0 ? OWNER_FILTER : "全員");'),
      "毎日応募タブで人別フィルターを掛けていない");
    assert.ok(html.includes('b.classList.toggle("on", use && who === OWNER_FILTER);'), "選んだボタンの表示（on）がタブごとの選択肢を見ていない");
    assert.ok(html.includes('TAB === "daily" ? "担当：" : "人別："'), "毎日応募の見出しが「担当：」になっていない");
  });

  await test("画面（実実行）：毎日応募タブで未振り分け・むぎ・きなこ・パッドを押すとその担当だけ残る", () => {
    const run = loadFilterUi(html);
    const mk = (no, owner, extra) => Object.assign({
      no, name: "x", deadline: "2099/12/31 23:59", status: "未応募", owner, daily: "○", failed: "",
    }, extra || {});
    const items = [
      mk("1", "未振り分け"), mk("2", ""), mk("3", "むぎ"), mk("4", "きなこ"),
      mk("5", "パッド", { pad: "1" }), mk("6", "本人"),
      Object.assign(mk("7", "むぎ"), { daily: "" }),   // 毎日応募ではない
    ];
    const all = run(items, "daily", "全員");
    assert.strictEqual(all.rowHidden, false, "毎日応募タブでフィルター行が出ていない");
    assert.strictEqual(all.label, "担当：", "毎日応募の見出しが「担当：」になっていない");
    assert.strictEqual(all.wrap, true, "毎日応募のフィルターが6つ全部見えるよう2段に折り返していない");
    assert.deepStrictEqual(all.list.map((it) => it.no).slice().sort(), ["1", "2", "3", "4", "5", "6"], "毎日応募の全件が想定と違う");
    assert.deepStrictEqual(["全員", "未振り分け", "本人", "むぎ", "きなこ", "パッド"].map((w) => all.badges[w].hidden),
      [false, false, false, false, false, false], "毎日応募でボタンが隠れている");
    assert.strictEqual(all.badges["全員"].cnt, "6");
    assert.strictEqual(all.badges["未振り分け"].cnt, "2", "未振り分け（空・未振り分け）の件数が違う");
    assert.strictEqual(all.badges["むぎ"].cnt, "1");
    assert.strictEqual(all.badges["きなこ"].cnt, "1");
    assert.strictEqual(all.badges["パッド"].cnt, "1");
    assert.strictEqual(all.badges["本人"].cnt, "1");

    for (const [who, expect] of [["未振り分け", ["1", "2"]], ["むぎ", ["3"]], ["きなこ", ["4"]], ["パッド", ["5"]], ["本人", ["6"]]]) {
      const out = run(items, "daily", who);
      assert.deepStrictEqual(out.list.map((it) => it.no).slice().sort(), expect, who + " で絞れていない");
      assert.strictEqual(out.badges[who].on, true, who + " のボタンが選択状態でない");
      assert.strictEqual(out.badges["全員"].on, false, "全員が選択されたままになっている");
    }

    // 振り分け済みでは「未振り分け」を出さない（従来どおり４人＋全員）
    const assigned = run(items, "assigned", "全員");
    assert.strictEqual(assigned.badges["未振り分け"].hidden, true, "振り分け済みに「未振り分け」が出ている");
    assert.strictEqual(assigned.label, "人別：");
    assert.strictEqual(assigned.wrap, false, "振り分け済みの見た目（横1列）が変わっている");
    assert.deepStrictEqual(assigned.list.map((it) => it.no), ["7"]);
    // 毎日応募で「未振り分け」を選んだままタブを移っても、案件が消えない（全員に戻る）
    const stale = run(items, "assigned", "未振り分け");
    assert.deepStrictEqual(stale.list.map((it) => it.no), ["7"], "タブ切替でフィルターが残って案件が消えている");
    // フィルターを出さないタブは行ごと隠す
    assert.strictEqual(run(items, "done", "全員").rowHidden, true, "応募済みタブにフィルター行が出ている");
    assert.strictEqual(run(items, "skip", "全員").rowHidden, true, "やらないタブにフィルター行が出ている");
  });

  await test("画面: 担当ボタンにパッドがあり、pad の可否を読んでラベルを付ける", () => {
    assert.ok(html.includes('const OWNER_CHOICES = ["本人", "むぎ", "きなこ", "パッド"];'), "OWNER_CHOICES にパッドが無い");
    assert.ok(html.includes('if(who === "パッド") return String(it.pad ?? "").trim();'), "capVal が pad を見ていない");
    // 検索欄の下の凡例（パッド欄の説明）は 2026-12-07 本人指示で削除したので、ここでは求めない
  });

  await test("画面: 担当ボタンは4列＋下2列の固定グリッドで、どのカードでも同じ位置・同じ大きさ", () => {
    assert.ok(html.includes("grid-template-columns:repeat(4, minmax(0, 1fr))"), "4列の固定グリッドになっていない");
    assert.ok(!html.includes("flex-wrap:wrap; gap:6px; margin-top:10px"), "折り返しの flex が残っている");
    assert.ok(html.includes(".assign button{ width:100%; min-width:0; height:48px;"), "ボタンの高さが固定されていない");
    assert.ok(html.includes("white-space:nowrap; overflow:hidden;"), "はみ出し・折り返しの指定が無い");
    assert.ok(html.includes(".assign button.skip, .assign button.fail, .assign button.unfail{ grid-column:span 2;"),
      "下段2つのボタンが span 2 になっていない");
    assert.ok(html.includes("height:44px;"), "下段のボタンの高さが固定されていない");
    // 色分け（1=青・2=黄・3=赤）と太い黒枠はそのまま
    for (const keep of [".assign button.capv1{", ".assign button.capv2{", ".assign button.capv3{", ".assign button.cur{"]) {
      assert.ok(html.includes(keep), keep + " が無い");
    }
    assert.ok(html.includes(".assign button.cur{ outline:3px solid #22201c;"), "太い黒枠が変わっている");
  });

  await test("画面: カードは「1枚＝1ページ」の固定高さで、担当ボタンは常にカード最下部", () => {
    // カード自体を縦flexにして、高さを画面（100dvh）からヘッダー等を引いた値に固定する
    assert.ok(html.includes("display:flex; flex-direction:column; overflow:hidden;"), "カードが縦flexの固定高さになっていない");
    assert.ok(html.includes("height:min(calc(100dvh - var(--card-chrome, 300px) - env(safe-area-inset-bottom, 0px)), 680px);"),
      "カードの高さが 100dvh −ヘッダー分（上限680px）になっていない");
    // 上側の情報エリアだけがスクロールし、下側の操作エリアは margin-top:auto で固定
    assert.ok(html.includes(".cbody{ flex:1 1 auto; min-height:0; overflow-y:auto;"),
      "情報エリアが flex:1・min-height:0・overflow-y:auto になっていない");
    assert.ok(html.includes("margin-top:auto; padding-top:8px; border-top:1px solid var(--line);"),
      "操作エリアがカード最下部に固定されていない");
    // 1枚目が消えてもブラウザが勝手にスクロールを調整しない（ボタンの座標をずらさない）
    assert.ok(html.includes("html, body{ overflow-anchor:none; }"), "スクロールのアンカー調整が切られていない");
    // ヘッダー等の高さを実測して --card-chrome に入れ、画面の回転・伸縮で測り直す
    assert.ok(html.includes("function syncCardHeight(){"), "カード高さの実測関数が無い");
    assert.ok(html.includes('document.documentElement.style.setProperty("--card-chrome"'), "--card-chrome を設定していない");
    assert.ok(html.includes('window.addEventListener("resize", syncCardHeight);'), "画面の大きさが変わったときに測り直さない");
    assert.ok(html.includes("syncCardHeight();   // カード・件数行の高さが変わったら"), "描画のたびに測り直していない");
  });

  await test("画面（実描画）：カードは情報エリアと操作エリアに分かれ、文章が長くてもボタンは同じ場所", () => {
    const card = loadCardHtml(html);
    const long = card({ no: "30", name: "長いタイトル".repeat(6), sponsor: "主催".repeat(8), prize: "景品".repeat(8),
      deadline: "2026/12/09 17:00", category: "①完全代行", user_must: "とても長い注意事項".repeat(30),
      url: "https://example.com/", evidence: "根拠".repeat(20), owner: "未振り分け", _left: 2 });
    const short = card({ no: "31", name: "短い", deadline: "2026/12/09 17:00", _left: 2 });
    for (const out of [long, short]) {
      assert.ok(out.includes('<div class="cbody">'), "情報エリア .cbody が無い");
      assert.ok(out.includes('</div><div class="assign">'), "情報エリアを閉じてから操作エリアが始まっていない");
      assert.ok(out.endsWith("</div></article>"), "操作エリアの閉じ方が想定と違う");
      // 情報エリアの中に担当ボタンが入っていない（ボタンはスクロールで動かない側）
      const body = out.slice(out.indexOf('<div class="cbody">'), out.indexOf('<div class="assign">'));
      assert.ok(!body.includes("data-owner="), "担当ボタンがスクロールする情報エリアの中にある");
      assert.ok(body.includes('<a class="go"') || body.includes('<div class="detail"><b>応募先：</b>'), "情報エリアに公式ページが無い");
    }
  });

  await test("画面（実描画）：企業名（主催）と景品は別の行に出し、片方が空ならその行は出さない", () => {
    assert.ok(html.includes(".sub span{ display:block; }"), "主催と景品を行分けするCSSが無い");
    const card = loadCardHtml(html);
    const both = card({ no: "40", name: "タイトル", sponsor: "日東エネルギー 広報係", prize: "オリジナルカレンダー 10名", deadline: "2026/12/09", _left: 2 });
    assert.ok(both.includes('<div class="sub"><span class="sp">日東エネルギー 広報係</span><span class="pz">オリジナルカレンダー 10名</span></div>'),
      "主催と景品が別の行（span）になっていない");
    assert.ok(!both.includes(" ／ "), "1行に詰める区切り（／）が残っている");
    const prizeOnly = card({ no: "41", name: "x", prize: "図書カード 5名", deadline: "2026/12/09", _left: 2 });
    assert.ok(prizeOnly.includes('<div class="sub"><span class="pz">図書カード 5名</span></div>'), "景品だけのときに行が崩れる");
    const sponsorOnly = card({ no: "42", name: "x", sponsor: "主催だけ", deadline: "2026/12/09", _left: 2 });
    assert.ok(sponsorOnly.includes('<div class="sub"><span class="sp">主催だけ</span></div>'), "主催だけのときに行が崩れる");
    const none = card({ no: "43", name: "x", deadline: "2026/12/09", _left: 2 });
    assert.ok(!none.includes('class="sub"'), "どちらも空なのに空行が出ている");
    const evil = card({ no: "44", name: "x", sponsor: "<b>主催</b>", prize: "&景品", deadline: "2026/12/09", _left: 2 });
    assert.ok(evil.includes('<span class="sp">&lt;b&gt;主催&lt;/b&gt;</span>'), "主催がエスケープされていない");
    assert.ok(evil.includes('<span class="pz">&amp;景品</span>'), "景品がエスケープされていない");
  });

  await test("画面: タブ・人別フィルターを変えたらカードの先頭へスクロールする", () => {
    assert.ok(html.includes("function scrollToList(){"), "スクロール関数が無い");
    assert.ok(html.includes("- header.offsetHeight"), "ヘッダーの高さを考えてスクロールしていない");
    assert.ok(!html.includes('window.scrollTo({ top: 0, behavior: "smooth" })'), "タブ切替でページの先頭（キリ番）へ戻している");
    assert.strictEqual((html.match(/scrollToList\(\);/g) || []).length, 3, "タブ・フィルター・行き先ボタンでスクロールしていない");
  });

  await test("画面（実描画）：担当ボタンは名前と可否の2行固定で、可否の言葉で大きさが変わらない", () => {
    const card = loadCardHtml(html);
    const it = { no: "10", name: "テスト", deadline: "2026/12/09 17:00", owner: "むぎ",
      mugi: "1", kinako: "2", pad: "3", _left: 17 };
    const out = card(it);
    // 担当ボタンは4人（＋やらない）で5個、×ボタンも同じカードにある
    assert.strictEqual((out.match(/<button type="button" class="[^"]*" data-no="10" data-owner=/g) || []).length, 5);
    for (const [who, cap, cls] of [["本人", "—", ""], ["むぎ", "できる", "capv1 cur"], ["きなこ", "たぶん", "capv2"], ["パッド", "できない", "capv3"]]) {
      const expect = '<button type="button" class="' + cls + '" data-no="10" data-owner="' + who + '"'
        + ' aria-label="担当を「' + who + '」にする' + (cap === "—" ? "" : "（" + (cap === "たぶん" ? "たぶんできる" : cap) + "）") + '">'
        + '<span class="nm">' + who + '</span><span class="cap' + (cap === "—" ? " none" : "") + '">' + cap + "</span></button>";
      assert.ok(out.includes(expect), who + " のボタンが想定と違う");
    }
    // 長い言葉（できない・たぶん）でも2行のまま崩れない
    assert.ok(!out.includes("（できる）</button>"), "旧来の1行ラベルが残っている");
    const empty = card({ no: "11", name: "未入力", deadline: "2026/12/09 17:00", _left: 17 });
    assert.strictEqual((empty.match(/<span class="cap none">—<\/span>/g) || []).length, 4, "可否未入力の4人が — になっていない");
    // クリックに使う data-no / data-owner / data-failed はそのまま
    assert.ok(out.includes('data-no="10" data-owner="やらない"'), "やらないボタンが壊れている");
    assert.ok(out.includes('data-no="10" data-failed="×"'), "×ボタンが壊れている");
  });

  await test("画面: できなかった理由をカード上（×チップの下）に赤い枠で出し、esc() を通す", () => {
    assert.ok(html.includes('<div class="reason"><b>できなかった理由：</b>'), "理由の表示枠が無い");
    assert.ok(html.includes("esc(failReason)"), "理由を esc() に通していない");
    assert.ok(html.includes("const failReason = String(it.failed_reason || \"\").trim();"), "理由を読んでいない");
    assert.ok(html.includes(".reason{"), "理由のスタイルが無い");
    assert.ok(html.includes("border-left:4px solid #c62828;"), "赤系の目立つ枠が無い");

    const card = loadCardHtml(html);
    const shown = card({ no: "20", name: "A", failed: "×", failed_reason: "画像認証で止まった", _left: 3 });
    assert.ok(shown.includes('<div class="reason"><b>できなかった理由：</b>画像認証で止まった</div>'), "理由が出ていない");
    const blank = card({ no: "21", name: "B", failed: "×", failed_reason: "   ", _left: 3 });
    assert.ok(!blank.includes('class="reason"'), "空の理由で枠が出ている");
    const unset = card({ no: "22", name: "C", failed: "×", _left: 3 });
    assert.ok(!unset.includes('class="reason"'), "理由が無いのに枠が出ている");
    const evil = card({ no: "23", name: "D", failed: "×", failed_reason: '<img src=x onerror="alert(1)">', _left: 3 });
    assert.ok(!evil.includes("<img src=x"), "理由がエスケープされていない");
    assert.ok(evil.includes("&lt;img src=x"), "エスケープ結果が想定と違う");
  });

  await test("画面: ×にするとき理由を聞き、解除で理由もクリアする PATCH を送る", () => {
    assert.ok(html.includes('window.prompt("できなかった理由を書いてください'), "理由の入力が無い");
    assert.ok(html.includes('if(input === null) return;'), "プロンプトをキャンセルしても書き込んでいる");
    assert.ok(html.includes('{ failed: "×", failed_reason: reason, by: "サイト" }'), "理由つきの PATCH になっていない");
    assert.ok(html.includes('{ failed: "", failed_reason: "", by: "サイト" }'), "解除で理由を消していない");
    assert.ok(html.includes("it.failed_reason = before.failed_reason;"), "失敗時に理由を元に戻していない");
    assert.deepStrictEqual(logic.detailPairs({ failed_reason: "理由" }), [{ label: "×の理由", value: "理由" }]);
  });

  await test("画面: やらないは確認なしで即座に PATCH し、×の確認ダイアログは残す", () => {
    // setOwner（担当の更新）の中身を取り出して、確認ダイアログが無いことを確かめる
    function grabFn(sig) {
      const start = html.indexOf(sig);
      assert.ok(start >= 0, "画面に " + sig + " が無い");
      let depth = 0;
      for (let i = html.indexOf("{", start); i < html.length; i += 1) {
        if (html[i] === "{") depth += 1;
        else if (html[i] === "}") {
          depth -= 1;
          if (depth === 0) return html.slice(start, i + 1);
        }
      }
      throw new Error(sig + " の終わりが見つからない");
    }
    const setOwner = grabFn("async function setOwner(");
    assert.ok(!setOwner.includes("confirm("), "やらないを押したとき確認ダイアログが出る");
    assert.ok(setOwner.includes('req("PATCH", "/" + encodeURIComponent(key), { owner, by: "サイト" }'),
      "やらないの PATCH が送られない");
    // 誤操作防止の確認は「× できなかった」側だけ残す
    assert.ok(html.includes('window.confirm("No." + key + "「" + (it.name || "") + "」を「×（できなかった）」にします。'),
      "×の確認ダイアログまで消している");
    assert.ok(!html.includes('を「やらない」にします。'), "やらない用の確認文が残っている");
    assert.ok(!html.includes("確認のうえ「やらない」タブ"), "凡例が確認ありのままになっている");
    // 検索欄の下の説明欄（凡例）は丸ごと削除（2026-12-07 本人指示）
    assert.ok(!html.includes('class="legend"'), "検索欄の下の説明欄（legend）が残っている");
    assert.ok(!html.includes("担当ボタンの色はその人の可否です"), "説明欄の文言が残っている");
  });

  await test("詳細欄: ×の理由があるときだけ「×の理由」を返す", () => {
    assert.deepStrictEqual(logic.detailPairs({ failed_reason: "CAPTCHA" }), [{ label: "×の理由", value: "CAPTCHA" }]);
    assert.deepStrictEqual(logic.detailPairs({ failed_reason: "  " }), []);
    assert.deepStrictEqual(logic.detailPairs({ failed: "×" }), []);
    assert.deepStrictEqual(logic.detailPairs({ evidence: "公式", failed_reason: "画像認証" }), [
      { label: "根拠", value: "公式" },
      { label: "×の理由", value: "画像認証" },
    ]);
  });

  await test("登録者: created_by を読み、空欄・未設定は空文字（旧データに空バッジを出さない）", () => {
    assert.strictEqual(logic.creatorOf({ created_by: "パッド" }), "パッド");
    assert.strictEqual(logic.creatorOf({ created_by: " きなこ " }), "きなこ");
    assert.strictEqual(logic.creatorOf({ created_by: "" }), "");
    assert.strictEqual(logic.creatorOf({ created_by: "   " }), "");
    assert.strictEqual(logic.creatorOf({}), "");
    assert.strictEqual(logic.creatorOf({ created_by: null }), "");
    assert.strictEqual(logic.creatorOf(null), "");
  });

  await test("画面: カードに登録者（created_by）を表示し、空欄なら出さない", () => {
    assert.ok(html.includes("const creator = LOGIC.creatorOf(it);"), "cardHtml が created_by を読んでいない");
    assert.ok(html.includes("'<span class=\"by\">登録：' + esc(creator) + \"</span>\""), "登録者バッジが esc() を通した形で無い");
    assert.ok(html.includes('(creator ? '), "登録者が空のときに出さない分岐が無い");
    assert.ok(html.includes(".by{"), "登録者表示のスタイルが無い");
  });

  // ================= 詳細欄（カードに出ていない項目） =================
  await test("日時: ISO を JST の YYYY/MM/DD HH:MM に直す", () => {
    assert.strictEqual(logic.fmtJst("2026-11-21T14:13:12.466Z"), "2026/11/21 23:13");
    assert.strictEqual(logic.fmtJst("2026-01-01T00:30:00Z"), "2026/01/01 09:30");
    assert.strictEqual(logic.fmtJst("2026-12-31T15:00:00Z"), "2027/01/01 00:00");
    assert.strictEqual(logic.fmtJst(""), "");
    assert.strictEqual(logic.fmtJst(null), "");
    assert.strictEqual(logic.fmtJst("よめない"), "");
  });

  await test("詳細欄: カードに出ていない項目を順番どおり返す（全項目）", () => {
    const it = {
      decision: "やる", agent_can: "むぎ：フォーム入力〜送信", evidence: "公式確認（2026/11/11）",
      mugi: "1", kinako: "2", pad: "3",
      created_by: "パッド", created_at: "2026-11-20T07:15:54.537Z",
      updated_by: "サイト", updated_at: "2026-11-21T14:13:12.466Z",
    };
    assert.deepStrictEqual(logic.detailPairs(it), [
      { label: "判定", value: "やる" },
      { label: "代行", value: "むぎ：フォーム入力〜送信" },
      { label: "可否", value: "むぎ できる ／ きなこ たぶんできる ／ パッド できない" },
      { label: "根拠", value: "公式確認（2026/11/11）" },
      { label: "登録", value: "パッド ／ 2026/11/20 16:15" },
      { label: "更新", value: "サイト ／ 2026/11/21 23:13" },
    ]);
  });

  await test("詳細欄: 古いデータでもある項目だけを出す", () => {
    assert.deepStrictEqual(logic.detailPairs({ decision: "未判定" }), [{ label: "判定", value: "未判定" }]);
    assert.deepStrictEqual(logic.detailPairs({ created_at: "2026-11-20T00:01:12.355Z" }), [{ label: "登録", value: "2026/11/20 09:01" }]);
    assert.deepStrictEqual(logic.detailPairs({ updated_by: "パッド" }), [{ label: "更新", value: "パッド" }]);
    assert.deepStrictEqual(logic.detailPairs({}), []);
    assert.deepStrictEqual(logic.detailPairs(null), []);
    // 可否は未入力・不正値を出さない（pad だけ入っていれば pad だけ）
    assert.deepStrictEqual(logic.detailPairs({ pad: "1" }), [{ label: "可否", value: "パッド できる" }]);
    assert.deepStrictEqual(logic.detailPairs({ mugi: "9", pad: "" }), []);
  });

  await test("画面: 詳細は折りたたみ（<details>）で、esc() を通して描画する", () => {
    assert.ok(html.includes("LOGIC.detailPairs(it)"), "cardHtml が詳細項目を読んでいない");
    assert.ok(html.includes("const more = pairs.length"), "項目が無いときに詳細を出さない分岐が無い");
    assert.ok(html.includes('<details class="more">'), "折りたたみの器が無い");
    assert.ok(html.includes("'<div><dt>' + esc(p.label) + '</dt><dd>' + esc(p.value) + '</dd></div>'"), "詳細の行が esc() を通した形で無い");
    assert.ok(html.includes(".more[open] summary::before"), "開閉の見た目（スタイル）が無い");
    assert.ok(html.includes(".more dd{"), "詳細の値のスタイルが無い");
    assert.ok(html.includes("const CAP_LABEL = LOGIC.CAP_LABEL;"), "可否の言い換えが logic.js と共有されていない");
  });

  await test("画面（実描画）：カードに登録者・詳細が出て、旧データでは出ない", () => {
    const card = loadCardHtml(html);
    const full = card({
      no: "12", name: "テスト懸賞", sponsor: "主催", prize: "賞品", deadline: "2026/12/09 17:00",
      status: "未応募", category: "①完全代行", owner: "むぎ", user_must: "なし", url: "https://example.com/",
      decision: "やる", agent_can: "むぎ：フォーム入力", evidence: "公式確認",
      mugi: "1", kinako: "2", pad: "3",
      created_by: "パッド", created_at: "2026-11-20T07:15:54.537Z",
      updated_by: "サイト", updated_at: "2026-11-21T14:13:12.466Z", _left: 17,
    });
    assert.ok(full.includes('<span class="by">登録：パッド</span>'), "登録者バッジが出ていない");
    assert.ok(full.includes('<details class="more">'), "詳細欄が出ていない");
    for (const row of [
      '<dt>判定</dt><dd>やる</dd>',
      '<dt>代行</dt><dd>むぎ：フォーム入力</dd>',
      '<dt>可否</dt><dd>むぎ できる ／ きなこ たぶんできる ／ パッド できない</dd>',
      '<dt>根拠</dt><dd>公式確認</dd>',
      '<dt>登録</dt><dd>パッド ／ 2026/11/20 16:15</dd>',
      '<dt>更新</dt><dd>サイト ／ 2026/11/21 23:13</dd>',
    ]) assert.ok(full.includes(row), row + " が出ていない");

    const old = card({ no: "1", name: "旧データ", sponsor: "", prize: "", deadline: "2026/12/01", status: "未応募", category: "", owner: "", url: "", _left: 9 });
    assert.ok(!old.includes("登録："), "旧データに空の登録者バッジが出ている");
    assert.ok(!old.includes("<details"), "表示する項目が無いのに詳細欄が出ている");

    const blank = card({ no: "2", name: "空白", created_by: "   ", evidence: "　", _left: 3 });
    assert.ok(!blank.includes("登録："), "空白だけの created_by が表示されている");
    assert.ok(!blank.includes("<details"), "空白だけの項目で詳細欄が出ている");
  });

  await test("画面（実描画）：登録者・詳細の値はエスケープされる", () => {
    const card = loadCardHtml(html);
    const evil = card({
      no: "3", name: "<script>alert(1)</script>", created_by: '<b onmouseover="x">あ</b>',
      evidence: "<script>alert(2)</script>", _left: 5,
    });
    assert.ok(!evil.includes("<script>"), "詳細の値がエスケープされていない");
    assert.ok(evil.includes("&lt;script&gt;alert(1)&lt;/script&gt;"), "案件名がエスケープされていない");
    assert.ok(!evil.includes("<b onmouseover"), "登録者がエスケープされていない");
    assert.ok(evil.includes("&lt;b onmouseover=&quot;x&quot;&gt;"), "登録者のエスケープ結果が想定と違う");
  });

  // ================= キリ番カウンター（画面） =================
  await test("キリ番判定: 100ごと・1000ごと・ゾロ目だけがキリ番", () => {
    for (const n of [100, 200, 1000, 2000, 777, 111, 999, 2222]) assert.strictEqual(logic.isKiri(n), true, n + " がキリ番でない");
    for (const n of [0, 1, 59, 99, 101, 110, 1001, 1234]) assert.strictEqual(logic.isKiri(n), false, n + " がキリ番になっている");
  });

  await test("次のキリ番と残り件数", () => {
    assert.strictEqual(logic.nextKiri(59), 100);
    assert.strictEqual(logic.kiriLeft(59), 41);
    assert.strictEqual(logic.nextKiri(100), 111);
    assert.strictEqual(logic.kiriLeft(100), 11);
    assert.strictEqual(logic.nextKiri(995), 999);
    assert.strictEqual(logic.nextKiri(999), 1000);
    assert.strictEqual(logic.nextKiri(0), 100);
  });

  await test("7セグ: 6桁ゼロ埋め（59→000059・桁を超えたらそのまま）", () => {
    assert.strictEqual(logic.formatCounter(59), "000059");
    assert.strictEqual(logic.formatCounter(60), "000060");
    assert.strictEqual(logic.formatCounter(0), "000000");
    assert.strictEqual(logic.formatCounter(7), "000007");
    assert.strictEqual(logic.formatCounter(999), "000999");
    assert.strictEqual(logic.formatCounter(1000), "001000");
    assert.strictEqual(logic.formatCounter(123456), "123456");
    assert.strictEqual(logic.formatCounter(1234567), "1234567");
    assert.strictEqual(logic.formatCounter(-5), "000000");
    assert.strictEqual(logic.formatCounter("8"), "000008");
    assert.strictEqual(logic.formatCounter(undefined), "000000");
    assert.strictEqual(logic.formatCounter(59, 8), "00000059");
  });

  await test("7セグ: 各数字の点灯セグメント（0〜9・知らない文字は消灯）", () => {
    assert.deepStrictEqual(logic.sevenSeg("8"), ["a", "b", "c", "d", "e", "f", "g"]);
    assert.deepStrictEqual(logic.sevenSeg("1"), ["b", "c"]);
    assert.deepStrictEqual(logic.sevenSeg("0"), ["a", "b", "c", "d", "e", "f"]);
    assert.deepStrictEqual(logic.sevenSeg("7"), ["a", "b", "c"]);
    assert.deepStrictEqual(logic.sevenSeg(" "), []);
    assert.deepStrictEqual(logic.sevenSeg("x"), []);
    for (const d of ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9"]) {
      const segs = logic.sevenSeg(d);
      assert.ok(segs.length >= 2, d + " のセグメントが少なすぎる");
      assert.ok(segs.every((s) => "abcdefg".includes(s)), d + " に見知らぬセグメントがある");
      assert.strictEqual(new Set(segs).size, segs.length, d + " にセグメントの重複がある");
    }
  });

  await test("画面: キリ番カウンターはページの1番上（<header>より前）にある", () => {
    const bodyAt = html.indexOf("<body>");
    const heroAt = html.indexOf('class="kiri-hero"');
    const headerAt = html.indexOf("<header>");
    assert.ok(bodyAt >= 0, "<body> が無い");
    assert.ok(heroAt > bodyAt, "7セグのカウンター欄が body に無い");
    assert.ok(headerAt > heroAt, "カウンターがヘッダー（タイトル）より上に無い");
    const between = html.slice(bodyAt, heroAt);
    assert.ok(!between.includes("<header") && !between.includes("<h1"), "上に他の見出しが挟まっている");
  });

  await test("画面: 7セグ風デジタル表示の要素・色・SVG描画がある", () => {
    assert.ok(html.includes('id="kiriSeg"'), "7セグ表示の器が無い");
    assert.ok(html.includes('id="kiriPlain"'), "数字の併記が無い");
    assert.ok(html.includes('id="kiriSub"') === false, "「次のキリ番」の行（kiriSub）が残っている");
    assert.ok(html.includes('id="kiriToday"'), "今日の応募数の行が無い");
    assert.ok(html.includes('id="kiriTodayNum"'), "今日の応募数の数字が無い");
    assert.ok(html.includes("今日の応募数："), "「今日の応募数：」の文字が無い");
    assert.ok(!html.includes("次のキリ番"), "「次のキリ番」の文字が残っている");
    /* 今日の応募数は累計の下・最終更新の上に置く */
    assert.ok(html.indexOf('id="kiriPlain"') < html.indexOf('id="kiriToday"'), "今日の応募数が累計より上にある");
    assert.ok(html.indexOf('id="kiriToday"') < html.indexOf('id="kiriNote"'), "今日の応募数が最終更新より下にある");
    assert.ok(html.includes("COUNTER.today"), "APIの today を読んでいない");
    assert.ok(html.includes('id="kiriNote"'), "更新者・時刻の補足が無い");
    assert.ok(html.includes("応募キリ番カウンター"), "見出しが無い");
    assert.ok(html.includes('id="kiriChipCount"'), "ヘッダーの常時表示が無い");
    assert.ok(html.includes(".kiri-seg .off{"), "消灯セグメントのスタイルが無い");
    assert.ok(html.includes(".kiri-seg .on{"), "点灯セグメントのスタイルが無い");
    assert.ok(html.includes("#07140b"), "消灯セグメントの色（背景に溶ける暗い緑）が無い");
    assert.ok(html.includes("#19ff4b"), "点灯セグメントの蛍光緑が無い");
    assert.ok(html.includes('viewBox="0 0 100 180"'), "7セグのSVGを描いていない");
    assert.ok(html.includes("function digitSvg("), "桁のSVG生成が無い");
    assert.ok(html.includes("LOGIC.formatCounter("), "ゼロ埋め関数を使っていない");
  });

  await test("画面: 7セグは太いセグメント・軽い傾き・先行ゼロは暗くで読みやすく", () => {
    assert.ok(html.includes("const T = 18;"), "セグメントが太くなっていない（T=18）");
    assert.ok(html.includes("const G = 3;"), "セグメントのすき間が無い");
    assert.ok(html.includes("skewX(-2deg)"), "傾きが強すぎる／軽い傾きになっていない");
    assert.ok(!html.includes("skewX(-5deg)"), "強い斜め（skewX(-5deg)）が残っている");
    assert.ok(html.includes("drop-shadow(0 0 2px rgba(25,255,75,.45))"), "滲み（drop-shadow）が強すぎる");
    assert.ok(!html.includes("drop-shadow(0 0 10px"), "強い二重の滲みが残っている");
    assert.ok(html.includes(".kiri-seg svg.lead .on{"), "先行ゼロを暗くするスタイルが無い");
    assert.strictEqual(logic.leadZeros("000197"), 3);
    assert.strictEqual(logic.leadZeros("000000"), 5);
    assert.strictEqual(logic.leadZeros("197"), 0);
    assert.strictEqual(logic.leadZeros("000100"), 3, "000100 は先頭3桁が先行ゼロ");
    assert.strictEqual(logic.leadZeros(""), 0);
    assert.ok(html.includes("const lead = LOGIC.leadZeros(text);"), "7セグの先行ゼロ判定を使っていない");
    assert.ok(html.includes("digitSvg(ch, i < lead)"), "先行ゼロを暗く描いていない");
    // 下の「累計応募数は ○○ 件です！」は大きめ・先行ゼロなしで出す
    assert.ok(html.includes(".kiri-num{") && html.includes("font-size:20px"), "累計応募数の数字が大きくない");
    assert.ok(html.includes("plain.textContent = String(n);"), "累計応募数に先行ゼロが付いたまま");
    assert.ok(html.includes("chip.textContent = String(n);"), "ヘッダーのチップに先行ゼロが付いたまま");
    // ヘッダーのチップも読める大きさ
    assert.ok(html.includes(".kiri-chip b{ font-size:17px"), "チップの数字が小さいまま");
  });

  await test("画面: 手動入力（＋1・＋まとめて・数値を合わせる）は無い＝表示専用", () => {
    for (const gone of ['id="kiriAdd1"', 'id="kiriAddN"', 'id="kiriSetBtn"', 'id="kiriN"',
      "data-counter-add", "data-counter-bulk", "data-counter-set"]) {
      assert.ok(!html.includes(gone), gone + " が残っている");
    }
    for (const gone of ["＋1", "＋まとめて", "数値を合わせる", "まとめて＋"]) {
      assert.ok(!html.includes(gone), gone + " の文字が残っている");
    }
    assert.ok(!html.includes("{ delta: 1"), "画面から加算を送っている");
    assert.ok(!html.includes("{ set: Number(v)"), "画面から数値合わせを送っている");
    // 数値入力のプロンプトは無い。プロンプトは「できなかった理由」の1か所だけ。
    assert.strictEqual((html.match(/window\.prompt\(/g) || []).length, 1, "数値入力などのプロンプトが残っている");
    assert.ok(html.includes("できなかった理由を書いてください"), "理由入力のプロンプトが無い");
    assert.ok(!html.includes('reqAt(COUNTER_API, "POST"'), "画面からカウンターへ書き込んでいる");
  });

  await test("画面: カウンターは /api/counter から読む（GETのみ）とフィルター切替でも描き直す", () => {
    const conf = fs.readFileSync(path.join(ROOT, "public", "config.js"), "utf8");
    assert.ok(conf.includes('counterApiBase: "/api/counter"'), "config.js に counterApiBase が無い");
    assert.ok(html.includes('const COUNTER_API = CONF.counterApiBase || "/api/counter";'), "画面が COUNTER_API を使っていない");
    assert.ok(html.includes('reqAt(COUNTER_API, "GET"'), "GET で読んでいない");
    assert.ok(html.includes("loadCounter(true);"), "読み込み時にカウンターを取りに行っていない");
    assert.ok(html.includes("render();\n  renderCounter();"), "タブ切替でカウンターを描き直していない");
  });

  // ================= 締切パース・期限切れ判定（lib/deadline.js） =================
  const JST = 9 * 3600 * 1000;

  await test("締切: 日付だけは JST 23:59:59.999、時刻ありはその分の終わり", () => {
    assert.strictEqual(deadline.parseDeadlineMs("2026/11/21"), Date.UTC(2026, 10, 21, 23, 59, 59, 999) - JST);
    assert.strictEqual(deadline.parseDeadlineMs("2026/11/22 11:59"), Date.UTC(2026, 10, 22, 11, 59, 59, 999) - JST);
    assert.strictEqual(deadline.parseDeadlineMs("2026/12/2 23:59"), Date.UTC(2026, 11, 2, 23, 59, 59, 999) - JST);
    assert.strictEqual(deadline.parseDeadlineMs("2026/11/21 必着"), Date.UTC(2026, 10, 21, 23, 59, 59, 999) - JST);
    assert.strictEqual(deadline.parseDeadlineMs("2026/11/19（本日締切）"), Date.UTC(2026, 10, 19, 23, 59, 59, 999) - JST);
    assert.strictEqual(deadline.parseDeadlineMs("応募2026/12/21（レシート有効12/06）"), Date.UTC(2026, 11, 21, 23, 59, 59, 999) - JST);
    // 24:00 は翌日 0:00:59.999（既存画面と同じ）
    assert.strictEqual(deadline.parseDeadlineMs("2026/11/30 24:00"), Date.UTC(2026, 11, 1, 0, 0, 59, 999) - JST);
  });

  await test("締切: 日付として読めないものは null（＝期限切れにしない）", () => {
    const bads = ["", " ", "要確認", "未定", "随時", "先着", "なくなり次第終了",
      "締切なし（新規会員限定・登録後5日以内などの条件あり）", "11/20", "12/31", "2026/11",
      "2026/13/01", "2026/02/30", "2026/11/31", "2026/11/30 25:00", "2026/11/30 23:60"];
    for (const s of bads) {
      assert.strictEqual(deadline.parseDeadlineMs(s), null, JSON.stringify(s) + " を読めてしまった");
      assert.strictEqual(deadline.isExpired(s, Date.UTC(2100, 0, 1)), false, JSON.stringify(s) + " を期限切れにした");
    }
    assert.strictEqual(deadline.parseDeadlineMs(null), null);
    assert.strictEqual(deadline.parseDeadlineMs(undefined), null);
  });

  await test("期限切れ境界: JSTの日付が変わる瞬間・時刻指定の1秒手前と後", () => {
    const endOfDay = Date.UTC(2026, 10, 22, 14, 59, 59, 999); // 2026/11/22 23:59:59.999 JST
    assert.strictEqual(deadline.isExpired("2026/11/22", endOfDay - 1), false);
    assert.strictEqual(deadline.isExpired("2026/11/22", endOfDay), false);
    assert.strictEqual(deadline.isExpired("2026/11/22", endOfDay + 1), true);
    const endOfMinute = Date.UTC(2026, 10, 22, 2, 59, 59, 999); // 2026/11/22 11:59:59.999 JST
    assert.strictEqual(deadline.isExpired("2026/11/22 11:59", endOfMinute - 1), false);
    assert.strictEqual(deadline.isExpired("2026/11/22 11:59", endOfMinute), false);
    assert.strictEqual(deadline.isExpired("2026/11/22 11:59", endOfMinute + 1), true);
    // 同じ日の 11:59 より前はまだ消さない
    assert.strictEqual(deadline.isExpired("2026/11/22 11:59", Date.UTC(2026, 10, 22, 2, 0, 0)), false);
    // 前日 23:59:59 JST はまだ有効
    assert.strictEqual(deadline.isExpired("2026/11/22", Date.UTC(2026, 10, 21, 14, 59, 59, 999)), false);
  });

  await test("締切: 画面の parseDeadline と同じ日時を読む（画面と削除の食い違いを防ぐ）", () => {
    const samples = ["2026/11/30 23:59", "2026/12/2 23:59", "2026/11/21 必着", "2026/11/30",
      "2027/01/11 24:00", "2026/11/19 23:59（本日）", "2026/11/30（コード入力12/15）",
      "応募2026/12/21（レシート有効12/06）", "2026/11/24（公式表記：11月24日まで・時刻記載なし）"];
    for (const s of samples) {
      const serverMs = deadline.parseDeadlineMs(s);
      const screen = logic.parseDeadline(s);
      assert.ok(screen instanceof Date, s + " を画面が読めていない");
      // 画面はブラウザのローカル時刻で作るので、壁時計（JST想定）の成分で比べる
      const screenWall = Date.UTC(screen.getFullYear(), screen.getMonth(), screen.getDate(), screen.getHours(), screen.getMinutes(), screen.getSeconds());
      assert.strictEqual(serverMs + JST - 999, screenWall, s + " の解釈が画面と違う");
    }
    // 読めないものは両方 null
    for (const s of ["要確認", "随時", "締切なし（新規会員限定・登録後5日以内などの条件あり）", "11/20"]) {
      assert.strictEqual(deadline.parseDeadlineMs(s), null);
      assert.strictEqual(logic.parseDeadline(s), null);
    }
  });

  // ================= 画面の ETag / 304（2026-12-09） =================
  // 画面の load() をそのまま取り出し、fetch を差し替えて確かめる。
  // ・毎回 ?t=<時刻> を付けて 2.17MB を取り直さない
  // ・前回の ETag を If-None-Match で送る
  // ・304（本文なし）のときは手元の一覧をそのまま使う（消さない）
  // ・「最新を読み込む」は fresh=1 で猶予を飛ばす
  function loadUiHarness(html) {
    function grab(sig) {
      const start = html.indexOf(sig);
      assert.ok(start >= 0, "画面に " + sig + " が無い");
      let depth = 0;
      for (let i = html.indexOf("{", start); i < html.length; i += 1) {
        if (html[i] === "{") depth += 1;
        else if (html[i] === "}") {
          depth -= 1;
          if (depth === 0) return html.slice(start, i + 1);
        }
      }
      throw new Error(sig + " の終わりが見つからない");
    }
    const src = [
      grab("async function reqAt("),
      grab("function req("),
      grab("async function load("),
    ].join("\n");
    const sandbox = {
      API: "/api/items",
      WRITE_TIMEOUT_MS: 10000,
      PASSCODE: "test-pass",
      LOAD_ETAG: null,
      ITEMS: [],
      LOADED: false,
      LOAD_ERROR: "",
      LAST_UPDATED: null,
      AbortController,
      setTimeout,
      clearTimeout,
      calls: [],
      responses: [],
      toasts: [],
      setMeta() {},
      render() {},
      loadCounter() {},
      toast(msg, isErr) { sandbox.toasts.push({ msg, isErr }); },
    };
    sandbox.fetch = async (url, opt) => {
      sandbox.calls.push({ url, opt, headers: Object.assign({}, (opt && opt.headers) || {}) });
      const r = sandbox.responses.shift();
      if (!r) throw new Error("想定外の fetch: " + url);
      return {
        status: r.status,
        ok: r.status >= 200 && r.status < 300,
        headers: {
          get: (k) => {
            const key = String(k).toLowerCase();
            if (key === "x-sweep-etag") return r.xetag || null;
            if (key === "etag") return r.etag || null;
            return null;
          },
        },
        json: async () => {
          if (r.body === undefined) throw new Error("本文なし");
          return r.body;
        },
      };
    };
    vm.createContext(sandbox);
    vm.runInContext(src, sandbox);
    return sandbox;
  }
  const htmlUi = fs.readFileSync(path.join(ROOT, "public", "index.html"), "utf8");

  await test("画面: 一覧の取得に ?t=<時刻> を付けず、ETag を If-None-Match で送る", async () => {
    const ui = loadUiHarness(htmlUi);
    ui.responses.push({
      status: 200, etag: 'W/"100c-cdn"',
      body: { ok: true, etag: '"etag-1"', items: [{ no: "1", name: "A" }], updated_at: "2026-12-09T00:00:00.000Z" },
    });
    await vm.runInContext("load(true)", ui);
    assert.strictEqual(ui.calls.length, 1, "fetch の回数が違う");
    assert.ok(ui.calls[0].url.indexOf("include_hidden=1") >= 0, "一覧の条件が違う: " + ui.calls[0].url);
    assert.ok(ui.calls[0].url.indexOf("t=") < 0, "?t= を付けている: " + ui.calls[0].url);
    assert.ok(!("If-None-Match" in ui.calls[0].headers), "初回から If-None-Match を送っている");
    // Vercel が ETag ヘッダーを CDN の値に置き換えても、本文に入っている自前の値を覚える
    assert.strictEqual(ui.LOAD_ETAG, '"etag-1"', "本文の ETag を使っていない");
    assert.strictEqual(ui.ITEMS.length, 1);
    assert.strictEqual(ui.ITEMS[0].name, "A");
    assert.strictEqual(ui.LOAD_ERROR, "");

    // 2回目: 304（本文なし）→ 手元の一覧をそのまま使い、本文を読まない
    ui.responses.push({ status: 304, xetag: '"etag-1"' });
    await vm.runInContext("load(true)", ui);
    assert.strictEqual(ui.calls[1].headers["If-None-Match"], '"etag-1"', "If-None-Match を送っていない");
    assert.strictEqual(ui.calls[1].headers["X-Sweep-If-None-Match"], '"etag-1"', "X-Sweep-If-None-Match を送っていない");
    assert.strictEqual(ui.ITEMS.length, 1, "304 で一覧が消えた");
    assert.strictEqual(ui.ITEMS[0].name, "A");
    assert.strictEqual(ui.LOAD_ERROR, "");
    assert.strictEqual(ui.LOAD_ETAG, '"etag-1"');
  });

  await test("画面: 「最新を読み込む」は fresh=1 で猶予を飛ばし、変更なしならその旨を出す", async () => {
    const ui = loadUiHarness(htmlUi);
    ui.responses.push({ status: 200, body: { ok: true, etag: '"etag-1"', items: [{ no: "1", name: "A" }] } });
    await vm.runInContext("load(true)", ui);
    // 変更なし（304）でも fresh=1 が付く（キャッシュの猶予を飛ばしてDBを見る）
    ui.responses.push({ status: 304, xetag: '"etag-1"' });
    await vm.runInContext("load(false, true)", ui);
    assert.ok(ui.calls[1].url.indexOf("fresh=1") >= 0, "fresh=1 が付いていない: " + ui.calls[1].url);
    assert.strictEqual(ui.calls[1].headers["If-None-Match"], '"etag-1"');
    assert.strictEqual(ui.ITEMS.length, 1, "304 で一覧が消えた");
    assert.ok(ui.toasts.some((t) => !t.isErr && String(t.msg).indexOf("変更ありません") >= 0),
      "変更なしの案内が出ていない: " + JSON.stringify(ui.toasts));
    assert.ok(!ui.toasts.some((t) => t.isErr), "エラー表示になっている");
  });

  await test("画面: 新しい本文が返ったら置き換え、ETag もそれに合わせる", async () => {    const ui = loadUiHarness(htmlUi);
    ui.responses.push({ status: 200, body: { ok: true, etag: '"etag-1"', items: [{ no: "1", name: "A" }] } });
    await vm.runInContext("load(true)", ui);
    ui.responses.push({
      status: 200,
      body: { ok: true, etag: '"etag-2"', items: [{ no: "1", name: "B" }, { no: "2", name: "C" }], updated_at: "2026-12-09T01:00:00.000Z" },
    });
    await vm.runInContext("load(true)", ui);
    assert.strictEqual(ui.ITEMS.length, 2);
    assert.strictEqual(ui.ITEMS[0].name, "B");
    assert.strictEqual(ui.LOAD_ETAG, '"etag-2"', "ETag を新しい応答の値にしていない");
  });

  await test("画面: 応答ヘッダーのETag（CDNの値や他のAPIの値）は使わず、本文の etag だけを使う", async () => {
    const ui = loadUiHarness(htmlUi);
    // 本文に etag が無い（古い版など）→ ヘッダーの ETag は使わない（/api/counter の ETag で上書きされないように）
    ui.responses.push({ status: 200, etag: 'W/"cdn-only"', body: { ok: true, items: [{ no: "1", name: "A" }] } });
    await vm.runInContext("load(true)", ui);
    assert.strictEqual(ui.LOAD_ETAG, null, "ヘッダーのETagを覚えてしまっている");
    ui.responses.push({ status: 200, body: { ok: true, items: [{ no: "1", name: "A" }] } });
    await vm.runInContext("load(true)", ui);
    assert.ok(!("If-None-Match" in ui.calls[1].headers), "値が無いのに If-None-Match を送っている");
  });

  await test("画面: 詳細を開いたときだけ1件取得し、evidence（根拠）を読み込んで表示を更新する", async () => {
    assert.ok(htmlUi.includes('<details class="more">'), "折りたたみの器が変わっている");
    assert.ok(htmlUi.includes('<summary data-no="' + "' + esc(it.no) + '" + '">'), "詳細の summary に No が入っていない");
    assert.ok(htmlUi.includes('loadEvidenceFor(it)'), "詳細を開いたときの読み込みが無い");
    function grab(sig) {
      const start = htmlUi.indexOf(sig);
      assert.ok(start >= 0, "画面に " + sig + " が無い");
      let depth = 0;
      for (let i = htmlUi.indexOf("{", start); i < htmlUi.length; i += 1) {
        if (htmlUi[i] === "{") depth += 1;
        else if (htmlUi[i] === "}") { depth -= 1; if (depth === 0) return htmlUi.slice(start, i + 1); }
      }
      throw new Error(sig + " の終わりが見つからない");
    }
    const src = [grab("function updateDetailsHtml("), grab("async function loadEvidenceFor(")].join("\n");
    const sandbox = {
      calls: [],
      esc: (v) => String(v == null ? "" : v),
      req: async (method, path) => {
        sandbox.calls.push({ method, path });
        return { ok: true, item: { no: "5", evidence: "遅延で読んだ根拠" } };
      },
    };
    vm.createContext(sandbox);
    vm.runInContext(src + "\nthis.loadEvidenceFor = loadEvidenceFor; this.updateDetailsHtml = updateDetailsHtml;", sandbox);
    const it = { no: "5", name: "x", evidence: "" };
    await sandbox.loadEvidenceFor(it);
    assert.strictEqual(sandbox.calls.length, 1, "1件取得を呼んでいない");
    assert.strictEqual(sandbox.calls[0].method, "GET");
    assert.strictEqual(sandbox.calls[0].path, "/5");
    assert.strictEqual(it.evidence, "遅延で読んだ根拠");
    assert.strictEqual(it._evLoaded, true);
    await sandbox.loadEvidenceFor(it);
    assert.strictEqual(sandbox.calls.length, 1, "読み込み済みなのに再度取りに行っている");
    assert.ok(sandbox.updateDetailsHtml([{ label: "根拠", value: "遅延で読んだ根拠" }]).includes("<dt>根拠</dt><dd>遅延で読んだ根拠</dd>"));
  });

  // ================= X案件をまとめてパッドへ（2026-12-23・v1.7.0） =================
  await test("X案件判定: カテゴリにXの区分があればX案件（②本人協力（X）・会員登録／X・Xフォロー等）", () => {
    for (const cat of ["②本人協力（X）", "②本人協力（X・会員登録）", "②本人協力（会員登録／X）", "②Xフォロー・公式Webフォーム応募", "映画関連・Web会員応募またはX応募", "朝日新聞出版公式X投稿キャンペーン"]) {
      assert.strictEqual(logic.isXItem({ category: cat }), true, cat + " がX案件になっていない");
    }
  });

  await test("X案件判定: url が x.com / twitter.com の投稿ならX案件（区分がその他でも）", () => {
    assert.strictEqual(logic.isXItem({ category: "②本人協力（その他）", url: "https://x.com/kigyo_insider/status/2127742011746750664" }), true);
    assert.strictEqual(logic.isXItem({ category: "", url: "https://twitter.com/life4cuts_jp" }), true);
    assert.strictEqual(logic.isXItem({ category: "", url: "https://mobile.twitter.com/example" }), true);
    assert.strictEqual(logic.isXItem({ category: "", url: "https://www.instagram.com/p/Dg9cYy6hUZP/" }), false);
    assert.strictEqual(logic.isXItem({ category: "", url: "https://x.gd/NnZsK" }), false, "x.gd（短縮URL）を x.com と誤認している");
  });

  await test("X案件判定: user_must にXでの操作（Xアカウント・公式X・Xに投稿）があればX案件", () => {
    // 実データの混在案件（区分はその他・会員登録だが、Xアカウントでの操作が必須）
    assert.strictEqual(logic.isXItem({ category: "②本人協力（その他）", user_must: "本人のXアカウントで@Thaiair_Osakaをフォローし本投稿をリポストしたうえで、応募ページに必要事項を入力して送信" }), true);
    assert.strictEqual(logic.isXItem({ category: "②本人協力（会員登録）", user_must: "本人がさくらトラベルの会員登録を行い、Xアカウントで@SakuraTravel_JPをフォローし本投稿をリポストまたは引用リポスト" }), true);
    assert.strictEqual(logic.isXItem({ category: "②本人協力（その他）", user_must: "本人が日産公式XまたはInstagramをフォローし、WEB応募フォームから応募" }), true);
    assert.strictEqual(logic.isXItem({ category: "②本人協力（その他）", user_must: "結果と応募番号をXに公開投稿して、投稿URLとメールアドレスを応募フォームに入力" }), true);
    assert.strictEqual(logic.isXItem({ category: "②本人協力（会員登録）", user_must: "coly IDに登録して連携し、公式X（@spalik_jp）をフォロー＋対象ポストをリポスト" }), true);
    // 実データのX案件（カテゴリ・URL以外でも拾える）
    assert.strictEqual(logic.isXItem({ name: "松屋×パウ・パトロール 松屋公式X フォロー＆リポストキャンペーン 第1弾", category: "②本人協力（X）", url: "https://www.matsuyafoods.co.jp/pawpatrol/2026wttm/", user_must: "本人のXアカウントで松屋公式Xをフォローし、対象投稿をリポスト" }), true);
  });

  await test("X案件判定: 非X案件を誤って拾わない（Instagramのリポスト・Xアカウントを聞くだけ・FAX・型番のX・Xフォロー不要）", () => {
    // Instagram の「リポスト」（Xの語が無い）
    assert.strictEqual(logic.isXItem({ category: "②本人協力（Instagram）", user_must: "本人のInstagramで@uokatsuofficialをフォローし、対象投稿にいいね（コメント・リポスト・ストーリーズシェアで当選率UP）" }), false);
    assert.strictEqual(logic.isXItem({ category: "②本人協力（Instagram）", user_must: "Instagram公開アカウントで@pisola_officialをフォローし対象投稿をリポスト" }), false);
    // Xアカウントを連絡先として聞くだけ（操作の語が近くに無い）
    assert.strictEqual(logic.isXItem({ category: "①公式Webアプリ応募（エシカルBINGO）", user_must: "アプリに登録して1ビンゴ以上を達成し、連絡先（メールアドレスまたはXアカウント）と、性別・年代・居住地域を入力する" }), false);
    // 英単語・型番の中のX
    assert.strictEqual(logic.isXItem({ category: "メール応募（ほかにFAX・はがき）", user_must: "はがきまたはFAXで応募" }), false);
    assert.strictEqual(logic.isXItem({ category: "②本人協力（会員登録）", name: "@cosme MEDICUBE 美顔器『ブースタープロX2』プレゼント", prize: "ブースタープロX2 セット" }), false);
    assert.strictEqual(logic.isXItem({ category: "よみぽランド公式プレゼント（読売ID・Web応募）", name: "お年玉キャンペーン「Airdog X1D」", prize: "高性能空気清浄機 Airdog X1D" }), false);
    assert.strictEqual(logic.isXItem({ category: "NEXON MapleStory公式ゲーム参加型キャンペーン", user_must: "NEXONアカウントでキャンペーンページにアクセスし育成する" }), false);
    // 「Xフォロー不要」「Xシェアは任意」
    assert.strictEqual(logic.isXItem({ category: "①公式フォーム応募（広報アンケート・読者プレゼント）", user_must: "フォームは広報アンケート。購入、SNS/LINE/Xフォロー、メルマガ登録は不要。", agent_can: "SNS/LINE/Xフォロー、メルマガ登録は不要と確認済み" }), false);
    assert.strictEqual(logic.isXItem({ category: "NEXON MapleStory公式ゲーム参加型キャンペーン", user_must: "任意のXダブルチャンスを選ぶ場合のみ、X投稿など別条件が必要" }), false);
    // 通常のWebフォーム応募
    assert.strictEqual(logic.isXItem({ category: "①完全代行", name: "週刊文春WOMAN 読者大調査アンケート", user_must: "公式フォームから回答して応募", url: "https://bunshun.jp/articles/-/94148" }), false);
    assert.strictEqual(logic.isXItem({}), false);
  });

  await test("X案件の一括振り分け対象: 未振り分けタブのX案件だけ（担当あり・×・毎日応募・やらない・期限切れ・非Xは除外）", () => {
    const now = new Date();
    const base = { deadline: "2099/12/31 23:59", status: "未応募", failed: "", daily: "", owner: "" };
    const x = { category: "②本人協力（X）" };
    const items = [
      Object.assign({ no: "1" }, base, x),                                    // 対象
      Object.assign({ no: "2" }, base, x, { owner: "むぎ" }),                 // 担当あり
      Object.assign({ no: "3" }, base, x, { failed: "×" }),                   // ×
      Object.assign({ no: "4" }, base, x, { daily: "○" }),                    // 毎日応募
      Object.assign({ no: "5" }, base, x, { owner: "やらない" }),             // やらない
      Object.assign({ no: "6" }, base, { category: "②本人協力（Instagram）" }), // 非X
      Object.assign({ no: "7" }, base, x, { owner: "未振り分け" }),           // 対象（未振り分けの書き方違い）
      Object.assign({ no: "8" }, base, x, { deadline: "2020/01/01 23:59" }),  // 期限切れ
      Object.assign({ no: "9" }, base, { url: "https://x.com/example/status/1", category: "②本人協力（その他）" }), // 対象（Xの投稿URL）
      Object.assign({ no: "10" }, base, { category: "②本人協力（その他）", user_must: "本人のXアカウントで公式Xをフォローしリポスト" }), // 対象（文面がX操作）
    ];
    assert.deepStrictEqual(logic.xpadTargets(items, now).map((it) => it.no).sort(), ["1", "10", "7", "9"]);
  });

  await test("画面: 「X案件をパッドへ」ボタンは7セグの直下・累計応募数の左（kiri-hero内）にあり、タップしやすい大きさ", () => {
    const heroStart = html.indexOf('class="kiri-hero"');
    const heroEnd = html.indexOf("</section>", heroStart);
    assert.ok(heroStart >= 0 && heroEnd > heroStart, "kiri-hero が見つからない");
    const heroHtml = html.slice(heroStart, heroEnd);
    assert.ok(heroHtml.includes('id="xpadBtn"'), "ボタンがカウンター欄（kiri-hero）に無い");
    assert.ok(heroHtml.indexOf('id="kiriSeg"') < heroHtml.indexOf('id="xpadBtn"'), "ボタンが7セグより上にある");
    assert.ok(heroHtml.indexOf('id="xpadBtn"') < heroHtml.indexOf('id="kiriPlain"'), "ボタンが累計応募数の右にある（左側に置く指定と違う）");
    assert.ok(heroHtml.includes('<div class="kiri-bottom">'), "ボタンと3行を並べる flex の器が無い");
    assert.ok(heroHtml.includes('id="xpadCount"'), "対象件数のバッジが無い");
    assert.ok(heroHtml.includes("X案件を") && heroHtml.includes("パッドへ"), "ボタンのラベルが無い");
    assert.ok(html.includes(".kiri-bottom{ display:flex;"), "ボタンと3行を横に並べる flex になっていない");
    const rule = /\.xpad\{[^}]*\}/.exec(html);
    assert.ok(rule, ".xpad のスタイルが無い");
    const h = /min-height:\s*(\d+)px/.exec(rule[0]);
    const w = /width:\s*(\d+)px/.exec(rule[0]);
    assert.ok(h && Number(h[1]) >= 44, "ボタンの高さが44px未満: " + (h && h[1]));
    assert.ok(w && Number(w[1]) >= 44, "ボタンの幅が44px未満: " + (w && w[1]));
    assert.ok(html.includes(".xpad.zero{"), "0件のときの見た目が無い");
    assert.ok(html.includes(".xpad.busy{"), "実行中の見た目が無い");
    for (const s of ["function renderXpad()", "async function xpadAssignAll()", 'req("POST", "/bulk"', "renderXpad();", 'document.getElementById("xpadBtn").addEventListener("click", xpadAssignAll)']) {
      assert.ok(html.includes(s), "画面に " + s + " が無い");
    }
    assert.ok(html.includes("LOGIC.xpadTargets(ITEMS, new Date())"), "対象の判定に LOGIC.xpadTargets を使っていない");
    assert.ok(html.includes("振り分けられる未振り分けX案件はありません"), "0件のときの案内が無い");
    assert.ok(html.includes("件をパッドに振り分けました"), "結果の表示が無い");
  });

  await test("画面: 画面のX一括ボタンは1回の POST /api/items/bulk で owner をパッドにする（xpadAssignAll）", async () => {
    function grab(sig) {
      const start = htmlUi.indexOf(sig);
      assert.ok(start >= 0, "画面に " + sig + " が無い");
      let depth = 0;
      for (let i = htmlUi.indexOf("{", start); i < htmlUi.length; i += 1) {
        if (htmlUi[i] === "{") depth += 1;
        else if (htmlUi[i] === "}") { depth -= 1; if (depth === 0) return htmlUi.slice(start, i + 1); }
      }
      throw new Error(sig + " の終わりが見つからない");
    }
    const src = [grab("function renderXpad()"), grab("async function xpadAssignAll()")].join("\n");
    function make(items, confirmResult) {
      const dom = {
        btn: {
          classes: new Set(), disabled: false, attrs: {},
          classList: { toggle(c, v) { if (v) dom.btn.classes.add(c); else dom.btn.classes.delete(c); } },
          setAttribute(k, v) { dom.btn.attrs[k] = v; },
        },
        count: { textContent: "0件" },
      };
      const sandbox = {
        LOGIC: logic, ITEMS: items, LOADED: true, XPAD_BUSY: false, LAST_UPDATED: null,
        document: { getElementById: (id) => (id === "xpadBtn" ? dom.btn : id === "xpadCount" ? dom.count : null) },
        confirmCalls: [], reqCalls: [], toasts: [], renderCount: 0,
        window: { confirm: (msg) => { sandbox.confirmCalls.push(msg); return confirmResult; } },
        toast: (msg, isErr) => { sandbox.toasts.push({ msg, isErr: !!isErr }); },
        whyText: () => "通信に失敗しました",
        req: async (method, path, body, timeoutMs) => {
          sandbox.reqCalls.push({ method, path, body, timeoutMs });
          const updated = (body.updates || []).map((u) => ({ no: u.no, owner: u.owner }));
          return { ok: true, requested: updated.length, updated: updated.length, failed: [], items: updated };
        },
        render: () => { sandbox.renderCount += 1; sandbox.renderXpad(); },
      };
      vm.createContext(sandbox);
      vm.runInContext(src + "\nthis.renderXpad = renderXpad; this.xpadAssignAll = xpadAssignAll;", sandbox);
      sandbox.renderXpad();
      sandbox.dom = dom;
      return sandbox;
    }
    const mkX = (no, extra) => Object.assign({
      no, name: "松屋×パウ・パトロール 松屋公式X フォロー＆リポストキャンペーン 第1弾", category: "②本人協力（X）",
      deadline: "2099/12/31 23:59", status: "未応募", owner: "", daily: "", failed: "",
    }, extra || {});

    // 0件: 案内を出すだけで更新APIは呼ばない
    const zero = make([{ no: "9", name: "通常のWebフォーム", category: "①完全代行", deadline: "2099/12/31", owner: "", status: "未応募" }], true);
    assert.strictEqual(zero.dom.count.textContent, "0件");
    assert.ok(zero.dom.btn.classes.has("zero"), "0件の見た目になっていない");
    assert.ok(String(zero.dom.btn.attrs["aria-label"]).includes("振り分けられる未振り分けX案件はありません"), "0件の案内が aria-label に無い");
    await zero.xpadAssignAll();
    assert.strictEqual(zero.reqCalls.length, 0, "0件なのに更新APIを呼んだ");
    assert.strictEqual(zero.confirmCalls.length, 0, "0件なのに確認を出した");
    assert.ok(zero.toasts.some((t) => t.msg === "振り分けられる未振り分けX案件はありません" && !t.isErr), "0件の案内が出ない");

    // 確認でキャンセル: 何も更新しない
    const items = [
      mkX("8481"),
      mkX("9001", { owner: "むぎ" }),
      mkX("9002", { failed: "×" }),
      mkX("9003", { daily: "○" }),
      { no: "9004", name: "Instagram", category: "②本人協力（Instagram）", deadline: "2099/12/31", owner: "", status: "未応募" },
    ];
    const cancel = make(items, false);
    assert.strictEqual(cancel.dom.count.textContent, "1件", "対象件数が1件になっていない");
    await cancel.xpadAssignAll();
    assert.strictEqual(cancel.confirmCalls.length, 1);
    assert.strictEqual(cancel.reqCalls.length, 0, "キャンセルしたのに更新APIを呼んだ");
    assert.strictEqual(items[0].owner, "");

    // 実行: 1回の POST /bulk で未振り分けのX案件だけをパッドへ。結果を表示し、件数・バッジも描き直す
    const ui = make(items, true);
    await ui.xpadAssignAll();
    assert.strictEqual(ui.confirmCalls.length, 1);
    assert.ok(ui.confirmCalls[0].includes("未振り分けのX案件 1件をパッドに振り分けますか？"), "確認の文言が違う: " + ui.confirmCalls[0]);
    assert.ok(ui.confirmCalls[0].includes("No.8481"), "確認に代表例が無い");
    assert.strictEqual(ui.reqCalls.length, 1, "一括更新の呼び出しが1回でない");
    assert.strictEqual(ui.reqCalls[0].method, "POST");
    assert.strictEqual(ui.reqCalls[0].path, "/bulk");
    assert.strictEqual(JSON.stringify(ui.reqCalls[0].body.updates), JSON.stringify([{ no: "8481", owner: "パッド" }]), "送る updates が違う");
    assert.strictEqual(ui.reqCalls[0].body.by, "サイト");
    assert.strictEqual(items[0].owner, "パッド", "返ってきた更新内容が手元に反映されていない");
    assert.strictEqual(items[1].owner, "むぎ", "担当ありのX案件を触っている");
    assert.strictEqual(items[3].daily, "○");
    assert.ok(ui.toasts.some((t) => t.msg === "1件をパッドに振り分けました" && !t.isErr), "結果の表示が無い: " + JSON.stringify(ui.toasts));
    assert.strictEqual(ui.dom.count.textContent, "0件", "振り分け後の対象件数が更新されていない");
    assert.ok(ui.dom.btn.classes.has("zero"), "振り分け後に0件の見た目にならない");
    assert.ok(ui.renderCount >= 1, "描き直し（一覧・タブ件数・バッジ）を呼んでいない");

    // 実行中は二重押しできない
    ui.XPAD_BUSY = true;
    await ui.xpadAssignAll();
    assert.strictEqual(ui.reqCalls.length, 1, "実行中に再度呼ばれた");
    assert.strictEqual(ui.confirmCalls.length, 1);
  });

  await test("API: 画面のX一括振り分けは既存の POST /api/items/bulk で owner をパッドにできる", async () => {
    const redisX = createFakeRedis();
    const redisPortX = await redisX.listen();
    const appPortX = 3293;
    const baseX = "http://127.0.0.1:" + appPortX;
    const childX = spawn(process.execPath, ["server.js"], {
      cwd: ROOT,
      env: Object.assign({}, process.env, {
        PORT: String(appPortX),
        KV_REST_API_URL: "http://127.0.0.1:" + redisPortX,
        KV_REST_API_TOKEN: "test-token",
        SWEEP_PASSCODE: PASS,
        SWEEP_PURGE_MIN_INTERVAL_MS: "0",
      }),
      stdio: ["ignore", "pipe", "pipe"],
    });
    try {
      await waitForServer(childX, baseX);
      const cx = makeClient(baseX);
      const add = await cx.post("/api/items", {
        item: { name: "X案件一括テスト " + Date.now(), category: "②本人協力（X）", deadline: "2099/12/31", owner: "", status: "未応募", url: "https://x.com/example/status/1" },
        by: "test",
      });
      assert.strictEqual(add.status, 201, JSON.stringify(add.json));
      const no = String(add.json.item.no);
      const out = await cx.call("POST", "/api/items/bulk", { updates: [{ no, owner: "パッド" }], by: "サイト" }, { "x-sweep-app": "1" });
      assert.strictEqual(out.status, 200, JSON.stringify(out.json));
      assert.strictEqual(out.json.updated, 1);
      assert.strictEqual(out.json.items[0].owner, "パッド");
      const got = await cx.get("/api/items/" + no);
      assert.strictEqual(got.json.item.owner, "パッド");
      // 未振り分けから抜けたので、ヘッダーの未振り分け件数（バッジの状態）も0に戻る
      const st = await cx.get("/api/items?health=1");
      assert.strictEqual(st.json.ok, true);
      await cx.del(no);
    } finally {
      childX.kill();
      await redisX.close();
    }
  });


  console.log("");
  console.log("passed " + passed + " / " + (passed + failures.length));
  if (failures.length) {
    console.log("FAILED:");
    for (const f of failures) console.log(" - " + f.name);
    process.exit(1);
  }
}

main().catch((e) => {
  console.error("テスト実行に失敗:", e);
  process.exit(1);
});
