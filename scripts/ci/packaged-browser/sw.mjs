const cacheName = 'maayo-m1-shell';
const files = ['old', 'new'].flatMap(edition =>
  ['', 'bootstrap.mjs', 'app.mjs', 'client.js', 'protocol.js', 'dexie.js'].map(file => '/' + edition + '/' + file));
self.addEventListener('install', event => event.waitUntil(caches.open(cacheName)
  .then(cache => cache.addAll(files)).then(() => self.skipWaiting())));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', event => {
  if (new URL(event.request.url).origin === self.location.origin && files.includes(new URL(event.request.url).pathname)) {
    event.respondWith(caches.open(cacheName).then(cache => cache.match(event.request, { ignoreSearch: event.request.mode === 'navigate' })));
  }
});
