"use strict";
// テスト用サーバー：本物の Web Push は送らず、送るはずだった内容をファイルに記録する。
//   ・SWEEP_PUSH_CAPTURE_FILE … 1行1件の JSONL で { endpoint, body, options } を追記
//   ・endpoint に "/gone" を含む購読 … 410 Gone を返したことにする（購読の自動削除の確認）
//   ・endpoint に "/fail" を含む購読 … 500 を返したことにする（全滅時は notified を進めない確認）
// それ以外は本物の server.js をそのまま動かす。
const fs = require("fs");
const push = require("../lib/push");

const capture = process.env.SWEEP_PUSH_CAPTURE_FILE || "";
push.setSenderForTest(async (sub, bodyText, options) => {
  const endpoint = String((sub && sub.endpoint) || "");
  if (endpoint.includes("/gone")) {
    const e = new Error("push service returned 410");
    e.statusCode = 410;
    throw e;
  }
  if (endpoint.includes("/fail")) {
    const e = new Error("push service returned 500");
    e.statusCode = 500;
    throw e;
  }
  if (capture) {
    let body = bodyText;
    try { body = JSON.parse(bodyText); } catch (e) { /* keep text */ }
    fs.appendFileSync(capture, JSON.stringify({ endpoint, body, options }) + "\n");
  }
  return { statusCode: 201 };
});

require("../server");
