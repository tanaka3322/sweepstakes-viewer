'use strict';
// サービスワーカー（スコープ /・public/sw.js を /sw.js で配信）
//  ・Web Push を受け取ったら、ホーム画面アイコンの赤丸バッジを「未振り分け」の件数に更新し、
//    通知バナーを出す（iOS Safari はサイレント更新ができず、showNotification が必須）。
//  ・アプリを開いているときはバッジを navigator.setAppBadge / clearAppBadge で同期する
//    （それは画面 public/index.html 側で行う）。
//  ・キャッシュは使わない（一覧の ETag/304 と Upstash の帯域節約はそのまま）。

self.addEventListener('install', function () {
  self.skipWaiting();
});

self.addEventListener('activate', function (event) {
  event.waitUntil(self.clients.claim());
});

// 件数（0以上の整数）を取り出す。無ければ null（バッジは触らない）。
function readCount(data) {
  if (!data || data.count === undefined || data.count === null) return null;
  const n = Number(data.count);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.floor(n);
}

// 赤丸バッジの更新。0件なら消す（clearAppBadge）。
function applyBadge(count) {
  if (count === null) return Promise.resolve();
  try {
    if (count > 0) {
      if (self.navigator && typeof self.navigator.setAppBadge === 'function') {
        return Promise.resolve(self.navigator.setAppBadge(count)).catch(function () {});
      }
      if (self.registration && typeof self.registration.setAppBadge === 'function') {
        return Promise.resolve(self.registration.setAppBadge(count)).catch(function () {});
      }
    } else {
      if (self.navigator && typeof self.navigator.clearAppBadge === 'function') {
        return Promise.resolve(self.navigator.clearAppBadge()).catch(function () {});
      }
      if (self.registration && typeof self.registration.clearAppBadge === 'function') {
        return Promise.resolve(self.registration.clearAppBadge()).catch(function () {});
      }
    }
  } catch (e) { /* バッジ非対応の環境では何もしない */ }
  return Promise.resolve();
}

self.addEventListener('push', function (event) {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch (e) {
    try { data = { body: event.data ? event.data.text() : '' }; } catch (e2) { data = {}; }
  }
  if (!data || typeof data !== 'object') data = {};
  const count = readCount(data);
  const title = typeof data.title === 'string' && data.title
    ? data.title
    : (count !== null ? '未振り分け ' + count + '件' : '懸賞リスト');
  const body = typeof data.body === 'string' && data.body
    ? data.body
    : (count !== null ? '未振り分けの件数が変わりました' : 'お知らせがあります');
  const url = typeof data.url === 'string' && data.url ? data.url : '/';
  const options = {
    body: body,
    icon: '/icons/icon-192.png',
    tag: typeof data.tag === 'string' && data.tag ? data.tag : 'sweep-unassigned',
    data: { url: url, count: count, ts: data.ts || Date.now() },
  };
  event.waitUntil((async function () {
    // iOS Safari の仕様上、サイレントでは更新できないので showNotification を必ず呼ぶ。
    // バッジは navigator.setAppBadge（0件なら clearAppBadge）で更新する。
    if (count !== null) await applyBadge(count);
    await self.registration.showNotification(title, options);
    // アプリを開いている画面にも件数を伝える（画面はバッジの同期と一覧の再読み込みに使う）
    try {
      const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const c of wins) {
        try { c.postMessage({ type: 'sweep-badge', count: count, url: url }); } catch (e) { /* ignore */ }
      }
    } catch (e) { /* ignore */ }
  })());
});

// 通知をタップしたら、開いている画面を前に出す（無ければ開く）
self.addEventListener('notificationclick', function (event) {
  event.notification.close();
  const data = event.notification.data || {};
  const target = typeof data.url === 'string' && data.url ? data.url : '/';
  event.waitUntil((async function () {
    try {
      const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const c of wins) {
        try {
          if (new URL(c.url).origin === self.location.origin) {
            if (typeof c.focus === 'function') await c.focus();
            if (typeof c.navigate === 'function') {
              try { await c.navigate(target); } catch (e) { /* ignore */ }
            }
            return;
          }
        } catch (e) { /* ignore */ }
      }
    } catch (e) { /* ignore */ }
    if (self.clients.openWindow) await self.clients.openWindow(target);
  })());
});
