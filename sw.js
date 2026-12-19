'use strict';
// Sert l'application depuis le cache (hors ligne) et la met à jour en arrière-plan :
// une nouvelle version mise en ligne apparaît à l'ouverture suivante.
const CACHE = 'recettes-v10';
const FILES = ['./', 'index.html', 'style.css', 'demarrage.js', 'logic.js', 'config.js', 'sync.js', 'lock.js', 'pdf.js', 'app.js', 'manifest.webmanifest',
  'icons/icon-180.png', 'icons/icon-192.png', 'icons/icon-512.png'];
const OLD = ['ancien.js', 'ancien.css']; // gardés seulement par les appareils qui s'en servent
const KNOWN = new Set([...FILES, ...OLD].map(f => new URL(f, self.registration.scope).href));

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE)
    .then(c => c.addAll(FILES.map(f => new Request(f, { cache: 'reload' }))))
    .then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k.startsWith('recettes-') && k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const url = e.request.url.split(/[?#]/)[0];
  if (e.request.method !== 'GET' || !KNOWN.has(url)) return;
  const fresh = fetch(url, { cache: 'no-cache' }).then(async res => {
    if (res.ok && !res.redirected) await (await caches.open(CACHE)).put(url, res.clone());
    return res;
  });
  e.waitUntil(fresh.catch(() => {}));
  e.respondWith(caches.open(CACHE).then(c => c.match(url)).then(hit => hit || fresh));
});
