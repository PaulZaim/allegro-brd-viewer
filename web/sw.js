// SPDX-License-Identifier: GPL-3.0-or-later
//
// Offline cache for the app's own files. It never sees board files: those
// are read from disk by the page and parsed in a worker, with no fetch().
// scripts/stamp-sw.mjs fills in VERSION and FILES when the site is built.
const VERSION = '__VERSION__';
const FILES = __FILES__;
const CACHE = `brd-viewer-${VERSION}`;
const stamped = !VERSION.startsWith('__');

self.addEventListener('install', (e) => {
  if (!stamped) return;
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith('brd-viewer-') && k !== CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (!stamped || req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const hit = await cache.match(req, { ignoreSearch: true }) ||
      (req.mode === 'navigate' ? await cache.match('./', { ignoreSearch: true }) || await cache.match('index.html') : null);
    if (hit) return hit;
    // Not precached (pdf.js fonts, CMaps, decoders): fetch once, keep for offline.
    const res = await fetch(req);
    if (res.ok && res.type === 'basic') cache.put(req, res.clone());
    return res;
  })());
});
