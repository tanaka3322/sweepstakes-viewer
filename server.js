// ローカル検証用サーバー（本番は Vercel：public を静的配信し、api/ を Serverless Function として動かす）
//
//   KV_REST_API_URL=... KV_REST_API_TOKEN=... node server.js
//   → http://localhost:3211
//
// DBの環境変数が無いと /api/items は 500（db_not_configured）を返す。
const http = require("http");
const fs = require("fs");
const path = require("path");
const root = path.join(__dirname, "public");
const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".json": "application/json; charset=utf-8", ".css": "text/css; charset=utf-8", ".png": "image/png" };

const itemsIndex = require("./api/items/index");
const itemsOne = require("./api/items/[no]");
const itemsBulk = require("./api/items/bulk");
const counterApi = require("./api/counter");
const pushKey = require("./api/push/key");
const pushSubscribe = require("./api/push/subscribe");
const pushTest = require("./api/push/test");
const maintenanceEvidence = require("./api/maintenance/evidence");

// Vercel のファイル配置に合わせた簡易ルーティング
//   /api/items        → api/items/index.js
//   /api/items/bulk   → api/items/bulk.js（静的な名前が優先）
//   /api/items/<no>   → api/items/[no].js
function route(pathname) {
  if (pathname === "/api/items" || pathname === "/api/items/") return { handler: itemsIndex, params: {} };
  if (pathname === "/api/items/bulk") return { handler: itemsBulk, params: {} };
  if (pathname === "/api/counter" || pathname === "/api/counter/") return { handler: counterApi, params: {} };
  if (pathname === "/api/push/key" || pathname === "/api/push/key/") return { handler: pushKey, params: {} };
  if (pathname === "/api/push/subscribe" || pathname === "/api/push/subscribe/") return { handler: pushSubscribe, params: {} };
  if (pathname === "/api/push/test" || pathname === "/api/push/test/") return { handler: pushTest, params: {} };
  if (pathname === "/api/maintenance/evidence" || pathname === "/api/maintenance/evidence/") return { handler: maintenanceEvidence, params: {} };
  const m = pathname.match(/^\/api\/items\/([^/]+)\/?$/);
  if (m) return { handler: itemsOne, params: { no: decodeURIComponent(m[1]) } };
  return null;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || "/", "http://localhost");
  const hit = route(url.pathname);
  if (hit) {
    let raw = "";
    const chunks = [];
    req.on("data", (c) => { chunks.push(c); });
    req.on("end", () => {
      // 大きい本文（全件投入など）でマルチバイト文字が境目で壊れないように、
      // いったんバイト列で集めてから文字列にする。
      raw = chunks.length ? Buffer.concat(chunks).toString("utf8") : "";
      const query = Object.assign(Object.fromEntries(url.searchParams.entries()), hit.params);
      let body = {};
      if (raw) { try { body = JSON.parse(raw); } catch (e) { body = raw; } }
      res.status = (code) => { res.statusCode = code; return res; };
      res.json = (obj) => { res.setHeader("Content-Type", "application/json; charset=utf-8"); res.end(JSON.stringify(obj)); return res; };
      Promise.resolve(hit.handler({ method: req.method, headers: req.headers, query, body, url: req.url }, res))
        .catch((e) => { if (!res.headersSent) { res.statusCode = 500; res.end(JSON.stringify({ ok: false, error: String(e) })); } });
    });
    return;
  }
  const p = url.pathname === "/" ? "/index.html" : url.pathname;
  const file = path.join(root, p);
  if (!file.startsWith(root) || !fs.existsSync(file)) { res.writeHead(404); res.end("not found"); return; }
  const headers = { "Content-Type": types[path.extname(file)] || "application/octet-stream", "Cache-Control": "no-store" };
  // サービスワーカーはスコープ / で使う
  if (p === "/sw.js") headers["Service-Worker-Allowed"] = "/";
  res.writeHead(200, headers);
  fs.createReadStream(file).pipe(res);
});

server.listen(Number(process.env.PORT) || 3211, () => console.log("http://localhost:" + (Number(process.env.PORT) || 3211)));
