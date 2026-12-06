// Thin client for the Cinephile API.
//
// Free load balancer: every call tries same-origin first, then the mirror
// backend. Either deployment can die and the app keeps working — no LB server
// to host, no request caps, nothing to pay. The winner is pinned per day so
// repeat calls reuse warm caches instead of flapping. (/sign stays
// same-origin by design — see player.js.)
const API = (() => {
  // One-time store rename (myflixerz-* -> cinephile-*): keeps resume
  // positions, volume, and prefs across the rebrand.
  try {
    const pairs = [
      ['myflixerz-progress', 'cinephile-progress'],
      ['myflixerz-volume', 'cinephile-volume'],
      ['myflixerz-quality', 'cinephile-quality'],
      ['myflixerz-audio', 'cinephile-audio'],
      ['myflixerz-subtitle', 'cinephile-subtitle'],
      ['myflixerz-subsync', 'cinephile-subsync'],
      ['myflixerz-api-base', 'cinephile-api-base'],
    ];
    for (const [o, n] of pairs) {
      if (localStorage.getItem(n) === null) {
        const v = localStorage.getItem(o);
        if (v !== null) {
          try {
            localStorage.setItem(n, v);
          } catch {}
        }
      }
    }
  } catch {}
  // Single-URL front (hides backend hostnames in normal operation); direct
  // mirrors are the fallback if the proxy itself ever fails.
  const API_PROXY = 'https://cinephile-api.cinephilia-areana.workers.dev';
  const MIRRORS = ['https://cinephilia.in', 'https://cinephile-areana.pages.dev'];
  // Bump when subtitle/dub server logic changes: the edge caches /subtitles
  // and /dubs for an hour, so a new query param is what guarantees a fresh
  // response after a deploy instead of a stale cached track list.
  const ENRICH_CACHE_V = '2';
  const PIN_KEY = 'cinephile-api-base';
  const PIN_TTL = 24 * 60 * 60 * 1000;

  function bases() {
    const sameOrigin = (typeof location !== 'undefined' && location.origin) || '';
    const host = (typeof location !== 'undefined' && location.hostname) || '';
    const isLocal = /^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])$/i.test(host) || /:(5173|3000|3001|8000|8080)$/.test(host);
    const direct = [sameOrigin, ...MIRRORS.filter((mirror) => mirror !== sameOrigin)].filter(Boolean);
    // Local dev (localhost:3000): your working tree has uncommitted provider
    // fixes the deployed cloud backends don't have yet — so same-origin goes
    // FIRST here. In production the proxy stays first (hides backend hosts).
    const list = isLocal
      ? [...direct.filter((base) => base !== API_PROXY), API_PROXY]
      : [API_PROXY, ...direct.filter((base) => base !== API_PROXY)];
    let pinned = '';
    try {
      const stored = localStorage.getItem(PIN_KEY);
      if (stored) {
        const { base, savedAt } = JSON.parse(stored);
        if (base && Date.now() - savedAt < PIN_TTL) pinned = base;
      }
    } catch {}
    // A stale pin to the cloud proxy (saved by an older session) must not
    // override the local-first order on localhost — the deployed backends
    // may be behind this working tree.
    if (isLocal && pinned && pinned !== sameOrigin) pinned = '';
    if (pinned && pinned !== list[0]) return [pinned, ...list.filter((base) => base !== pinned)];
    return list;
  }

  function pin(base) {
    try {
      localStorage.setItem(PIN_KEY, JSON.stringify({ base, savedAt: Date.now() }));
    } catch {}
  }

  // ---- Stale-While-Revalidate (SWR) catalog cache -------------------------
  // Repeat tab/page navigation paints instantly from memory/sessionStorage
  // while a fresh copy is fetched in the background. ONLY catalog/info routes
  // are cacheable: live playback + search routes must always hit the network
  // (signed stream URLs expire, and search results are user-specific).
  const SWR_CACHE = new Map(); // path -> { data, ts }
  const SWR_FRESH_MS = 5 * 60 * 1000;
  const SWR_STALE_MS = 30 * 60 * 1000;
  const SWR_MAX = 80;
  const SWR_PATH_RE = /^\/(?:trending|recent|top-imdb|movies|tv|genre|info|collection|anime\/(?:trending|popular|top|info))(?:\/|\?|$)/;

  function swrKey(path) {
    return 'ca-swr:' + path;
  }
  function swrRead(path) {
    let hit = SWR_CACHE.get(path);
    if (!hit) {
      try {
        const stored = sessionStorage.getItem(swrKey(path));
        if (stored) {
          const parsed = JSON.parse(stored);
          if (parsed && parsed.data !== undefined && Date.now() - parsed.ts <= SWR_STALE_MS) {
            hit = { data: parsed.data, ts: parsed.ts };
            SWR_CACHE.set(path, hit);
          }
        }
      } catch (e) {}
    }
    if (!hit) return null;
    if (Date.now() - hit.ts > SWR_STALE_MS) {
      SWR_CACHE.delete(path);
      try { sessionStorage.removeItem(swrKey(path)); } catch (e) {}
      return null;
    }
    return hit;
  }
  function swrWrite(path, data) {
    const entry = { data, ts: Date.now() };
    SWR_CACHE.set(path, entry);
    // oldest-first eviction (Map preserves insertion order)
    if (SWR_CACHE.size > SWR_MAX) SWR_CACHE.delete(SWR_CACHE.keys().next().value);
    try {
      sessionStorage.setItem(swrKey(path), JSON.stringify(entry));
    } catch (e) {
      // quota or privacy mode — memory cache still works
    }
  }

  // Concurrent identical requests (hover prefetch + click, two rows asking
  // for the same list) share ONE network round-trip.
  const inflight = new Map();

  async function fetchFresh(path, opts = {}) {
    const signal = opts.signal;
    let lastError = null;
    for (const base of bases()) {
      if (signal && signal.aborted) throw new DOMException('Aborted', 'AbortError');
      let response;
      try {
        response = await fetch(base + path, signal ? { signal } : {});
      } catch (error) {
        if (signal && signal.aborted) throw error; // typed-ahead — never fail over
        lastError = error; // network down / backend dead -> try next mirror
        continue;
      }
      if (response.ok) {
        // /sources answers HTTP 200 even when every provider died upstream
        // ({sources: []}). That is NOT success — a stale cloud deploy behind
        // this working tree would otherwise get pinned and playback dies.
        // Parse first, then fail over to the next base on empty.
        let body = null;
        try {
          body = await response.json();
        } catch (e) {
          lastError = new Error('Bad JSON from ' + base);
          continue;
        }
        const wantsSources = typeof path === 'string' && path.startsWith('/sources/');
        if (wantsSources && body && Array.isArray(body.sources) && body.sources.length === 0) {
          lastError = new Error('No sources on ' + base);
          continue;
        }
        pin(base);
        return body;
      }
      // 429/5xx may succeed on the mirror; 4xx will fail everywhere — stop.
      if (response.status !== 429 && response.status < 500) {
        let message = `HTTP ${response.status}`;
        try {
          const body = await response.json();
          if (body.error) message = body.error;
        } catch (e) {}
        throw new Error(message);
      }
      try {
        const body = await response.json();
        lastError = new Error((body && body.error) || `HTTP ${response.status}`);
      } catch (e) {
        lastError = new Error(`HTTP ${response.status}`);
      }
    }
    throw lastError || new Error('All API backends failed');
  }

  async function get(path, opts = {}) {
    const cacheable = !opts.signal && typeof path === 'string' && SWR_PATH_RE.test(path);
    if (!cacheable) return fetchFresh(path, opts);

    const hit = swrRead(path);
    if (hit) {
      // Fresh: return immediately. Stale: return immediately AND refresh in the
      // background (deduped through the same in-flight map).
      if (Date.now() - hit.ts > SWR_FRESH_MS && !inflight.has(path)) {
        const bg = fetchFresh(path)
          .then((data) => {
            swrWrite(path, data);
            return data;
          })
          .catch(() => {})
          .finally(() => inflight.delete(path));
        inflight.set(path, bg);
      }
      return hit.data;
    }

    if (inflight.has(path)) return inflight.get(path);
    const request = fetchFresh(path, opts)
      .then((data) => {
        swrWrite(path, data);
        return data;
      })
      .finally(() => inflight.delete(path));
    inflight.set(path, request);
    return request;
  }

  return {
    get,
    search: (query, page = 1) => get(`/search?query=${encodeURIComponent(query)}&page=${page}`),
    info: (mediaId) => get(`/info/${mediaId}`),
    sources: (mediaId, episodeId = '1-1', server = null, skip = []) => {
      const params = new URLSearchParams({ mediaId });
      if (server) params.set('server', server);
      if (skip && skip.length) params.set('skip', skip.join(','));
      return get(`/sources/${episodeId}?${params}`);
    },
    // subtitle tracks — fired in parallel with sources(); result attaches late
    subtitles: (mediaId, episodeId = '1-1') =>
      get(`/subtitles/${episodeId}?${new URLSearchParams({ mediaId, v: ENRICH_CACHE_V })}`),
    servers: (mediaId = 'movie/1', episodeId = '1-1') =>
      get(`/servers/${encodeURIComponent(episodeId)}?mediaId=${encodeURIComponent(mediaId)}`),
    // Per-title availability probe (which servers actually have a source for
    // THIS title). Cached server-side for a short TTL; used to annotate/prune
    // the server picker when the user wants to switch sources.
    probeServers: (mediaId, episodeId = '1-1') =>
      get(`/servers/${encodeURIComponent(episodeId)}?mediaId=${encodeURIComponent(mediaId)}&probe=1`),
    dubs: (mediaId, episodeId = '1-1') => get(`/dubs/${episodeId}?mediaId=${mediaId}&v=${ENRICH_CACHE_V}`),
    row: (kind) => get(`/${kind}`),
    browse: (kind, page = 1) => get(`/${kind}?page=${page}`),
    genre: (genre, page = 1) => get(`/genre/${encodeURIComponent(genre)}?page=${page}`),
    topImdb: (type = 'all', page = 1) => get(`/top-imdb?type=${type}&page=${page}`),
    imdb75: (page = 1) => get(`/top-imdb?type=movie&page=${page}&minVote=7.5`),
    // Franchise collection (movies) — all parts in release-date order.
    collection: (id) => get(`/collection/${encodeURIComponent(id)}`),
    // Anime section — separate catalog (AniList ids + MAL-keyed streams),
    // never mixed with the TMDB movie/TV routes above.
    anime: {
      trending: (page = 1) => get(`/anime/trending?page=${page}`),
      popular: (page = 1) => get(`/anime/popular?page=${page}`),
      top: (page = 1) => get(`/anime/top?page=${page}`),
      search: (q, page = 1) => get(`/anime/search?q=${encodeURIComponent(q)}&page=${page}`),
      info: (id) => get(`/anime/info/${id}`),
      sources: (malId, ep = 1, dub = false) => get(`/anime/sources/${malId}?ep=${ep}${dub ? '&dub=1' : ''}`),
    },
  };
})();

// Upgrade a TMDB w500 URL to a bigger rendition.
//
// IMPORTANT: this used to jump straight to /original/, which is the source
// master — real backdrops are 300KB-2MB there, and router.js paints this URL
// as the (blurred, full-bleed) hero background of every detail page. /w1280 is
// visually identical behind a blurred backdrop at ~5x less bandwidth.
// Only upgrades paths that are already w500; anything else is returned as-is.
function hiRes(path) {
  return path ? path.replace('/w500/', '/w1280/') : null;
}
