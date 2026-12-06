// Service worker: installable app + instant shell.
//
// Strategy:
//  - precache the app shell (index.html + css/js) at install
//  - navigations: network-first, fall back to the cached shell (offline)
//  - static assets: cache-first
//  - API + /play: NEVER cached (auth'd tokens, range requests, live data)
// Bump this name on every release that changes static assets — the activate
// handler purges the old cache, so a stale SW cache can never outlive a deploy.
const CACHE = 'cinephile-v66';
// Versioned URLs to match what index.html actually requests (?v=20 for player) — precaching
// the bare paths instead used to guarantee a MISS at runtime (the SW would
// fetch /js/api.js?v=18 while holding /js/api.js), so the install downloaded
// every shell file twice.
// /vendor/hls.min.js is deliberately NOT precached: ~400 KB that no browse/
// search/home page needs — player.js lazy-loads it on the watch page, and that
// fetch is cached here at runtime (static assets are cache-first).
const SHELL = ['/', '/css/style.css?v=23', '/js/api.js?v=28', '/js/render.js?v=28', '/js/router.js?v=55', '/fonts/outfit-latin.woff2', '/manifest.webmanifest', '/icons/icon.svg'];
// /js/player.js and /js/torrent.js are intentionally NOT precached: they are
// only needed on detail/watch pages, so they are cached at runtime on first
// visit there (static assets below are cache-first).

// everything the app fetches from our own API — network only.
// (anime/* and collection/* are API data too — cache-first here would serve
// expired stream tokens / stale catalog rows forever.)
const NETWORK_ONLY = /^\/(?:play|downloads?|sources|servers|subtitles|dubs|search|info|sign|recent|trending|movies|tv|genre|top-imdb|anime|collection|health|movie\/embed|tv\/embed)(?:\/|\?|$)/;

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== self.location.origin) return; // pass external/CDN through
  if (NETWORK_ONLY.test(url.pathname)) return;

  if (e.request.mode === 'navigate') {
    // offline-capable shell: try network, fall back to cached page
    e.respondWith(
      fetch(e.request)
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put('/', copy));
          return res;
        })
        .catch(() => caches.match('/'))
    );
    return;
  }

  // static assets: cache-first, then network + store
  e.respondWith(
    caches.match(e.request).then(
      (hit) =>
        hit ||
        fetch(e.request).then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put(e.request, copy));
          }
          return res;
        })
    )
  );
});
