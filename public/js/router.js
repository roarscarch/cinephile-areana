// Cinephile frontend: hash router, search, views.
(() => {
  const view = document.getElementById('view');
  const toast = document.getElementById('toast');
  const navLinks = document.getElementById('navLinks');
  const searchInput = document.getElementById('navSearch');
  const searchDropdown = document.getElementById('searchDropdown');

  const GENRES = ['Action', 'Adventure', 'Comedy', 'Crime', 'Drama', 'Fantasy', 'Horror', 'Mystery', 'Romance', 'Sci-Fi', 'Thriller', 'War'];
  // Deployment config is injected by the server. Mirrors keep share links on
  // the canonical host while playback uses the configured Worker; local dev
  // falls back to the app's own same-origin /play route.
  const CFG = (typeof window !== 'undefined' && window.__CFG__) || {};
  const SHARE_ORIGIN = String(CFG.shareOrigin || location.origin).replace(/\/$/, '');
  const PLAY_PROXY_BASE = String(CFG.playProxyBase || '').replace(/\/$/, '');
  // Per-title server availability probe results, cached in memory for a short
  // TTL (page session). Kept out of localStorage — this is "which servers have
  // a source for THIS title right now", not a permanent record.
  const TITLE_PROBE_TTL_MS = 10 * 60 * 1000;
  const titleProbeCache = new Map(); // `${mediaId}|${episodeId}` -> { exp, value }
  async function probeTitleServers(mediaId, episodeId) {
    const key = `${mediaId}|${episodeId}`;
    const hit = titleProbeCache.get(key);
    if (hit && hit.exp > Date.now()) return hit.value;
    const value = await API.probeServers(mediaId, episodeId);
    titleProbeCache.set(key, { exp: Date.now() + TITLE_PROBE_TTL_MS, value });
    return value;
  }
  // Markup helpers live in render.js — shared with the server's SSR pass so
  // pre-rendered HTML and client-rendered HTML can never drift apart.
  const {
    card,
    animeCard,
    grid,
    skeletonRow,
    rowWithArrows,
    escapeHtml,
    homeView,
    TYPE_LABEL,
    posterImg,
    rankedCard,
    wideCard,
    bentoContent,
    spotlightHero,
    pickCard,
  } = Render;

  // ---------------- helpers ----------------
  function el(html) {
    const t = document.createElement('template');
    t.innerHTML = html.trim();
    return t.content.firstElementChild;
  }

  function toastMsg(msg) {
    toast.textContent = msg;
    toast.hidden = false;
    clearTimeout(toast._t);
    toast._t = setTimeout(() => (toast.hidden = true), 2600);
  }

  // hls.js (~400KB) loads only when a watch page opens; browse/search pages
  // never pay for it. Self-hosted (public/vendor) so it never depends on a
  // third-party CDN — served by our own Express + cached by the service worker.
  let hlsPromise = null;
  function loadHls() {
    if (window.Hls) return Promise.resolve();
    if (!hlsPromise) {
      hlsPromise = new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = '/vendor/hls.min.js';
        s.onload = () => resolve();
        s.onerror = () => {
          hlsPromise = null; // allow retry
          reject(new Error('hls.js failed to load'));
        };
        document.head.appendChild(s);
      });
    }
    return hlsPromise;
  }

  function scrollTop() {
    window.scrollTo({ top: 0 });
    updateNavScroll();
  }

  // ---- lazy playback scripts ------------------------------------------------
  // player.js (~58 KB) and torrent.js (~4 KB) used to be blocking <script> tags
  // on every page. They are only needed on detail (warm-up) and watch pages,
  // so inject them on demand and reuse the same promise thereafter.
  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const existing = document.querySelector(`script[data-lazy="${src}"]`);
      if (existing) {
        if (existing.dataset.loaded === '1') return resolve();
        existing.addEventListener('load', () => resolve());
        existing.addEventListener('error', () => reject(new Error('Failed to load ' + src)));
        return;
      }
      const s = document.createElement('script');
      s.src = src;
      s.async = true;
      s.dataset.lazy = src;
      s.addEventListener('load', () => {
        s.dataset.loaded = '1';
        resolve();
      });
      s.addEventListener('error', () => {
        s.remove();
        reject(new Error('Failed to load ' + src));
      });
      document.head.appendChild(s);
    });
  }

  let playerPromise = null;
  function loadPlayer() {
    if (window.Player) return Promise.resolve();
    if (!playerPromise) {
      playerPromise = Promise.all([
        loadScript('/js/player.js?v=43'),
        loadScript('/js/torrent.js?v=2').catch(() => {}),
      ]).catch((err) => {
        playerPromise = null; // allow retry after a transient failure
        throw err;
      });
    }
    return playerPromise;
  }

  // ---- watchlist (localStorage, per-user, no backend) ----
  const WL_KEY = 'cinephile-watchlist';
  const WL_MAX = 100;
  function getWatchlist() {
    try {
      const list = JSON.parse(localStorage.getItem(WL_KEY) || '[]');
      return Array.isArray(list) ? list : [];
    } catch (e) {
      return [];
    }
  }
  function inWatchlist(mediaId) {
    return getWatchlist().some((w) => w.id === mediaId);
  }
  // Returns true if now saved, false if removed.
  function toggleWatchlist(entry) {
    let list = getWatchlist().filter((w) => w.id !== entry.id);
    let saved = false;
    if (list.length === getWatchlist().length) {
      list.unshift({ id: entry.id, title: entry.title || 'Untitled', image: entry.image || '', releaseDate: entry.releaseDate || '', type: entry.type });
      saved = true;
    }
    try {
      localStorage.setItem(WL_KEY, JSON.stringify(list.slice(0, WL_MAX)));
    } catch (e) {}
    return saved;
  }
  function fillWatchlistRow() {
    const items = getWatchlist();
    const section = view.querySelector('#wlSection');
    if (!section) return;
    if (!items.length) {
      section.hidden = true;
      return;
    }
    section.hidden = false;
    section.querySelector('.row-wrap').outerHTML = rowWithArrows(items.map(card).join(''));
    bindRowArrows(section);
    bindCards(section);
  }

  // ---- watch history row (everything played, newest first) ----
  // Hide every title that is already shown in Continue Watching, so the two
  // rows never duplicate a poster. (Continue = what you're mid-way through;
  // History = everything else you've watched, with timestamps.)
  function fillHistoryRow(activeItems = []) {
    const active = new Set(activeItems.map((item) => item.id));
    const hwItems = (() => {
      try {
        const raw = JSON.parse(localStorage.getItem('cinephile-history') || '[]');
        return Array.isArray(raw) ? raw : [];
      } catch (error) {
        return [];
      }
    })().filter((entry) => !active.has(entry.id));
    const hwSection = view.querySelector('#hwSection');
    if (!hwSection) return;
    if (!hwItems.length) {
      hwSection.hidden = true;
      return;
    }
    const relativeTime = (timestamp) => {
      const minutes = Math.floor((Date.now() - (timestamp || 0)) / 60000);
      if (minutes < 1) return 'just now';
      if (minutes < 60) return `${minutes}m ago`;
      const hours = Math.floor(minutes / 60);
      if (hours < 24) return `${hours}h ago`;
      const days = Math.floor(hours / 24);
      return days === 1 ? 'yesterday' : `${days}d ago`;
    };
    hwSection.hidden = false;
    hwSection.querySelector('.row-wrap').outerHTML = rowWithArrows(
      hwItems.slice(0, 15).map((entry) => {
        const [type, id] = String(entry.id || '').split('/');
        const resumeEp = entry.episodeId || '1-1';
        return card({
          id: entry.id,
          href: type === 'tv' ? `/watch/${type}/${id}/${resumeEp}` : `/watch/${type}/${id}`,
          title: entry.title || 'Untitled',
          image: entry.image || '',
          releaseDate: '',
          type,
          subtitle: type === 'tv' ? `${epLabel(resumeEp)} · ${relativeTime(entry.t)}` : relativeTime(entry.t),
        });
      }).join('')
    );
    bindRowArrows(hwSection);
    bindCards(hwSection);
  }

  // ---- taste row ("Because you watched"): genre affinity from local
  // history, picks from genre rows. All on-device, no accounts. Affinity is
  // recomputed weekly (8 cached /info calls max); picks refresh per visit
  // (2 edge-cached genre calls). Watched/saved titles are excluded.
  const TASTE_KEY = 'cinephile-taste';
  const TASTE_TTL = 7 * 24 * 60 * 60 * 1000;
  function readTaste() {
    try {
      const cached = JSON.parse(localStorage.getItem(TASTE_KEY) || 'null');
      if (cached && Date.now() - (cached.ts || 0) < TASTE_TTL) return cached;
    } catch (e) {}
    return null;
  }
  async function computeTaste(historyItems) {
    const recent = historyItems.slice(0, 8);
    const counts = {};
    const firstSeen = {};
    await Promise.all(
      recent.map(async (entry) => {
        try {
          const info = await API.info(entry.id);
          for (const genre of info.genres || []) {
            counts[genre] = (counts[genre] || 0) + 1;
            if (!(genre in firstSeen)) firstSeen[genre] = entry.title || '';
          }
        } catch (e) {}
      })
    );
    const top = Object.entries(counts)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 2)
      .map(([genre]) => genre);
    const taste = { genres: top, title: firstSeen[top[0]] || '', ts: Date.now() };
    try {
      localStorage.setItem(TASTE_KEY, JSON.stringify(taste));
    } catch (e) {}
    return taste;
  }
  async function fillTasteRow() {
    const section = view.querySelector('#tasteSection');
    if (!section) return;
    let historyItems = [];
    try {
      const raw = JSON.parse(localStorage.getItem('cinephile-history') || '[]');
      if (Array.isArray(raw)) historyItems = raw;
    } catch (e) {}
    if (historyItems.length < 2) {
      section.hidden = true;
      return;
    }
    try {
      const taste = readTaste() || (await computeTaste(historyItems));
      if (!taste.genres.length) {
        section.hidden = true;
        return;
      }
      const seen = new Set();
      for (const key of Object.keys(JSON.parse(localStorage.getItem('cinephile-progress') || '{}'))) {
        const parts = String(key).split('/');
        if (parts.length >= 2) seen.add(`${parts[0]}/${parts[1]}`);
      }
      for (const entry of historyItems) seen.add(entry.id);
      for (const saved of getWatchlist()) seen.add(saved.id);
      const lists = await Promise.all(taste.genres.map((genre) => API.genre(genre).catch(() => null)));
      const pooled = new Map();
      for (const list of lists) {
        for (const item of (list && list.results) || []) {
          if (!item.id || seen.has(item.id) || pooled.has(item.id)) continue;
          pooled.set(item.id, item);
        }
      }
      const picks = [...pooled.values()].sort((a, b) => (b.rating || 0) - (a.rating || 0)).slice(0, 12);
      if (!picks.length) {
        section.hidden = true;
        return;
      }
      section.hidden = false;
      const titleEl = section.querySelector('#tasteTitle');
      if (titleEl) titleEl.textContent = taste.title ? `Because you watched ${taste.title}` : 'Picked for you';
      section.querySelector('.row-wrap').outerHTML = rowWithArrows(picks.map(card).join(''));
      bindRowArrows(section);
      bindCards(section);
    } catch (e) {
      section.hidden = true;
    }
  }

  // ---- continue watching (from saved watch positions) ----
  function fmtTime(totalSeconds) {
    const floored = Math.max(0, Math.floor(totalSeconds || 0));
    const hours = Math.floor(floored / 3600), minutes = Math.floor((floored % 3600) / 60), seconds = floored % 60;
    return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}` : `${minutes}:${String(seconds).padStart(2, '0')}`;
  }

  function continueWatchingItems() {
    try {
      const progressMap = JSON.parse(localStorage.getItem('cinephile-progress') || '{}');
      // One card per SERIES/movie: TV progress is keyed per mediaId (`tv/1396`)
      // with the latest episodeId inside, so a show never fans out into
      // E1/E2/E3… cards. Legacy per-episode keys (`tv/1396/1-1`) are merged in
      // below so old saves collapse into one card too (latest watch wins).
      const grouped = new Map(); // mediaKey -> { entry, episodeId }
      const trackEntry = (mediaKey, episodeId, entry) => {
        if (!entry || !(entry.pos > 30) || (entry.dur && entry.dur - entry.pos <= 15)) return;
        const leading = grouped.get(mediaKey);
        if (!leading || (entry.t || 0) >= (leading.entry.t || 0)) grouped.set(mediaKey, { entry, episodeId });
      };
      for (const [storageKey, entry] of Object.entries(progressMap)) {
        const parts = String(storageKey).split('/');
        if (parts.length < 2) continue;
        if (parts[0] === 'tv' && parts.length >= 4) {
          // new shape: `tv/1396` + entry.episodeId
          trackEntry(`${parts[0]}/${parts[1]}`, entry.episodeId || parts.slice(2).join('-'), entry);
        } else if (parts[0] === 'tv' && parts.length === 3) {
          // legacy shape: `tv/1396/1-1`
          trackEntry(`${parts[0]}/${parts[1]}`, parts[2], entry);
        } else {
          // movies (or anything else): one card per key as before
          trackEntry(storageKey, entry.episodeId || '1-1', entry);
        }
      }
      return [...grouped.entries()]
        .map(([mediaKey, { entry, episodeId }]) => {
          const [type, id] = mediaKey.split('/');
          const resumeEp = episodeId || entry.episodeId || '1-1';
          return {
            id: mediaKey,
            episodeId: resumeEp,
            href: type === 'tv' ? `/watch/${type}/${id}/${resumeEp}` : `/watch/${type}/${id}`,
            title: entry.title || 'Continue watching',
            image: entry.image || '',
            releaseDate: '',
            type,
            // TV badge: which episode this card resumes from (S1 · E4)
            subtitle: type === 'tv' ? epLabel(resumeEp) : '',
            progress: entry.dur ? Math.round((entry.pos / entry.dur) * 100) : 0,
            _t: entry.t || 0,
          };
        })
        .sort((a, b) => b._t - a._t)
        .slice(0, 10);
    } catch (error) {
      return [];
    }
  }

  // '1-1' → 'S1 · E1' (tolerates 's1e1', '1/1' shapes too)
  function epLabel(ep) {
    const parsed = String(ep || '').match(/^(?:s)?(\d+)(?:e|[-/])(\d+)$/i);
    return parsed ? `S${parsed[1]} · E${parsed[2]}` : String(ep || '');
  }

  // Session-scoped prefetch map: route href → in-flight fetch promise.
  // NOTHING is stored or persisted — this is pure request-ahead. A hover
  // (desktop) or touch (mobile) starts the request early; when the click
  // actually happens the view awaits the SAME promise instead of paying
  // another network round-trip. Failures self-remove so a retry works.
  const prefetchMap = new Map();

  function startPrefetch(href, loader) {
    if (!href || prefetchMap.has(href)) return prefetchMap.get(href);
    const promise = Promise.resolve(loader()).catch(() => {
      prefetchMap.delete(href);
      throw new Error('prefetch failed: ' + href);
    });
    promise.catch(() => {}); // never surface "unhandled" when nobody consumes it
    prefetchMap.set(href, promise);
    // Tiny session cap — prefetched-but-never-clicked entries evict oldest-first.
    if (prefetchMap.size > 24) prefetchMap.delete(prefetchMap.keys().next().value);
    return promise;
  }

  function takePrefetch(href) {
    const promise = prefetchMap.get(href);
    if (promise) prefetchMap.delete(href);
    return promise || null;
  }

  // ONLY /info is prefetched on hover. Pulling /sources here too used to launch
  // the extractor's full auto-race (every provider across both families, up to
  // an 8s probe window per title) for any card the cursor merely crossed, and
  // those resolves fight the real click for upstream connections — the actual
  // playback start gets SLOWER. /info is one cached TMDB lookup; it's all the
  // "instant detail page" benefit we want.
  function prefetchMedia(href) {
    if (!href || prefetchMap.has(href)) return;
    const routeMatch = href.match(/^\/(movie|tv)\/(\d+)/);
    if (routeMatch) startPrefetch(href, () => API.info(`${routeMatch[1]}/${routeMatch[2]}`));
    else if (/^\/anime\/[\w-]+/.test(href)) startPrefetch(href, () => API.anime.info(href.split('/')[2]));
  }

  // O(1) event delegation: ONE listener on #view handles every card, row arrow
  // and hero thumbnail — including rows hydrated later. These two helpers used
  // to attach per-element listeners on every hydration pass (4-6x duplicates
  // per row); they are intentionally no-ops now and kept for call-site
  // compatibility.
  function bindCards() {}
  function bindRowArrows() {}

  // While the browser is idle on the home page, quietly request page 1 of each
  // nav destination (Movies / TV / Top Rated / IMDb 7.5+ / Anime rows) so the
  // first tap on a nav link paints instantly. Skipped on save-data / very slow
  // connections — this is a convenience, not a necessity.
  function idlePrefetchNavRoutes() {
    try {
      const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
      if (conn && (conn.saveData || /(^|\b)2g\b/i.test(conn.effectiveType || ''))) return;
    } catch (e) {}
    const routes = [
      ['/movies', () => API.browse('movies')],
      ['/tv-shows', () => API.browse('tv')],
      ['/top-rated', () => API.topImdb('all')],
      ['/imdb75', () => API.imdb75()],
      ['/anime', () => API.anime.trending()],
    ];
    const run = () => routes.forEach(([href, loader]) => startPrefetch(href, loader));
    if (window.requestIdleCallback) requestIdleCallback(run, { timeout: 4000 });
    else setTimeout(run, 1200);
  }

  // (bindRowArrows is a no-op above — delegated listener handles arrows.)
  view.addEventListener('click', (e) => {
    const voteBtn = e.target.closest('.pick-vote');
    if (voteBtn) { e.stopPropagation(); votePick(voteBtn); return; }
    if (e.target.closest('#pickAddBtn')) { openRecommend(null); return; }
    const arrow = e.target.closest('.row-arrow');
    if (arrow) {
      const row = arrow.closest('.row-wrap')?.querySelector('.row');
      if (row) row.scrollBy({ left: arrow.classList.contains('prev') ? -560 : 560, behavior: 'smooth' });
      return;
    }
    const thumb = e.target.closest('.spot-thumb');
    if (thumb) {
      selectSpotlight(Number(thumb.dataset.spotIdx) || 0);
      return;
    }
    const cardEl = e.target.closest('.card[data-href]');
    if (cardEl) navigate(cardEl.dataset.href);
  });
  // Hover/touch prefetch (delegated, bubbling events).
  view.addEventListener('mouseover', (e) => {
    const cardEl = e.target.closest('.card[data-href]');
    if (cardEl && !cardEl.dataset.prefetched) {
      cardEl.dataset.prefetched = '1';
      prefetchMedia(cardEl.dataset.href);
    }
  });
  view.addEventListener('touchstart', (e) => {
    const cardEl = e.target.closest('.card[data-href]');
    if (cardEl && !cardEl.dataset.prefetched) {
      cardEl.dataset.prefetched = '1';
      prefetchMedia(cardEl.dataset.href);
    }
  }, { passive: true });

  // ---------------- home spotlight hero ----------------
  let spotlightState = null;
  let spotlightTimer = null;

  function spotlightMeta(item) {
    const pills = [];
    if (item.year) pills.push(`<span class="spot-pill">${escapeHtml(String(item.year).slice(0, 4))}</span>`);
    if (item.rating) pills.push(`<span class="spot-pill rating">★ ${Number(item.rating).toFixed(1)}</span>`);
    pills.push('<span class="spot-pill hd">HD</span>');
    if (item.type === 'movie' || item.type === 'tv') pills.push(`<span class="spot-pill">${TYPE_LABEL[item.type]}</span>`);
    return pills.join('');
  }

  function normalizeSpotItems(items) {
    return (items || []).filter(Boolean).slice(0, 5).map((it) => {
      const [type, id] = String(it.id || '').split('/');
      const href = it.href || `/${type}/${id}`;
      return {
        title: it.title || '',
        image: String(it.cover || it.image || '').replace('/w500/', '/w1280/'),
        poster: String(it.image || it.cover || ''),
        description: it.description || it.subtitle || 'Now streaming on Cinephiles Areana.',
        rating: it.rating || 0,
        year: it.releaseDate || it.year || '',
        href,
        watch: type === 'movie' || type === 'tv' ? `/watch/${type}/${id}` : href,
        type,
      };
    });
  }

  function spotDotsMarkup(list) {
    return list
      .map((it, i) => {
        const thumb = String(it.image || '').replace('/w1280/', '/w342/').replace('/w500/', '/w342/');
        return `<button class="spot-thumb reel-slot${i === 0 ? ' active' : ''}" data-spot-idx="${i}" type="button" aria-label="Show ${escapeHtml(it.title)}">
          <span class="reel-num mono">${String(i + 1).padStart(2, '0')}</span>
          ${thumb ? `<img src="${escapeHtml(thumb)}" alt="" loading="lazy" decoding="async" />` : '<span class="reel-empty"></span>'}
        </button>`;
      })
      .join('');
  }

  function selectSpotlight(idx) {
    const state = spotlightState;
    if (!state || !state.items.length) return;
    const i = ((idx % state.items.length) + state.items.length) % state.items.length;
    state.idx = i;
    const item = state.items[i];
    const hero = state.hero;
    const bg = hero.querySelector('#spotBg');
    if (bg) bg.style.backgroundImage = item.image ? `url("${item.image}")` : 'none';
    const title = hero.querySelector('#spotTitle');
    if (title) title.textContent = item.title;
    const meta = hero.querySelector('#spotMeta');
    if (meta) meta.innerHTML = spotlightMeta(item);
    const desc = hero.querySelector('#spotDesc');
    if (desc) desc.textContent = item.description;
    const watchBtn = hero.querySelector('#spotWatch');
    if (watchBtn) watchBtn.setAttribute('href', item.watch || item.href || '/');
    const infoBtn = hero.querySelector('#spotInfo');
    if (infoBtn) infoBtn.setAttribute('href', item.href || '/');
    hero.querySelectorAll('.spot-thumb').forEach((dot, n) => dot.classList.toggle('active', n === i));
    const poster = hero.querySelector('#spotPoster');
    if (poster) {
      const src = item.poster || String(item.image || '').replace('/w1280/', '/w500/');
      if (src) { poster.src = src; poster.style.visibility = ''; }
    }
    const reel = hero.querySelector('#spotReel');
    if (reel) reel.textContent = `REEL ${String(i + 1).padStart(2, '0')} / ${String(state.items.length).padStart(2, '0')}`;
    // Pre-decode the NEXT reel's poster so 01-05 clicks paint instantly.
    const next = state.items[(i + 1) % state.items.length];
    if (next) {
      const nsrc = next.poster || String(next.image || '').replace('/w1280/', '/w500/');
      if (nsrc) { const im = new Image(); im.src = nsrc; if (im.decode) im.decode().catch(() => {}); }
    }
  }

  function startSpotlightTimer() {
    clearInterval(spotlightTimer);
    spotlightTimer = setInterval(() => {
      if (!spotlightState) return;
      selectSpotlight(spotlightState.idx + 1);
    }, 8000);
  }

  function initHomeSpotlight(items) {
    const hero = view.querySelector('#spotlightHero');
    if (!hero) return;
    destroySpotlight();
    let list = items && items.length ? normalizeSpotItems(items) : [];
    if (!list.length && hero.dataset.items) {
      try {
        const parsed = JSON.parse(hero.dataset.items);
        if (Array.isArray(parsed)) list = parsed;
      } catch (e) {}
    }
    if (!list.length) return;
    spotlightState = { hero, items: list, idx: 0 };
    const dots = hero.querySelector('#spotDots');
    if (dots) dots.innerHTML = spotDotsMarkup(list);
    selectSpotlight(0);
    startSpotlightTimer();
    if (!hero.dataset.spotBound) {
      hero.dataset.spotBound = '1';
      hero.addEventListener('mouseenter', () => clearInterval(spotlightTimer));
      hero.addEventListener('mouseleave', () => startSpotlightTimer());
    }
  }

  function destroySpotlight() {
    clearInterval(spotlightTimer);
    spotlightTimer = null;
    spotlightState = null;
  }

  // ---------------- search dropdown ----------------
  let searchTimer = null;
  let searchAbort = null;

  // 60s memo (max 40): repeated/backspaced queries render in 0ms. The
  // render path is shared with the network path, so click/hover prefetch
  // listeners stay bound on memoized results too.
  const searchMemo = new Map(); // query -> { exp, items }
  function renderSearchResults(query, items) {
    if (!items.length) {
      searchDropdown.innerHTML = '<div class="sd-empty">No results for "' + escapeHtml(query) + '"</div>';
      return;
    }
    searchDropdown.innerHTML = items
      .map((media) => {
        const [type, id] = media.id.split('/');
        return `
          <div class="sd-item" data-href="/${type}/${id}">
            ${media.image ? `<img class="sd-poster" src="${media.image}" alt="" loading="lazy"/>` : `<div class="sd-poster"></div>`}
            <div class="sd-info">
              <div class="sd-title">${escapeHtml(media.title)}</div>
              <div class="sd-meta">${media.releaseDate ? media.releaseDate + ' \u00b7 ' : ''}${TYPE_LABEL[type]}</div>
            </div>
            <span class="sd-type ${type}">${TYPE_LABEL[type]}</span>
          </div>`;
      })
      .join('') +
      `<div class="sd-item" data-href="/search?q=${encodeURIComponent(query)}">
          <div class="sd-info"><div class="sd-title" style="color:var(--text)">See all results for \u201c${escapeHtml(query)}\u201d</div></div>
        </div>`;
    searchDropdown.querySelectorAll('.sd-item').forEach((cardEl) => {
      cardEl.addEventListener('click', () => {
        navigate(cardEl.dataset.href);
        closeSearch();
      });
      cardEl.addEventListener('mouseenter', () => prefetchMedia(cardEl.dataset.href), { passive: true, once: true });
      cardEl.addEventListener('touchstart', () => prefetchMedia(cardEl.dataset.href), { passive: true, once: true });
    });
  }

  async function runSearch(query) {
    clearTimeout(searchTimer);
    searchAbort?.abort();
    if (!query) {
      searchDropdown.classList.remove('open');
      return;
    }
    const memoHit = searchMemo.get(query);
    if (memoHit && memoHit.exp > Date.now()) {
      searchDropdown.classList.add('open');
      renderSearchResults(query, memoHit.items);
      return;
    }
    searchTimer = setTimeout(async () => {
      searchDropdown.classList.add('open');
      searchDropdown.innerHTML = '<div class="sd-loading">Searching\u2026</div>';
      const aborter = (searchAbort = new AbortController());
      try {
        const data = await API.get(`/search?query=${encodeURIComponent(query)}`, { signal: aborter.signal });
        if (aborter.signal.aborted) return;
        const items = (data.results || []).slice(0, 6);
        searchMemo.set(query, { exp: Date.now() + 60 * 1000, items });
        if (searchMemo.size > 40) searchMemo.delete(searchMemo.keys().next().value);
        renderSearchResults(query, items);
      } catch (error) {
        if (!aborter.signal.aborted) searchDropdown.classList.remove('open');
      }
    }, 60);
  }

  function closeSearch() {
    searchDropdown.classList.remove('open');
  }
  function closeMobileSearch() {
    const box = document.getElementById('searchBox');
    if (box) box.classList.remove('mobile-open');
  }

  // ---------------- nav ----------------
  function setActiveNav(route) {
    navLinks.querySelectorAll('a').forEach((a) => a.classList.toggle('active', a.dataset.nav === route));
    const dock = document.getElementById('mobileDock');
    if (dock) dock.querySelectorAll('a[data-nav]').forEach((a) => a.classList.toggle('active', a.dataset.nav === route));
  }

  function openMobileSearch() {
    const box = document.getElementById('searchBox');
    const open = box.classList.toggle('mobile-open');
    if (open) {
      closeMenu();
      searchInput.focus();
    }
  }

  document.getElementById('searchToggle').addEventListener('click', openMobileSearch);

  // Mobile floating glass dock: search button opens the same overlay.
  const dockSearchBtn = document.getElementById('dockSearchBtn');
  if (dockSearchBtn) dockSearchBtn.addEventListener('click', openMobileSearch);

  // Scroll-aware floating navbar: transparent over the home hero, frosted
  // glass once scrolled (or on every non-home route).
  const navEl = document.getElementById('nav');
  function updateNavScroll() {
    if (!navEl) return;
    const onHome = location.pathname === '/' || location.pathname === '';
    const y = window.scrollY || window.pageYOffset || 0;
    const overHero = onHome && y < 40;
    navEl.classList.toggle('over-hero', overHero);
    navEl.classList.toggle('scrolled', !overHero);
  }
  window.addEventListener('scroll', updateNavScroll, { passive: true });

  // Keyboard UX: `/` jumps to search, Escape dismisses search + overlays.
  document.addEventListener('keydown', (e) => {
    const tag = (e.target && e.target.tagName || '').toLowerCase();
    const typing = tag === 'input' || tag === 'textarea' || tag === 'select' || (e.target && e.target.isContentEditable);
    if (e.key === '/' && !typing) {
      e.preventDefault();
      const box = document.getElementById('searchBox');
      if (box && getComputedStyle(box).display === 'none') box.classList.add('mobile-open');
      searchInput.focus();
    } else if (e.key === 'Escape') {
      closeSearch();
      closeMobileSearch();
    }
  });

  // Mobile navigation: on ≤760px the nav links collapse; this hamburger opens
  // them (so Movies/TV/Anime/Top Rated/IMDb are reachable on a phone).
  const menuToggle = document.getElementById('menuToggle');
  const closeMenu = () => {
    navLinks.classList.remove('open');
    if (menuToggle) menuToggle.setAttribute('aria-expanded', 'false');
  };
  if (menuToggle) {
    menuToggle.addEventListener('click', (e) => {
      e.stopPropagation();
      const open = navLinks.classList.toggle('open');
      menuToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
      if (open) closeMobileSearch();
    });
  }
  navLinks.addEventListener('click', (e) => {
    if (e.target.closest('a')) closeMenu();
  });
  window.addEventListener('hashchange', () => { closeMenu(); closeMobileSearch(); });
  searchInput.addEventListener('input', () => runSearch(searchInput.value));
  searchInput.addEventListener('focus', () => searchInput.value && runSearch(searchInput.value));
  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && searchInput.value.trim()) {
      navigate(`/search?q=${encodeURIComponent(searchInput.value.trim())}`);
      closeSearch();
      document.getElementById('searchBox').classList.remove('mobile-open', 'hidden');
    }
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.search-box') && !e.target.closest('#searchToggle')) {
      closeSearch();
      closeMobileSearch();
    }
    if (!e.target.closest('.nav-links') && !e.target.closest('#menuToggle')) closeMenu();
  });


  // ---------------- community picks (D1) ----------------
  const PICK_VOTES_KEY = 'cinephile-pick-votes';
  function votedPicks() {
    try { const v = JSON.parse(localStorage.getItem(PICK_VOTES_KEY) || '[]'); return Array.isArray(v) ? v : []; } catch (e) { return []; }
  }
  function markVoted(id) {
    try { localStorage.setItem(PICK_VOTES_KEY, JSON.stringify([...new Set([...votedPicks(), String(id)])])); } catch (e) {}
  }
  async function fillPicksRow() {
    const row = view.querySelector('#picksRow');
    const section = view.querySelector('#picksSection');
    if (!row || !section) return;
    try {
      const data = await API.picks();
      if (!view.contains(row)) return;
      const picks = (data && data.picks) || [];
      if (!picks.length) {
        row.innerHTML = '<p class="picks-empty mono">No picks yet — be the first name in the ledger.</p>';
        return;
      }
      row.innerHTML = picks.map((pk) => pickCard(pk)).join('');
      const voted = new Set(votedPicks());
      row.querySelectorAll('.pick-vote').forEach((btn) => {
        if (voted.has(String(btn.dataset.pickId))) btn.classList.add('voted');
      });
    } catch (e) {
      section.hidden = true; // D1 picks live on the Pages backend; hide cleanly elsewhere
    }
  }
  async function votePick(btn) {
    const id = btn.dataset.pickId;
    if (!id || btn.classList.contains('voted') || btn.disabled) return;
    btn.disabled = true;
    try {
      const res = await API.votePick(id);
      markVoted(id);
      btn.classList.add('voted');
      const span = btn.querySelector('.pick-votes');
      if (span && res && typeof res.votes === 'number') span.textContent = res.votes;
      else if (span) span.textContent = String(Number(span.textContent || 0) + 1);
    } catch (e) {
      btn.disabled = false;
      toastMsg('Could not register your vote — try again.');
    }
  }
  const PICK_MOODS = ['Hidden Gem', 'Mind-Bending', 'Late Night', 'Masterpiece', 'Tearjerker', 'Pure Adrenaline'];
  function openRecommend(prefill) {
    let selected = prefill || null;
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay pick-overlay';
    overlay.innerHTML = `
      <div class="modal-box pick-modal" role="dialog" aria-label="Recommend a film">
        <button class="modal-close" type="button" aria-label="Close">\u2715</button>
        <span class="sec-kicker mono">Viewer Recommendations</span>
        <h3 class="serif pick-modal-title">Recommend a Film</h3>
        ${selected ? '' : '<label class="pick-label mono">Find a title</label><input id="pickSearch" class="pick-input" type="text" placeholder="Search movies &amp; shows\u2026" autocomplete="off" /><div id="pickResults" class="pick-results"></div>'}
        <div id="pickSelected" class="pick-selected">${selected ? `<span class="mono">${escapeHtml(selected.title)}</span>` : '<span class="mono pick-hint">No title selected yet</span>'}</div>
        <label class="pick-label mono" for="pickNote">Your note <span id="pickCount">0/160</span></label>
        <textarea id="pickNote" class="pick-input pick-note-input" rows="3" maxlength="160" placeholder="Why should the projection room screen this? (4\u2013160 characters)"></textarea>
        <div class="pick-row2">
          <label class="pick-field"><span class="pick-label mono">Mood</span>
            <select id="pickMood" class="pick-input">${PICK_MOODS.map((m) => `<option>${m}</option>`).join('')}</select></label>
          <label class="pick-field"><span class="pick-label mono">Your name</span>
            <input id="pickAuthor" class="pick-input" type="text" maxlength="24" placeholder="Anonymous" /></label>
        </div>
        <p class="pick-error mono" id="pickError" hidden></p>
        <button type="button" class="btn btn-primary pick-submit" id="pickSubmit">Add to the Ledger</button>
      </div>`;
    document.body.appendChild(overlay);
    const close = () => { document.removeEventListener('keydown', onKey); overlay.remove(); };
    const onKey = (e) => { if (e.key === 'Escape') close(); };
    document.addEventListener('keydown', onKey);
    overlay.addEventListener('click', (e) => { if (e.target === overlay || e.target.closest('.modal-close')) close(); });
    const searchInput = overlay.querySelector('#pickSearch');
    const resultsEl = overlay.querySelector('#pickResults');
    const selectedEl = overlay.querySelector('#pickSelected');
    const noteEl = overlay.querySelector('#pickNote');
    const countEl = overlay.querySelector('#pickCount');
    const errorEl = overlay.querySelector('#pickError');
    const paintSelected = () => {
      selectedEl.innerHTML = selected ? `<span class="mono">${escapeHtml(selected.title)}</span>` : '<span class="mono pick-hint">No title selected yet</span>';
    };
    if (searchInput) {
      let timer = null;
      searchInput.addEventListener('input', () => {
        clearTimeout(timer);
        const q = searchInput.value.trim();
        if (!q) { resultsEl.innerHTML = ''; return; }
        timer = setTimeout(async () => {
          try {
            const data = await API.search(q, 1);
            const items = (data.results || []).slice(0, 6);
            resultsEl.innerHTML = items.length
              ? items.map((it) => `<button type="button" class="pick-result" data-id="${escapeHtml(it.id)}">${it.image ? `<img src="${escapeHtml(it.image)}" alt="" loading="lazy" />` : ''}<span>${escapeHtml(it.title)} <span class="mono">${escapeHtml(String(it.releaseDate || '').slice(0, 4))}</span></span></button>`).join('')
              : '<p class="mono pick-hint">No matches</p>';
            resultsEl.querySelectorAll('.pick-result').forEach((btn) => {
              btn.addEventListener('click', () => {
                const it = items.find((x) => x.id === btn.dataset.id);
                if (!it) return;
                selected = { mediaId: it.id, title: it.title, image: it.image, releaseYear: String(it.releaseDate || '').slice(0, 4), rating: it.rating || 0 };
                paintSelected();
                resultsEl.innerHTML = '';
                searchInput.value = it.title;
              });
            });
          } catch (e) { resultsEl.innerHTML = '<p class="mono pick-hint">Search unavailable</p>'; }
        }, 180);
      });
      searchInput.focus();
    }
    noteEl.addEventListener('input', () => { countEl.textContent = `${noteEl.value.length}/160`; });
    overlay.querySelector('#pickSubmit').addEventListener('click', async () => {
      const note = noteEl.value.trim();
      errorEl.hidden = true;
      if (!selected) { errorEl.textContent = 'Pick a title first.'; errorEl.hidden = false; return; }
      if (note.length < 4 || note.length > 160) { errorEl.textContent = 'Your note needs 4\u2013160 characters.'; errorEl.hidden = false; return; }
      const btn = overlay.querySelector('#pickSubmit');
      btn.disabled = true; btn.textContent = 'Adding\u2026';
      try {
        await API.createPick({
          mediaId: selected.mediaId, title: selected.title, image: selected.image || '',
          releaseYear: selected.releaseYear || '', rating: selected.rating || 0,
          note, mood: overlay.querySelector('#pickMood').value,
          author: overlay.querySelector('#pickAuthor').value.trim().slice(0, 24) || 'Anonymous',
        });
        close();
        toastMsg('Added to Community Picks.');
        fillPicksRow();
      } catch (e) {
        btn.disabled = false; btn.textContent = 'Add to the Ledger';
        errorEl.textContent = e.message || 'Could not save your pick.';
        errorEl.hidden = false;
      }
    });
  }

  // ---------------- live presence (D1) ----------------
  function startPresence() {
    const badge = document.getElementById('liveBadge');
    if (!badge || !API.heartbeat) return;
    let sid = '';
    try {
      sid = sessionStorage.getItem('cinephile-sid') || '';
      if (!sid) {
        sid = 't' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
        sessionStorage.setItem('cinephile-sid', sid);
      }
    } catch (e) { sid = 't' + Math.random().toString(36).slice(2, 10); }
    let timer = null;
    const beat = async () => {
      if (document.hidden) return; // zero background-tab requests
      try {
        const data = await API.heartbeat(sid);
        const n = data && typeof data.online === 'number' ? data.online : 0;
        if (n > 0) { badge.textContent = `\u25cf ${n} online`; badge.hidden = false; }
        else badge.hidden = true;
      } catch (e) { badge.hidden = true; }
    };
    beat();
    timer = setInterval(beat, 90 * 1000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) beat(); });
    window.addEventListener('pagehide', () => clearInterval(timer), { once: true });
  }

  // ---------------- views ----------------
  const views = {};

  // ---- home ----
  // One home row: swap a section's skeleton for real cards. `rowIndex`
  // addresses the five data rows (Trending Movies, Trending TV, IMDb 7.5+,
  // Now Playing, Top Rated) in DOM order — the Continue Watching section has
  // no data-row attribute, so it is NOT counted here. Shared by the SSR
  // hydration path and the plain fetch path so both stay in sync.
  function hydrateHomeRow(scope, endpoint, rowIndex) {
    return API.get(endpoint)
      .then((payload) => {
        // the user may have navigated away while the request was in flight
        if (!scope.isConnected || !document.contains(scope)) return;
        const items = (Array.isArray(payload) ? payload : payload.results || []).slice(0, 14);
        const sectionEl = scope.querySelectorAll('.section[data-row]')[rowIndex];
        if (!sectionEl) return;
        const layout = sectionEl.dataset.layout || 'poster';
        if (layout === 'bento') {
          const wrap = sectionEl.querySelector('.row-wrap');
          if (wrap) wrap.innerHTML = bentoContent(items);
        } else if (layout === 'ranked') {
          sectionEl.querySelector('.row-wrap').outerHTML = rowWithArrows(
            items.slice(0, 10).map((item, i) => rankedCard(item, i + 1, i < 6)).join('')
          );
        } else if (layout === 'wide') {
          sectionEl.querySelector('.row-wrap').outerHTML = rowWithArrows(items.slice(0, 12).map(wideCard).join(''));
        } else {
          sectionEl.querySelector('.row-wrap').outerHTML = rowWithArrows(
            items.map((item, i) => card(item, rowIndex <= 1 && i < 8)).join('')
          );
        }
        if (rowIndex === 0) initHomeSpotlight(items);
      })
      .catch((e) => {
        console.warn(endpoint, e);
      });
  }

  views.home = async () => {
    scrollTop();
    setActiveNav('home');
    // The server pre-renders this view into the HTML (data-ssr-home on
    // <main>) — the rows are already painted, so skip the template and the
    // four fetches. The attribute is consumed once: navigating away and back
    // falls through to the normal fetch path (server-side cache makes that
    // cheap anyway).
    const ssr = view.hasAttribute('data-ssr-home');
    if (!ssr) view.innerHTML = homeView(null);
    view.removeAttribute('data-ssr-home');

    const heroInput = document.getElementById('heroSearch');
    const heroBtn = document.getElementById('heroSearchBtn');
    if (heroInput && heroBtn) {
      const submitHeroSearch = () => {
        if (heroInput.value.trim()) navigate(`/search?q=${encodeURIComponent(heroInput.value.trim())}`);
      };
      heroBtn.addEventListener('click', submitHeroSearch);
      heroInput.addEventListener('keydown', (e) => e.key === 'Enter' && submitHeroSearch());
      heroInput.addEventListener('input', () => runSearch(heroInput.value));
    }

    // Continue Watching row from saved positions (hidden when nothing is in progress)
    const continueItems = continueWatchingItems();
    if (continueItems.length) {
      const continueSection = view.querySelector('#cwSection');
      continueSection.hidden = false;
      continueSection.querySelector('.row-wrap').outerHTML = rowWithArrows(continueItems.map(card).join(''));
    }
    // My List row from the watchlist (hidden when empty)
    fillWatchlistRow();
    // History row (hidden when empty) — excludes what Continue Watching shows
    fillHistoryRow(continueItems);
    // Taste row (hidden until enough history; fills async)
    fillTasteRow();

    // Anime row: its own catalog, so it is NOT part of the
    // TMDB data-row hydration below. Fetched independently and rendered with
    // animeCard when it lands. Runs for both SSR and client-render paths.
    // The fetch doubles as the '/anime' route prefetch — the promise lives in
    // prefetchMap until the Anime page consumes it.
    const hydrateAnimeHomeRow = () => {
      startPrefetch('/anime', () => API.anime.trending());
      startPrefetch('/anime')
        .then((items) => {
          if (!view.isConnected || !document.contains(view)) return;
          const section = view.querySelector('.section[data-anime-row]');
          const list = Array.isArray(items) ? items : [];
          if (!section || !list.length) return;
          section.querySelector('.row-wrap').outerHTML = rowWithArrows(list.slice(0, 14).map(animeCard).join(''));
          bindRowArrows(view);
          bindCards(view);
        })
        .catch(() => {});
    };
    hydrateAnimeHomeRow();
    fillPicksRow();

    if (ssr) {
      // Trending rows are already painted server-side — wire them up with zero
      // fetches. The other three rows arrive as skeletons (the server only
      // blocks on the two above-the-fold lists for TTFB) and hydrate here,
      // staggered so the browser's own idle priority + the connection budget
      // decide when they land.
      bindRowArrows(view);
      bindCards(view);
      // hero is already painted server-side with its data-items payload
      initHomeSpotlight();
      updateNavScroll();
      // these three rendered as skeletons server-side (only the trending rows
      // block TTFB) — fill them in as their data lands
      hydrateHomeRow(view, '/top-imdb?type=movie&minVote=7.5', 2);
      hydrateHomeRow(view, '/recent/movies', 3);
      hydrateHomeRow(view, '/top-imdb?type=all', 4);
      idlePrefetchNavRoutes();
      return;
    }

    // fetch path: bind the Continue Watching row (the four data rows get
    // replaced + rebound below once their data arrives)
    if (continueItems.length) {
      bindRowArrows(view);
      bindCards(view);
    }

    const sections = [
      ['/trending/movies', 'trending-movies'],
      ['/trending/tv', 'trending-tv'],
      ['/top-imdb?type=movie&minVote=7.5', 'imdb75'],
      ['/recent/movies', 'now-playing'],
      ['/top-imdb?type=all', 'top-rated'],
    ];
    // all five rows fetch in parallel; one failure degrades to an empty row
    // instead of stalling the rest
    sections.forEach(([endpoint], index) => hydrateHomeRow(view, endpoint, index));
    idlePrefetchNavRoutes();
  };

  // ---- browse ----
  views.browse = async (params) => {
    const kind = params.kind; // movies | tv-shows | top-rated | genre
    const genre = params.genre || null;
    scrollTop();
    setActiveNav(kind === 'movies' ? 'movies' : kind === 'tv-shows' ? 'tv' : kind === 'imdb75' ? 'imdb75' : 'top');

    let title = 'Movies', sub = 'All movies';
    if (kind === 'tv-shows') { title = 'TV Shows'; sub = 'All TV shows'; }
    if (kind === 'top-rated') { title = 'Top Rated'; sub = 'The best of the best'; }
    if (kind === 'imdb75') { title = 'IMDb 7.5+ Movies'; sub = 'Critically loved films, all in one place — no searching needed'; }
    if (genre) { title = genre; sub = 'Movies in this genre'; }

    view.innerHTML = `
      <div class="page-head">
        <h1>${escapeHtml(title)}</h1><p>${escapeHtml(sub)}</p>
        ${kind === 'movies' || kind === 'genre' ? `<div class="chips">${GENRES.map((g) => `<a class="chip ${genre === g ? 'active' : ''}" href="/genre/${g}">${g}</a>`).join('')}</div>` : ''}
      </div>
      <div class="section" id="browseGrid">
        <div class="grid">${'<div class="skel" style="aspect-ratio:2/3"></div>'.repeat(18)}</div>
        <button class="load-more" id="loadMore">Load more</button>
      </div>`;

    const gridEl = view.querySelector('#browseGrid .grid');
    const loadBtn = view.querySelector('#loadMore');
    let page = 1;
    let hasNext = true;

    // First page may have been prefetched on idle from the home page —
    // consume it (one-shot) so the grid paints with zero network wait.
    const routeHref =
      kind === 'movies' ? '/movies' :
      kind === 'tv-shows' ? '/tv-shows' :
      kind === 'top-rated' ? '/top-rated' :
      kind === 'imdb75' ? '/imdb75' : null;

    async function loadPage() {
      loadBtn.disabled = true;
      loadBtn.textContent = 'Loading…';
      try {
        // (The old __INITIAL__ inline-data fast path was removed: the server
        // no longer bloats every '/' payload with a second page of posters for
        // a view the user may never open — a direct fetch here is fast.)
        const fetchPage = () =>
          kind === 'genre'
            ? API.genre(genre, page)
            : kind === 'top-rated'
              ? API.topImdb('all', page)
              : kind === 'imdb75'
                ? API.imdb75(page)
                : API.browse(kind === 'tv-shows' ? 'tv' : 'movies', page);
        const data = page === 1 && routeHref ? await (takePrefetch(routeHref) || fetchPage()) : await fetchPage();
        const items = data.results || [];
        hasNext = !!data.hasNextPage;
        if (page === 1) gridEl.innerHTML = ''; // drop the skeleton placeholders
        gridEl.insertAdjacentHTML('beforeend', items.map(card).join(''));
        bindCards(view);
        page++;
      } catch (e) {
        toastMsg('Failed to load: ' + e.message);
      }
      if (!hasNext) loadBtn.style.display = 'none';
      loadBtn.disabled = false;
      loadBtn.textContent = 'Load more';
    }
    loadBtn.addEventListener('click', loadPage);
    loadPage();
  };

  // ---- search results ----
  views.search = async (params) => {
    const query = params.q || '';
    scrollTop();
    setActiveNav(null);
    view.innerHTML = `
      <div class="page-head">
        <h1>Results for “${escapeHtml(query)}”</h1><p>Movies &amp; TV shows</p>
      </div>
      <div class="section">
        <div class="grid" id="searchGrid">${'<div class="skel" style="aspect-ratio:2/3"></div>'.repeat(12)}</div>
        <button class="load-more" id="loadMore" style="display:none">Load more</button>
        <div class="empty" id="noResults" hidden><div class="big">🔍</div><h3>No results found</h3><p>Try a different title or spelling.</p></div>
      </div>`;

    const gridEl = view.querySelector('#searchGrid');
    let page = 1, hasNext = true;
    const loadBtn = view.querySelector('#loadMore');
    const noResults = view.querySelector('#noResults');

    async function loadPage() {
      loadBtn.disabled = true;
      loadBtn.textContent = 'Loading…';
      try {
        const data = await API.search(query, page);
        const items = data.results || [];
        hasNext = !!data.hasNextPage;
        if (!items.length && page === 1) {
          gridEl.innerHTML = '';
          noResults.hidden = false;
        } else {
          if (page === 1) gridEl.innerHTML = ''; // drop the skeleton placeholders
          gridEl.insertAdjacentHTML('beforeend', items.map(card).join(''));
          bindCards(view);
        }
        page++;
      } catch (e) {
        toastMsg('Search failed: ' + e.message);
      }
      loadBtn.style.display = hasNext ? 'block' : 'none';
      loadBtn.disabled = false;
      loadBtn.textContent = 'Load more';
    }
    loadBtn.addEventListener('click', loadPage);
    loadPage();
  };

  // ---- anime (separate section: catalog + streams) ----
  let animeHls = null;
  function destroyAnimeHls() {
    if (animeHls) {
      try { animeHls.destroy(); } catch (e) {}
      animeHls = null;
    }
  }
  // Detached <video> keeps decoding (audio keeps playing) after navigation —
  // the route must pause + dismantle the active player before the view is
  // replaced. MoviePlayer keeps its hls instance/torrent client alive until
  // explicitly destroyed, so route teardown covers those too.
  let activePlayer = null;
  let watchCleanup = null;
  function stopActivePlayer() {
    try {
      view.querySelectorAll('video').forEach((v) => {
        try { v.pause(); } catch (e) {}
      });
    } catch (e) {}
    if (activePlayer) {
      try {
        activePlayer._attachId = (activePlayer._attachId || 0) + 1; // stale-ates in-flight race/attach continuations
        if (activePlayer.video) { activePlayer.video.pause(); activePlayer.video.removeAttribute('src'); }
        if (activePlayer.hls) { try { activePlayer.hls.destroy(); } catch (e) {} activePlayer.hls = null; }
        if (typeof activePlayer._destroyTorrent === 'function') { try { activePlayer._destroyTorrent(); } catch (e) {} }
      } catch (e) {}
      activePlayer = null;
    }
  }
  function stripTags(html) {
    return String(html || '').replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
  }
  // Route anime media through the play Worker with the referer the CDN
  // requires. The server mints a signed play URL; this is only the fallback.
  function animePlayUrl(src, url) {
    if (!url || url.startsWith('/')) return url;
    if (src && src.play) return src.play;
    const params = new URLSearchParams();
    if (src && src.referer) params.set('ref', src.referer);
    if (src && src.origin) params.set('origin', src.origin);
    params.set('url', url);
    return `${PLAY_PROXY_BASE}/play?${params.toString()}`;
  }
  // Subtitle blob lifecycle: revoke prior object URLs whenever a new episode
  // loads so repeated navigation doesn't leak memory.
  let animeSubBlobs = [];
  function clearAnimeSubs(video, select) {
    animeSubBlobs.forEach((u) => { try { URL.revokeObjectURL(u); } catch (e) {} });
    animeSubBlobs = [];
    [...video.querySelectorAll('track')].forEach((t) => t.remove());
    if (select) select.innerHTML = '<option value="">Subtitles: Off</option>';
  }
  // Fetch each VTT through /play, wrap as text/vtt, and attach one <track> per
  // language. Runs async after playback begins.
  async function setupAnimeSubs(src, video, select) {
    clearAnimeSubs(video, select);
    const list = (src.subtitles || []).slice(0, 12);
    if (!list.length) return;
    const fetched = await Promise.all(
      list.map(async (s) => {
        try {
          const res = await fetch(animePlayUrl(src, s.url));
          if (!res.ok) return null;
          const text = await res.text();
          if (!/^\uFEFF?WEBVTT/i.test(text.slice(0, 24).trim())) return null;
          const blobUrl = URL.createObjectURL(new Blob([text], { type: 'text/vtt' }));
          animeSubBlobs.push(blobUrl);
          return { label: s.label, lang: s.lang, blobUrl, isDefault: Boolean(s.default) };
        } catch (e) {
          return null;
        }
      })
    );
    const good = fetched.filter(Boolean);
    if (!video.isConnected) return;
    good.forEach((s, i) => {
      const track = document.createElement('track');
      track.kind = 'subtitles';
      track.label = s.label || `Track ${i + 1}`;
      track.srclang = String(s.lang || s.label || 'en').slice(0, 2).toLowerCase();
      track.src = s.blobUrl;
      video.appendChild(track);
      const opt = document.createElement('option');
      opt.value = String(i);
      opt.textContent = s.label || `Track ${i + 1}`;
      select.appendChild(opt);
    });
    select.onchange = () => {
      const idx = parseInt(select.value, 10);
      [...video.textTracks].forEach((tt, i) => (tt.mode = i === idx ? 'showing' : 'disabled'));
    };
    const def = good.findIndex((s) => s.isDefault);
    if (def >= 0) {
      select.value = String(def);
      select.onchange();
    }
  }

  views.anime = async (params) => {
    scrollTop();
    setActiveNav('anime');
    const q = String((params && params.q) || '').trim();

    view.innerHTML = `
      <div class="page-head">
        <h1>Anime</h1>
        <form class="anime-search" id="animeSearchForm" autocomplete="off">
          <input id="animeSearchInput" type="search" placeholder="Search anime…" value="${escapeHtml(q)}" />
        </form>
      </div>
      <div id="animeBody">
        ${q
          ? `<div class="section"><div class="section-head"><h2>Results for “${escapeHtml(q)}”</h2></div><div class="grid" id="animeResults">${'<div class="skel" style="aspect-ratio:2/3"></div>'.repeat(12)}</div></div>`
          : ['trending:Trending Anime', 'popular:Popular Anime', 'top:Top Rated Anime']
              .map((spec) => {
                const [kind] = spec.split(':');
                const label = spec.split(':')[1];
                return `<section class="section" data-anime-row="${kind}"><div class="section-head"><h2>${label}</h2></div>${rowWithArrows(skeletonRow())}</section>`;
              })
              .join('')}
      </div>`;

    const form = view.querySelector('#animeSearchForm');
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const term = view.querySelector('#animeSearchInput').value.trim();
      navigate(term ? `/anime?q=${encodeURIComponent(term)}` : '/anime');
    });

    const fillRow = (kind, items) => {
      const section = view.querySelector(`.section[data-anime-row="${kind}"]`);
      if (!section || !items || !items.length) return;
      section.querySelector('.row-wrap').outerHTML = rowWithArrows(items.slice(0, 14).map(animeCard).join(''));
      bindRowArrows(view);
      bindCards(view);
    };

    if (q) {
      try {
        const items = await API.anime.search(q);
        const results = view.querySelector('#animeResults');
        if (!results) return;
        results.outerHTML = items.length
          ? `<div class="grid">${items.map(animeCard).join('')}</div>`
          : `<div class="empty"><div class="big">🔍</div><h3>No anime found</h3><p>Try a different title.</p></div>`;
        bindCards(view);
      } catch (e) {
        const results = view.querySelector('#animeResults');
        if (results) results.outerHTML = `<div class="empty"><h3>Search failed</h3><p>${escapeHtml(e.message)}</p></div>`;
      }
      return;
    }

    const loaders = [
      // trending may already be in-flight from the home page's anime row —
      // reuse that request instead of starting a second one
      ['trending', () => takePrefetch('/anime') || API.anime.trending()],
      ['popular', () => API.anime.popular()],
      ['top', () => API.anime.top()],
    ];
    await Promise.all(
      loaders.map(async ([kind, load]) => {
        try {
          fillRow(kind, await load());
        } catch (e) {
          console.warn('anime row', kind, e);
        }
      })
    );
  };

  // ---- franchise collections ----
  // Numbered card: "#1" order badge instead of the type label — franchises are
  // about watch order, so the badge IS the content.
  function franchiseCard(part, index) {
    return `
      <div class="card" data-href="/${part.id}">
        <div class="poster-wrap">
          <span class="card-badge order">#${index + 1}</span>
          ${posterImg(part.image, part.title)}
          ${part.rating ? `<span class="card-rating">★ ${Number(part.rating).toFixed(1)}</span>` : ''}
          <div class="card-hover">
            <div class="ch-title">${escapeHtml(part.title)}</div>
            <div class="ch-meta">${part.releaseDate ? escapeHtml(part.releaseDate.slice(0, 4)) : ''}</div>
            <span class="ch-play">Watch now</span>
          </div>
        </div>
        <div class="card-title">${escapeHtml(part.title)}</div>
        <div class="card-year">${part.releaseDate ? escapeHtml(part.releaseDate.slice(0, 4)) : ''}</div>
      </div>`;
  }

  // Shared by the detail-page strip: fills the row with the collection's
  // parts in release-date order (row arrows are bound by the caller).
  function fillFranchiseRow(rowEl, data) {
    rowEl.innerHTML = data.parts.map(franchiseCard).join('');
    bindCards(rowEl);
  }

  views.collection = async (params) => {
    const id = params.id;
    scrollTop();
    setActiveNav(null);
    view.innerHTML = `
      <div class="page-head">
        <h1><span class="skel" style="display:inline-block;height:30px;width:280px;max-width:70%"></span></h1>
        <p>Franchise — watch the saga in order</p>
      </div>
      <div class="section">
        <div class="grid">${'<div class="skel" style="aspect-ratio:2/3"></div>'.repeat(12)}</div>
      </div>`;

    let data;
    try {
      data = await API.collection(id);
    } catch (e) {
      view.innerHTML = `<div class="empty"><div class="big">🎞️</div><h3>Couldn't load this collection</h3><p>${escapeHtml(e.message)}</p><a class="chip" style="display:inline-block;margin-top:16px" href="/">Back home</a></div>`;
      return;
    }
    if (!view.isConnected) return;

    view.innerHTML = `
      <div class="page-head">
        <h1>${escapeHtml(data.name)}</h1>
        <p>${escapeHtml(stripTags(data.description) || 'Watch the franchise in release order.')}</p>
      </div>
      <div class="section">
        <div class="grid">${data.parts.map(franchiseCard).join('')}</div>
      </div>`;
    bindCards(view);
  };

  views.animeDetail = async (params) => {
    const id = params.id;
    scrollTop();
    setActiveNav('anime');
    view.innerHTML = `
      <div class="detail-hero">
        <div class="detail-bg"></div>
        <div class="detail-main">
          <div class="detail-poster skel"></div>
          <div class="detail-info">
            <h1><span class="skel" style="display:inline-block;height:34px;width:340px;max-width:80%"></span></h1>
            <div class="detail-meta"><span class="skel" style="height:24px;width:160px"></span></div>
          </div>
        </div>
      </div>`;

    const prefetchedInfo = takePrefetch(`/anime/${id}`);
    let info;
    try {
      info = await (prefetchedInfo || API.anime.info(id));
    } catch (e) {
      try {
        info = await API.anime.info(id);
      } catch (e2) {
        view.innerHTML = `<div class="empty"><div class="big">😕</div><h3>Couldn't load this anime</h3><p>${escapeHtml(e2.message)}</p><a class="chip" style="display:inline-block;margin-top:16px" href="/anime">Back to anime</a></div>`;
        return;
      }
    }

    const episodes = info.episodes || 0;
    const recs = info.recommendations || [];
    const seasons = info.seasons || [];
    const showSeasons = seasons.length > 1;
    view.innerHTML = `
      <div class="detail-hero">
        <div class="detail-bg" style="background-image:url(${(info.banner || info.image || '').replace(/"/g, '')})"></div>
        <div class="detail-main">
          <div class="detail-poster">${info.image ? `<img src="${info.image}" alt="${escapeHtml(info.title)}" fetchpriority="high"/>` : ''}</div>
          <div class="detail-info">
            <h1>${escapeHtml(info.title)}</h1>
            <div class="detail-meta">
              ${info.rating ? `<span class="chip-static rating">★ ${Number(info.rating).toFixed(1)}</span>` : ''}
              ${info.year ? `<span class="chip-static">${escapeHtml(String(info.year))}</span>` : ''}
              ${info.format ? `<span class="chip-static">${escapeHtml(String(info.format).replace(/_/g, ' '))}</span>` : ''}
              ${episodes ? `<span class="chip-static">${episodes} episodes</span>` : ''}
              ${info.status ? `<span class="chip-static">${escapeHtml(String(info.status).replace(/_/g, ' '))}</span>` : ''}
              ${(info.genres || []).map((g) => `<span class="chip-static">${escapeHtml(g)}</span>`).join('')}
            </div>
            <p class="detail-desc">${escapeHtml(stripTags(info.description) || 'No description available.')}</p>
            <div class="play-actions">
              <button class="btn btn-primary" id="animePlay">Watch now</button>
              <a class="btn" href="/anime">← All anime</a>
            </div>
          </div>
        </div>
      </div>
      ${episodes ? `
        <div class="section">
          <div class="season-bar">
            <h3>Episodes</h3>
            ${showSeasons ? `
            <div class="season-chips" id="animeSeasonChips">
              ${seasons
                .map(
                  (s, i) => `
                <button class="season-chip${String(s.id) === String(info.id) ? ' active' : ''}" data-href="/anime/${s.id}" title="${escapeHtml(s.title)}">Season ${i + 1}</button>`
                )
                .join('')}
            </div>` : ''}
          </div>
          <div class="episodes" id="animeEpisodes"></div>
        </div>` : ''}
      ${recs.length ? `
        <div class="section">
          <div class="section-head"><h2>More like this</h2></div>
          ${rowWithArrows(recs.slice(0, 14).map(animeCard).join(''))}
        </div>` : ''}`;

    bindRowArrows(view);
    bindCards(view);

    view.querySelectorAll('#animeSeasonChips .season-chip').forEach((chipEl) =>
      chipEl.addEventListener('click', () => navigate(chipEl.dataset.href))
    );

    view.querySelector('#animePlay').addEventListener('click', () => {
      navigate(`/anime-watch/${id}/1`);
    });

    if (episodes) {
      const epGrid = view.querySelector('#animeEpisodes');
      const cap = Math.min(episodes, 300);
      let html = '';
      for (let n = 1; n <= cap; n++) {
        html += `<div class="episode" data-href="/anime-watch/${id}/${n}">
          <div class="ep-thumb" style="background:linear-gradient(135deg,var(--surface-2),var(--surface))"></div>
          <div class="ep-body"><div class="ep-title">Episode ${n}</div><div class="ep-num">E${n}</div></div>
        </div>`;
      }
      epGrid.innerHTML = html;
      epGrid.querySelectorAll('.episode').forEach((episodeEl) =>
        episodeEl.addEventListener('click', () => navigate(episodeEl.dataset.href))
      );
    }
  };

  views.animeWatch = async (params) => {
    const id = params.id;
    const ep = Math.max(1, parseInt(params.ep, 10) || 1);
    let dub = params.dub === '1' || params.dub === true;
    scrollTop();
    setActiveNav('anime');
    destroyAnimeHls();

    const playerReady = loadPlayer();
    let info = null;
    try {
      info = await API.anime.info(id);
    } catch (e) {}
    try {
      await playerReady;
    } catch (e) {}
    const title = info ? info.title : 'Anime';
    const malId = info ? info.malId : null;
    const totalEpisodes = (info && info.episodes) || 0;

    view.innerHTML = `
      <div class="watch">
        <div class="watch-head">
          <a class="back" href="/anime/${id}">← Back to anime</a>
          <h1>${escapeHtml(title)}</h1>
          <span class="sub">Episode ${ep}</span>
        </div>
        <div class="player-shell">
          <video controls autoplay playsinline crossorigin="anonymous"></video>
          <div class="player-loading"><div class="spinner"></div><div class="pl-text">Finding stream…</div></div>
          <div class="player-error" hidden><div style="font-size:2rem">⚠️</div><div class="pe-msg"></div></div>
          <button class="skip-intro" hidden>Skip intro</button>
          ${ep + 1 <= (totalEpisodes || Infinity) ? `<button class="next-ep" id="animeNext">▶ Next episode</button>` : ''}
        </div>
        <div class="player-bar" id="animeBar">
          <button class="subs-select ctl-btn" id="animeAudio">Audio: ${dub ? 'Dub' : 'Sub'}</button>
          ${totalEpisodes ? `<select class="subs-select" id="animeEpSelect">${Array.from({ length: Math.min(totalEpisodes, 300) }, (_, i) => `<option value="${i + 1}" ${i + 1 === ep ? 'selected' : ''}>Episode ${i + 1}</option>`).join('')}</select>` : ''}
          <select class="subs-select" id="animeSubsSelect"><option value="">Subtitles: Off</option></select>
          <button class="subs-select ctl-btn" id="animeAmbient" title="Ambient glow behind the player">✨ Ambient</button>
        </div>
      </div>`;

    const video = view.querySelector('video');
    const shell = view.querySelector('.player-shell');
    const loadingEl = shell.querySelector('.player-loading');
    const errorEl = shell.querySelector('.player-error');
    const skipBtn = shell.querySelector('.skip-intro');
    const audioBtn = view.querySelector('#animeAudio');
    const subsSelect = view.querySelector('#animeSubsSelect');
    const nextBtn = view.querySelector('#animeNext');
    const epSelect = view.querySelector('#animeEpSelect');

    const showError = (msg) => {
      loadingEl.style.display = 'none';
      errorEl.hidden = false;
      errorEl.querySelector('.pe-msg').textContent = msg;
    };

    async function load(useDub) {
      destroyAnimeHls();
      loadingEl.style.display = '';
      errorEl.hidden = true;
      skipBtn.hidden = true;
      if (!malId) return showError('This anime has no MAL id — cannot resolve streams.');

      let src = null;
      try {
        src = await API.anime.sources(malId, ep, useDub);
      } catch (e) {
        src = null;
      }
      if (!src || !src.url) {
        if (useDub) return load(false); // no dub → fall back to sub
        return showError('No stream available for this episode.');
      }
      audioBtn.textContent = `Audio: ${src.voice === 'dub' ? 'Dub' : 'Sub'}`;
      dub = src.voice === 'dub';

      // Subtitles are decoration: load them AFTER playback starts so a slow
      // VTT CDN never delays the first frame. Fetched through /play (the host
      // is Referer-gated) then re-wrapped as text/vtt blobs — the upstream
      // serves application/octet-stream, which browsers refuse for <track>.
      setupAnimeSubs(src, video, subsSelect);

      // Intro skip (upstream markers in seconds).
      const intro = src.intro;
      if (intro && Number.isFinite(intro.end) && intro.end > (intro.start || 0)) {
        skipBtn.hidden = false;
        skipBtn.onclick = () => {
          video.currentTime = intro.end;
          skipBtn.hidden = true;
        };
      }

      try {
        await loadHls();
      } catch (e) {}
      const Hls = window.Hls;
      if (Hls && Hls.isSupported()) {
        const hls = new Hls({ maxBufferLength: 30 });
        animeHls = hls;
        hls.on(Hls.Events.ERROR, (evt, data) => {
          if (data && data.fatal) showError('Stream error — try another episode.');
        });
        hls.loadSource(animePlayUrl(src, src.url));
        hls.attachMedia(video);
      } else {
        video.src = animePlayUrl(src, src.url);
      }
      video.addEventListener('loadeddata', () => { loadingEl.style.display = 'none'; }, { once: true });
      if (video.isConnected) video.play().catch(() => {}); // navigation may have detached the video mid-load
    }

    audioBtn.addEventListener('click', () => load(!dub));
    // Ambient glow (same shared canvas mirror the TV/movie player uses)
    const ambientBtn = view.querySelector('#animeAmbient');
    if (ambientBtn && Player.AmbientGlow) {
      const ambientCtl = Player.AmbientGlow.attach(shell, video);
      const paintAmbient = () => {
        ambientBtn.textContent = `✨ Ambient: ${ambientCtl.enabled ? 'On' : 'Off'}`;
        ambientBtn.classList.toggle('active-ctl', ambientCtl.enabled);
      };
      paintAmbient();
      ambientBtn.addEventListener('click', () => {
        ambientCtl.setEnabled(!ambientCtl.enabled);
        paintAmbient();
      });
    }
    if (nextBtn) nextBtn.addEventListener('click', () => navigate(`/anime-watch/${id}/${ep + 1}`));
    if (epSelect) epSelect.addEventListener('change', () => navigate(`/anime-watch/${id}/${epSelect.value}`));

    load(dub);
  };

  // ---- detail ----
  views.detail = async (params) => {
    const type = params.type;
    const id = params.id;
    const mediaId = `${type}/${id}`;
    scrollTop();
    setActiveNav(type === 'movie' ? 'movies' : 'tv');
    view.innerHTML = `
      <div class="detail-hero">
        <div class="detail-bg" id="bg"></div>
        <div class="detail-main">
          <div class="detail-poster skel"></div>
          <div class="detail-info">
            <h1><span class="skel" style="display:inline-block;height:34px;width:340px;max-width:80%"></span></h1>
            <div class="detail-meta"><span class="skel" style="height:24px;width:160px"></span></div>
            <div class="skel" style="height:14px;margin:6px 0;width:100%"></div>
            <div class="skel" style="height:14px;margin:6px 0;width:90%"></div>
            <div class="skel" style="height:14px;margin:6px 0;width:70%"></div>
          </div>
        </div>
      </div>`;

    // Fire-and-forget prefetch while the user reads this page: by the time
    // Play is clicked the server's short-TTL caches usually hold the resolved
    // stream (+ subtitle tracks), so playback attaches near-instantly. Both
    // calls are deduped/bounded server-side; failures are irrelevant here.
    if (API.warmSources) API.warmSources(mediaId, '1-1').catch(() => {});
    else API.sources(mediaId).catch(() => {});
    API.subtitles(mediaId).catch(() => {});
    loadPlayer().catch(() => {}); // warm the watch bundle in the background

    // If a hover/touch prefetched this page, reuse that exact request — the
    // detail data arrives with ZERO additional network wait. A failed prefetch
    // (removed from the map) falls back to a fresh call.
    const prefetchedInfo = takePrefetch(`/${mediaId}`);
    let info;
    try {
      info = await (prefetchedInfo || API.info(mediaId));
    } catch (e) {
      try {
        info = await API.info(mediaId);
      } catch (e2) {
        view.innerHTML = `<div class="empty"><div class="big">😕</div><h3>Couldn't load this title</h3><p>${escapeHtml(e2.message)}</p><a class="chip" style="display:inline-block;margin-top:16px" href="/">Back home</a></div>`;
        return;
      }
    }

    const hero = view.querySelector('.detail-bg');
    if (info.cover) hero.style.backgroundImage = `url(${hiRes(info.cover)})`;
    const recs = info.recommendations || [];
    const episodes = info.episodes || [];

    view.innerHTML = `
      <div class="detail-hero">
        <div class="detail-bg" style="background-image:url(${hiRes(info.cover) || ''})"></div>
        <div class="detail-main">
          <div class="detail-poster">${info.image ? `<img src="${info.image}" alt="${escapeHtml(info.title)}" fetchpriority="high"/>` : ''}</div>
          <div class="detail-info">
            <h1>${escapeHtml(info.title)}</h1>
            <div class="detail-meta">
              <span class="chip-static rating">★ ${Number(info.rating || 0).toFixed(1)}</span>
              <span class="chip-static">${escapeHtml(info.releaseDate || '')}</span>
              ${info.duration ? `<span class="chip-static">${escapeHtml(info.duration)}</span>` : ''}
              <span class="chip-static hd">HD</span>
              ${(info.genres || []).map((g) => `<span class="chip-static">${escapeHtml(g)}</span>`).join('')}
            </div>
            <p class="detail-desc">${escapeHtml(info.description || 'No description available.')}</p>
            <div class="play-actions">
              <button class="btn btn-primary" id="playBtn">Watch now</button>
              ${info.trailer ? `<button class="btn" id="trailerBtn" title="Watch trailer">Trailer</button>` : ''}
              <button class="btn" id="wlBtn" title="Save to My List">+ My List</button>
              <button class="btn" id="shareBtn" title="Copy a shareable link with preview">Share</button>
              <button class="btn" id="recBtn" title="Recommend this title to the community">★ Recommend</button>
            </div>
          </div>
        </div>
      </div>
      <div class="section">
        ${type === 'tv' ? `
          <div class="season-bar">
            <h3>Episodes</h3>
            <div class="season-chips" id="seasonChips"></div>
          </div>
          <div class="episodes" id="episodes"></div>
        ` : ''}
      </div>
      ${recs.length ? `
      <div class="section">
        <div class="section-head"><h2>More like this</h2></div>
        ${rowWithArrows(recs.map(card).join(''))}
      </div>` : ''}`;

    bindRowArrows(view);
    bindCards(view);

    // play button → watch page
    const playBtn = view.querySelector('#playBtn');
    playBtn.addEventListener('click', () => {
      if (type === 'movie') {
        navigate(`/watch/movie/${id}`);
      } else {
        const ep = episodes[0];
        navigate(ep ? `/watch/tv/${id}/${ep.id}` : `/watch/tv/${id}/1-1`);
      }
    });

    // Hovering/focusing Watch pre-loads hls.js so the click starts in 0ms.
    const warmHls = () => { loadHls().catch(() => {}); };
    playBtn.addEventListener('mouseenter', warmHls, { passive: true });
    playBtn.addEventListener('focus', warmHls);
    // TV: warm the actual first episode (player auto-path reuses it in 0ms).
    if (type === 'tv' && episodes[0] && API.warmSources) API.warmSources(mediaId, episodes[0].id).catch(() => {});
    const recBtn = view.querySelector('#recBtn');
    if (recBtn) recBtn.addEventListener('click', () => openRecommend({
      mediaId, title: info.title, image: info.image || '',
      releaseYear: String(info.releaseDate || '').slice(0, 4), rating: info.rating || 0,
    }));

    // trailer modal (YouTube-nocookie embed, nothing autoplays until opened)
    const trailerBtn = view.querySelector('#trailerBtn');
    if (trailerBtn && info.trailer) {
      trailerBtn.addEventListener('click', () => {
        const overlay = document.createElement('div');
        overlay.className = 'modal-overlay';
        overlay.innerHTML = `
          <div class="modal-box" role="dialog" aria-label="Trailer">
            <button class="modal-close" aria-label="Close">✕</button>
            <div class="modal-video">
              <iframe src="https://www.youtube-nocookie.com/embed/${encodeURIComponent(info.trailer)}?autoplay=1&rel=0"
                title="Trailer" frameborder="0" allow="autoplay; encrypted-media; fullscreen" allowfullscreen></iframe>
            </div>
          </div>`;
        const close = () => {
          document.removeEventListener('keydown', onKey);
          overlay.remove();
        };
        const onKey = (e) => {
          if (e.key === 'Escape') close();
        };
        document.addEventListener('keydown', onKey);
        overlay.addEventListener('click', (e) => {
          if (e.target === overlay || e.target.closest('.modal-close')) close();
        });
        document.body.appendChild(overlay);
      });
    }
    // watchlist toggle → button label + toast reflect state
    const wlBtn = view.querySelector('#wlBtn');
    const paintWl = () => {
      wlBtn.textContent = inWatchlist(mediaId) ? '✓ In My List' : '+ My List';
    };
    paintWl();
    wlBtn.addEventListener('click', () => {
      const saved = toggleWatchlist({ id: mediaId, title: info.title, image: info.image, releaseDate: info.releaseDate, type });
      paintWl();
      toastMsg(saved ? 'Saved to My List.' : 'Removed from My List.');
    });
    const shareBtn = view.querySelector('#shareBtn');
    // share button → canonical /watch link (server renders OG/Twitter
    // preview meta for crawlers; humans redirect into the hash app)
    shareBtn.addEventListener('click', async () => {
      const link = `${SHARE_ORIGIN}/watch/${mediaId}`;
      try {
        if (navigator.share) {
          await navigator.share({ title: info.title, text: `Watch ${info.title}`, url: link });
          return;
        }
        throw new Error('no-navigator-share');
      } catch (e) {
        if (e && e.name === 'AbortError') return; // user dismissed the sheet
        try {
          await navigator.clipboard.writeText(link);
          toastMsg('Link copied — paste it anywhere for a rich preview.');
        } catch (err) {
          toastMsg(link);
        }
      }
    });

    // episodes — season chips (touch-friendly on mobile) switch the grid
    if (type === 'tv') {
      const chips = view.querySelector('#seasonChips');
      const epGrid = view.querySelector('#episodes');
      if (episodes.length) {
        const seasons = [...new Set(episodes.map((episode) => episode.season))].sort((a, b) => a - b);
        chips.innerHTML = seasons
          .map((season) => `<button class="season-chip" data-season="${season}">Season ${season}</button>`)
          .join('');
        const paintActive = (season) =>
          chips.querySelectorAll('.season-chip').forEach((chipEl) =>
            chipEl.classList.toggle('active', Number(chipEl.dataset.season) === season)
          );

        function renderSeason(season) {
          paintActive(season);
          epGrid.innerHTML = episodes
            .filter((episode) => episode.season === season)
            .map(
              (episode) => `
            <div class="episode" data-href="/watch/tv/${id}/${episode.id}">
              <div class="ep-thumb" style="background:linear-gradient(135deg,var(--surface-2),var(--surface))"></div>
              <div class="ep-body">
                <div class="ep-title">${episode.number}. ${escapeHtml(episode.title || 'Episode ' + episode.number)}</div>
                <div class="ep-num">S${episode.season} · E${episode.number}</div>
              </div>
            </div>`
            )
            .join('');
          epGrid.querySelectorAll('.episode').forEach((episodeEl) =>
            episodeEl.addEventListener('click', () => navigate(episodeEl.dataset.href))
          );
        }
        chips.querySelectorAll('.season-chip').forEach((chipEl) =>
          chipEl.addEventListener('click', () => renderSeason(Number(chipEl.dataset.season)))
        );
        renderSeason(seasons[0]);
      } else {
        chips.hidden = true;
        epGrid.innerHTML = `
          <div class="empty" style="grid-column:1/-1">
            <div class="big">📺</div>
            <h3>Episodes couldn't be loaded</h3>
            <button class="chip" id="epRetry" style="margin-top:12px">Retry</button>
          </div>`;
        view.querySelector('#epRetry').addEventListener('click', () => location.reload());
      }
    }

    // Franchise strip (movies): "Part of the <franchise>" row with the whole
    // collection in release order. Loaded async — never blocks the page.
    if (type === 'movie' && info.collection && info.collection.id) {
      const stripSection = document.createElement('div');
      stripSection.className = 'section';
      stripSection.innerHTML = `
        <div class="section-head"><h2>${escapeHtml(info.collection.name)}</h2><a class="see-all" href="/collection/${encodeURIComponent(info.collection.id)}">View collection</a></div>
        ${rowWithArrows(skeletonRow(8))}`;
      // insert before the recommendations section so the franchise row reads first
      const recsSection = view.querySelector('.section:last-of-type');
      view.insertBefore(stripSection, recsSection);
      bindRowArrows(stripSection);
      try {
        const collection = await API.collection(info.collection.id);
        if (!view.isConnected || !stripSection.isConnected) return;
        fillFranchiseRow(stripSection.querySelector('.row'), collection);
        // keep the "current" film visually anchored in the strip
        stripSection.querySelectorAll('.card').forEach((cardEl) => {
          if (cardEl.dataset.href === `/${mediaId}`) cardEl.classList.add('current-in-franchise');
        });
      } catch (e) {
        stripSection.remove(); // collection fetch died — strip quietly disappears
      }
    }
  };

  // ---- watch ----
  views.watch = async (params) => {
    const type = params.type;
    const id = params.id;
    const episodeId = params.episodeId || '1-1';
    const mediaId = `${type}/${id}`;
    let onDocClick = null;
    let watchDisposed = false;
    const cleanupWatch = () => {
      watchDisposed = true;
      if (onDocClick) document.removeEventListener('click', onDocClick);
      window.removeEventListener('pagehide', cleanupWatch);
      if (watchCleanup === cleanupWatch) watchCleanup = null;
    };
    watchCleanup = cleanupWatch;
    window.addEventListener('pagehide', cleanupWatch, { once: true });
    // ?torrent=1 → peer-only test mode (skips servers, straight to torrent).
    try {
      window.__TORRENT_ONLY__ = params.torrent === '1';
    } catch {}
    scrollTop();
    setActiveNav(null);

    // Start the playback bundle download in parallel with /info — by the time
    // the player is constructed both are usually ready (no serial waterfall).
    const playerReady = loadPlayer();
    let info = null;
    try {
      info = await API.info(mediaId);
    } catch (e) {}
    try {
      await playerReady;
    } catch (e) {
      view.innerHTML = `<div class="empty"><div class="big">⚠️</div><h3>Player failed to load</h3><p>${escapeHtml(e.message)}</p><a class="chip" style="display:inline-block;margin-top:16px" href="/">Back home</a></div>`;
      return;
    }

    const title = info ? info.title : type === 'movie' ? 'Movie' : 'TV Show';
    const epLabel = type === 'tv' && episodeId.includes('-')
      ? `S${episodeId.split('-')[0]} · E${episodeId.split('-')[1]}`
      : '';

    view.innerHTML = `
      <div class="watch">
        <div class="watch-head">
          <a class="back" href="/${type}/${id}">← Back to details</a>
          <h1>${escapeHtml(title)}</h1>
          <span class="sub">${epLabel}</span>
        </div>
        <div class="player-shell">
          <video controls autoplay playsinline preload="auto" crossorigin="anonymous"></video>
          <div class="player-loading">
            <div class="spinner"></div>
            <div class="pl-text">Finding streams…</div>
          </div>
          <div class="player-error" hidden><div style="font-size:2rem">⚠️</div><div class="pe-msg"></div></div>
          <button class="skip-intro">Skip intro</button>
          <button class="next-ep">▶ Next episode</button>
        </div>
        <div class="player-bar" id="serverBar"></div>
        <div class="player-controls">
          <button class="subs-select ctl-btn" id="nextChip" hidden title="Play the next episode">▶ Next episode</button>
          <div class="ctl-field" id="audioField" hidden>
            <span class="ctl-cap">Audio</span>
            <select class="subs-select" id="audioSelect" aria-label="Audio language">
              <option value="auto">Auto</option>
            </select>
          </div>
          <div class="ctl-field" id="qualityField" hidden>
            <span class="ctl-cap">Video quality</span>
            <select class="subs-select" id="qualitySelect" aria-label="Video quality">
              <option value="auto">Auto</option>
            </select>
          </div>
          <div class="ctl-field" id="subsField">
            <span class="ctl-cap">Subtitles</span>
            <div class="ctl-line">
              <select class="subs-select" id="subsSelect" aria-label="Subtitles">
                <option value="">Off</option>
              </select>
              <button class="subs-select ctl-btn" id="subSizeBtn" title="Subtitle text size">Size: M</button>
              <span class="subs-sync" id="subSync" hidden>
                <button class="subs-select ctl-btn" id="subSyncMinus" title="Subtitles earlier (shortcut: z)">−</button>
                <button class="subs-select ctl-btn" id="subSyncVal" title="Subtitle sync — click to reset (shortcuts: z / x)">Sync: 0.00s</button>
                <button class="subs-select ctl-btn" id="subSyncPlus" title="Subtitles later (shortcut: x)">+</button>
              </span>
            </div>
          </div>
          <div class="ctl-field" id="playbackField">
            <span class="ctl-cap">Playback</span>
            <div class="ctl-line">
              <button class="subs-select ctl-btn" id="speedBtn" title="Playback speed (shortcuts: > / <)">Speed: 1x</button>
              <span class="vol-wrap">
                <button class="subs-select ctl-btn" id="moreBtn" title="More actions — picture-in-picture, download, ambient glow" aria-haspopup="menu" aria-expanded="false">More ▾</button>
                <div class="vol-pop more-pop" id="morePop" hidden>
                  <button class="subs-select ctl-btn" id="pipBtn" title="Picture in picture">⧉ PiP</button>
                  <button class="subs-select ctl-btn" id="downloadBtn" title="Download this video">↓ Download</button>
                  <button class="subs-select ctl-btn" id="dlFilesBtn" title="Download 4KHDHub files (MKV — best with VLC)">↓ 4K files</button>
                  <button class="subs-select ctl-btn" id="ambientBtn" title="Ambient glow behind the player">✨ Ambient</button>
                </div>
              </span>
              <span class="vol-wrap">
                <button class="subs-select ctl-btn" id="volBtn" title="Volume (shortcuts: ↑ / ↓)">🔊 100%</button>
                <div class="vol-pop" id="volPop" hidden>
                  <input id="volRange" type="range" min="10" max="2000" value="100" step="5" />
                  <span id="volLabel">100%</span>
                </div>
              </span>
            </div>
          </div>
        </div>
      </div>`;

    // server picker: Auto stays default. The per-title availability probe is
    // LAZY — it runs only when the user opens the Server dropdown (never on
    // watch load), so normal playback costs zero extra upstream calls. Cached
    // ~10 min server-side + page-session, so reopening is instant.
    const bar = view.querySelector('#serverBar');
    try {
      const labels = Player.PROVIDER_LABELS;
      const order = Player.SERVER_ORDER || [];
      const rank = (name) => {
        const position = order.indexOf(name);
        return position < 0 ? 999 : position;
      };
      let servers = [];
      try {
        servers = await API.servers(mediaId, episodeId);
      } catch (e) {}
      const avail = {}; // name -> true|false (populated once the probe runs)
      let probed = false;
      let probing = false;
      const optionsHtml = () => {
        const sel = bar.querySelector('#serverSelect');
        const cur = sel ? sel.value : '';
        let list = [...servers].sort((a, b) => rank(a.name) - rank(b.name));
        if (probed) list = list.filter((s) => avail[s.name] !== false || s.name === cur);
        return (
          `<option value="">Auto</option>` +
          list
            .map(({ name }) => {
              const state = avail[name];
              const tag = state === true ? ' ✓' : state === false ? ' — unavailable' : '';
              return `<option value="${name}">${labels[name] || name}${tag}</option>`;
            })
            .join('')
        );
      };
      bar.innerHTML =
        `<label class="server-pick">Server <select class="subs-select" id="serverSelect">` +
        `${optionsHtml()}</select><span class="probe-status" id="probeStatus"></span></label>` +
        `<span class="server-hint">Wait a few seconds, then switch servers if it still won't play — that usually works better.</span>`;
      const serverSelect = bar.querySelector('#serverSelect');
      const probeStatus = bar.querySelector('#probeStatus');
      serverSelect.addEventListener('change', () => {
        serverSelect.disabled = true;
        player.switchServer(serverSelect.value).finally(() => {
          serverSelect.disabled = false;
        });
      });
      const runProbe = () => {
        if (probing || probed) return;
        probing = true;
        if (probeStatus) {
          probeStatus.textContent = 'checking sources…';
          probeStatus.hidden = false;
        }
        probeTitleServers(mediaId, episodeId)
          .then((probe) => {
            if (!Array.isArray(probe)) return;
            for (const r of probe) avail[r.name] = r.available;
            probed = true;
            const cur = serverSelect.value;
            serverSelect.innerHTML = optionsHtml();
            if ([...serverSelect.options].some((o) => o.value === cur)) serverSelect.value = cur;
            if (probeStatus) probeStatus.hidden = true;
          })
          .catch(() => {
            if (probeStatus) probeStatus.hidden = true;
          })
          .finally(() => {
            probing = false;
          });
      };
      // Lazy trigger: any interaction that opens/prepares the dropdown.
      serverSelect.addEventListener('pointerdown', runProbe, { once: false });
      serverSelect.addEventListener('focus', runProbe);
      serverSelect.addEventListener('keydown', runProbe);
    } catch (e) {}

    // player — created immediately, no awaiting. The hls.js download starts
    // NOW in parallel with the sources fetch (both run concurrently instead of
    // serial), so the CDN/self-host script never delays stream discovery.
    const shell = view.querySelector('.player-shell');
    const player = new Player.MoviePlayer(shell);
    activePlayer = player;
    player.readyWhen(loadHls().catch(() => {}));
    const subsSelect = view.querySelector('#subsSelect');

    // toolbar: speed + overflow (PiP + download) + resume notice
    const speedBtn = view.querySelector('#speedBtn');
    const moreBtn = view.querySelector('#moreBtn');
    const morePop = view.querySelector('#morePop');
    const pipBtn = view.querySelector('#pipBtn');
    const downloadBtn = view.querySelector('#downloadBtn');
    if (!document.pictureInPictureEnabled || !document.createElement('video').requestPictureInPicture) {
      pipBtn.hidden = true;
    }
    moreBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      morePop.hidden = !morePop.hidden;
      moreBtn.setAttribute('aria-expanded', String(!morePop.hidden));
    });
    // Ambient glow toggle (persisted app-wide; also used by the anime player)
    const ambientBtn = view.querySelector('#ambientBtn');
    if (ambientBtn) {
      const ambientCtl = player.ambient();
      const paintAmbient = () => {
        ambientBtn.textContent = `✨ Ambient: ${ambientCtl.enabled ? 'On' : 'Off'}`;
        ambientBtn.classList.toggle('active-ctl', ambientCtl.enabled);
      };
      paintAmbient();
      ambientBtn.addEventListener('click', () => {
        ambientCtl.setEnabled(!ambientCtl.enabled);
        paintAmbient();
      });
    }
    shell.addEventListener('speed-change', (e) => {
      const r = Math.round(e.detail.rate * 100) / 100;
      speedBtn.textContent = `Speed: ${r}x`;
    });
    speedBtn.addEventListener('click', () => player.changeSpeed(0.25));
    pipBtn.addEventListener('click', () => player.togglePip());
    downloadBtn.addEventListener('click', () => {
      const href = player.downloadUrl();
      if (!href) return toastMsg('No stream loaded yet.');
      const a = document.createElement('a');
      a.href = href;
      a.download = ''; // same-origin → filename comes from Content-Disposition
      document.body.appendChild(a);
      a.click();
      a.remove();
      toastMsg('Download started — check your Downloads folder.');
    });

    // 4KHDHub files (Node API only): 2160p/1080p MKV sources for saving —
    // HEVC/REMUX won't play in the browser, but VLC/mpv handles them.
    const dlFilesBtn = view.querySelector('#dlFilesBtn');
    if (dlFilesBtn) {
      dlFilesBtn.addEventListener('click', async () => {
        morePop.hidden = true;
        const [s, e] = episodeId.includes('-') ? episodeId.split('-') : ['', ''];
        const q = new URLSearchParams({ mediaId });
        if (info && info.title) q.set('title', info.title);
        if (info && info.releaseDate) q.set('year', String(info.releaseDate).slice(0, 4));
        if (type === 'tv') {
          q.set('season', s);
          q.set('episode', e);
        }
        toastMsg('Looking up 4KHDHub files…');
        let items = [];
        let nodeOnly = false;
        try {
          const r = await fetch(`/downloads?${q.toString()}`);
          const isJson = (r.headers.get('content-type') || '').includes('application/json');
          if (r.ok && isJson) items = (await r.json()).items || [];
          else nodeOnly = !isJson; // static edge host — no Node /downloads route
        } catch {}
        if (nodeOnly) return toastMsg('4K downloads run on the Node backend — not available on this host.');
        if (!items.length) return toastMsg('No 4KHDHub files found for this title.');
        const overlay = document.createElement('div');
        overlay.className = 'modal-overlay';
        overlay.innerHTML = `
          <div class="modal-box" role="dialog" aria-label="Download files">
            <button class="modal-close" aria-label="Close">✕</button>
            <div class="dl-files">
              <h3>4KHDHub downloads</h3>
              <p class="dl-files-note">Saved as-is (MKV/HEVC) — play with VLC/mpv. Large files: resumable.</p>
              <div class="dl-files-list">
                ${items
                  .map(
                    (it, i) => `
                  <a class="dl-file" href="#" data-i="${i}">
                    <span class="dl-file-q">${escapeHtml(it.quality || 'HD')}</span>
                    <span class="dl-file-name">${escapeHtml(it.filename || title)}</span>
                    <span class="dl-file-meta">${escapeHtml([it.size, it.hoster].filter(Boolean).join(' · '))}</span>
                  </a>`
                  )
                  .join('')}
              </div>
            </div>
          </div>`;
        const close = () => overlay.remove();
        overlay.addEventListener('click', (ev) => {
          if (ev.target === overlay || ev.target.closest('.modal-close')) close();
        });
        overlay.querySelectorAll('.dl-file').forEach((row) => {
          row.addEventListener('click', (ev) => {
            ev.preventDefault();
            const it = items[Number(row.dataset.i)];
            if (!it) return;
            const p = new URLSearchParams({ url: it.url, title: it.filename || title });
            if (it.referer) p.set('ref', it.referer);
            if (it.ext) p.set('ext', it.ext);
            const a = document.createElement('a');
            a.href = `/download?${p.toString()}`;
            a.download = '';
            document.body.appendChild(a);
            a.click();
            a.remove();
            close();
            toastMsg('Download started — check your Downloads folder.');
          });
        });
        document.body.appendChild(overlay);
      });
    }
    // volume boost (>100% via Web Audio gain). Button shows the live %, popup
    // has a 10–2000% slider; the player routes through gain+limiter.
    const volBtn = view.querySelector('#volBtn');
    const volPop = view.querySelector('#volPop');
    const volRange = view.querySelector('#volRange');
    const volLabel = view.querySelector('#volLabel');
    const syncVol = (volume) => {
      const percent = Math.round(volume * 100);
      volRange.value = percent;
      volLabel.textContent = percent + '%';
      volBtn.textContent = (percent > 150 ? '🔊' : percent > 100 ? '🔉' : '🔈') + ' ' + percent + '%';
      volBtn.title = `Volume ${percent}% (boost beyond 100%; shortcut: ↑ / ↓)`;
    };
    volBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      volPop.hidden = !volPop.hidden;
    });
    volRange.addEventListener('input', () => player.setVolume(Number(volRange.value) / 100));
    player.shell.addEventListener('volume-change', (e) => syncVol(e.detail.volume));
    onDocClick = (e) => {
      if (!volPop.contains(e.target) && !volBtn.contains(e.target)) volPop.hidden = true;
      if (!morePop.contains(e.target) && !moreBtn.contains(e.target)) {
        morePop.hidden = true;
        moreBtn.setAttribute('aria-expanded', 'false');
      }
    };
    if (!watchDisposed) document.addEventListener('click', onDocClick);
    syncVol(player.getVolume());
    shell.addEventListener('progress-resumed', (e) => toastMsg(`Resumed from ${fmtTime(e.detail.pos)}`));
    // Subtitle UI lives on the 'subtitles-ready' event: tracks arrive on their
    // OWN timeline (GET /subtitles → player.setSubtitles) — potentially well
    // after first frame. sources-ready only refreshes the count/label and
    // reapplies the pick after a server switch.
    function refreshSubtitleUI() {
      const subs = player.subtitles || [];
      subsSelect.innerHTML = '<option value="">Off</option>' +
        subs.map((s, i) => `<option value="${i}">${escapeHtml(s.label || s.lang || 'Subtitle ' + (i + 1))}</option>`).join('');
      subsSelect.disabled = subs.length === 0;
      // Smart subtitles: auto-show the stored choice, else the English track
      // (autoSubtitle returns null for 'off' or when no subs exist).
      const auto = player.autoSubtitle();
      const autoIdx = auto ? subs.indexOf(auto) : -1;
      subsSelect.value = autoIdx >= 0 ? String(autoIdx) : '';
      player.loadSubtitle(auto ? auto.url : '', auto ? auto.label : '');
      if (auto && !localStorage.getItem('cinephile-subtitle')) {
        localStorage.setItem('cinephile-subtitle', auto.label); // remember across views
      }
    }
    shell.addEventListener('subtitles-ready', () => refreshSubtitleUI());
    shell.addEventListener('sources-ready', (e) => {
      // sync the dropdown to whoever actually won (auto races and fallbacks
      // may land on a server the user never picked)
      const serverSelect = bar.querySelector('#serverSelect');
      if (serverSelect && e.detail.provider !== undefined) {
        const known = [...serverSelect.options].some((opt) => opt.value === (e.detail.provider || ''));
        if (known) serverSelect.value = e.detail.provider || '';
      }
      if ((player.subtitles || []).length) refreshSubtitleUI(); // server switch → reapply
      collectDubs();
    });
    subsSelect.addEventListener('change', () => {
      const selected = subsSelect.value;
      const sub = selected === '' ? null : (player.subtitles || [])[parseInt(selected, 10)];
      player.loadSubtitle(sub ? sub.url : '', sub ? sub.label : '');
      localStorage.setItem('cinephile-subtitle', sub ? sub.label : 'off'); // Off = remember "no subs"
    });
    // subtitle size cycler (S/M/L/XL), persisted by the player
    const subSizeBtn = view.querySelector('#subSizeBtn');
    const paintSubSize = () => {
      subSizeBtn.textContent = `Size: ${player._subSize || 'M'}`;
    };
    paintSubSize();
    subSizeBtn.addEventListener('click', () => {
      const order = ['S', 'M', 'L', 'XL'];
      const next = order[(order.indexOf(player._subSize || 'M') + 1) % order.length];
      player.setSubSize(next);
      paintSubSize();
    });
    shell.addEventListener('subtitle-error', (e) => {
      // auto-recover: the dead track is now blacklisted in the player, so
      // re-running autoSubtitle picks the NEXT English track (null when out)
      toastMsg(`Subtitle failed to load${e.detail.label ? ': ' + e.detail.label : ''} — trying the next one…`);
      const next = player.autoSubtitle();
      if (next) player.loadSubtitle(next.url, next.label);
    });
    // ---- subtitle sync widget: per title+episode timing offset. ±0.5s buttons
    // here, ±0.05s fine-tune via z/x keys, click the value to reset. Offset is
    // re-applied instantly from the stashed raw cues (no refetch) and persisted
    // under 'cinephile-subsync'. The player also auto-corrects fps mismatches.
    const SUB_SYNC_KEY = 'cinephile-subsync';
    const syncBox = view.querySelector('#subSync');
    const syncVal = view.querySelector('#subSyncVal');
    const syncKey = `${mediaId}/${episodeId}`;
    let storedSync = 0;
    try {
      storedSync = Number((JSON.parse(localStorage.getItem(SUB_SYNC_KEY) || '{}')[syncKey])) || 0;
    } catch (e) {}
    const showSync = (off) => {
      syncBox.hidden = (player.subtitles || []).length === 0;
      syncVal.textContent = `Sync: ${off > 0 ? '+' : ''}${Number(off).toFixed(2)}s`;
    };
    shell.addEventListener('subtitle-sync', (e) => {
      showSync(e.detail.offset);
      try {
        const map = JSON.parse(localStorage.getItem(SUB_SYNC_KEY) || '{}');
        if (e.detail.offset) map[syncKey] = e.detail.offset;
        else delete map[syncKey];
        localStorage.setItem(SUB_SYNC_KEY, JSON.stringify(map));
      } catch (err) {}
    });
    shell.addEventListener('subtitles-ready', () => showSync(player._subOffset || 0));
    view.querySelector('#subSyncMinus').onclick = () => player.setSubtitleOffset((player._subOffset || 0) - 0.5);
    view.querySelector('#subSyncPlus').onclick = () => player.setSubtitleOffset((player._subOffset || 0) + 0.5);
    syncVal.onclick = () => player.setSubtitleOffset(0);
    player.setSubtitleOffset(storedSync); // re-apply the saved offset for this title
    // audio dropdown — lists every dub across the dub-capable servers, not just
    // the current one. Picking a language that lives on another server switches
    // to it automatically. Resolution-suffixed labels (English-Hindi-1080p)
    // mean the language is merged into the stream — no choice needed, skip.
    const DUB_LABELS = { esla: 'Spanish (LATAM)', ptbr: 'Portuguese (BR)' };
    const audioSelect = view.querySelector('#audioSelect');
    const audioField = view.querySelector('#audioField');
    const dubOwner = {}; // dub -> server name
    let audioProbeDone = false;

    function renderAudioSelect() {
      const dubs = Object.keys(dubOwner);
      if (!dubs.length) {
        audioField.hidden = true;
        return;
      }
      audioField.hidden = false;
      audioSelect.innerHTML =
        '<option value="auto">Auto</option>' +
        dubs.map((d) => `<option value="${d}">${DUB_LABELS[d] || d}</option>`).join('');
      audioSelect.value = dubOwner[player.audio] ? player.audio : 'auto';
    }

    async function collectDubs() {
      const clean = (d) => Boolean(d) && !/\d{3,4}p$/i.test(d);
      (player.sources || []).forEach((s) => {
        if (clean(s.dub) && !dubOwner[s.dub]) dubOwner[s.dub] = player.server || player.provider;
      });
      if (!audioProbeDone) {
        audioProbeDone = true;
        try {
          const res = await API.dubs(mediaId, episodeId);
          for (const [server, list] of Object.entries(res)) {
            (list || []).forEach((d) => {
              if (clean(d) && !dubOwner[d]) dubOwner[d] = server;
            });
          }
        } catch (e) {}
      }
      renderAudioSelect();
    }

    audioSelect.addEventListener('change', (e) => {
      const value = e.target.value;
      if (!value || value === 'auto') {
        player.setAudio('auto');
        return;
      }
      const owner = dubOwner[value];
      const current = player.server || player.provider;
      if (owner && owner !== current) {
        // language lives on another server — switch, then apply it
        const serverSelect = bar.querySelector('#serverSelect');
        if (serverSelect) serverSelect.value = owner;
        player
          .switchServer(owner)
          .then(() => {
            player.setAudio(value);
            audioSelect.value = value;
          })
          .catch(() => {
            audioSelect.value = 'auto';
            renderAudioSelect();
          });
        return;
      }
      player.setAudio(value);
      audioSelect.value = value;
    });

    // quality picker — populated when the manifest/sources load; the player
    // re-applies the stored choice (localStorage) on every new manifest
    const qualitySelect = view.querySelector('#qualitySelect');
    const qualityField = view.querySelector('#qualityField');
    qualitySelect.addEventListener('change', () => player.setQuality(qualitySelect.value));
    shell.addEventListener('quality-ready', (e) => {
      const levels = (e.detail.levels || []).map(String);
      if (!levels.length) {
        qualityField.hidden = true;
        return;
      }
      qualityField.hidden = false;
      qualitySelect.innerHTML =
        '<option value="auto">Auto</option>' +
        levels.map((h) => `<option value="${h}">${h}p</option>`).join('');
      qualitySelect.value = levels.includes(String(player.quality)) ? player.quality : 'auto';
    });
    // Subtitle enrichment fired NOW, in parallel with player.load — it rides
    // its own endpoint and attaches whenever it lands (never blocks play).
    API.subtitles(mediaId, episodeId)
      .then((res) => player.setSubtitles(res && res.subtitles))
      .catch(() => {}); // silent — zero tracks is a fine outcome

    // ---- next episode (TV): click straight into the next one, no detail-page
    // round trip. Cross-season-aware (S1 finale → S2E1). ROBUSTNESS: never
    // depends on the single awaited /info attempt above — if it failed (fresh
    // server, blip), we retry independently here; both paths share one apply().
    const nextBtn = view.querySelector('.next-ep');
    const nextChip = view.querySelector('#nextChip');
    const applyNext = (rawEpisodes) => {
      if (!Array.isArray(rawEpisodes) || !rawEpisodes.length || !nextBtn) return false;
      // normalize whatever episodeId shape arrives ('2-10', 's2e10', '2/e10')
      const parseEpisodeId = (value) => {
        const parsed = String(value).match(/^(?:s)?(\d+)(?:e|[-/])(\d+)$/i);
        return parsed ? [Number(parsed[1]), Number(parsed[2])] : null;
      };
      const episodes = [...rawEpisodes].sort((a, b) => a.season - b.season || a.number - b.number);
      // exact id match first, structured fallback (NEVER default to episodes[0])
      let currentIndex = episodes.findIndex((episode) => String(episode.id) === String(episodeId));
      if (currentIndex < 0) {
        const current = parseEpisodeId(episodeId);
        if (!current) return false;
        currentIndex = episodes.findIndex((episode) => episode.season === current[0] && episode.number === current[1]);
      }
      if (currentIndex < 0) return false;
      const nextEpisode = episodes[currentIndex + 1];
      if (!nextEpisode) return false; // last episode — nothing to offer
      player.setNextEpisode(nextEpisode.id);
      // Prefetch the NEXT episode's sources once the pre-end window opens:
      // warms server-side last-known-good/dead-mark caches so clicking Next
      // resolves near-instantly. Fire-and-forget, once per view.
      shell.addEventListener(
        'up-next',
        () => {
          if (player.mediaId === mediaId) API.sources(mediaId, nextEpisode.id).catch(() => {});
        },
        { once: true }
      );
      const goNext = () => { navigate(`/watch/${type}/${id}/${nextEpisode.id}`); };
      nextBtn.onclick = goNext;
      nextChip.onclick = goNext;
      nextChip.hidden = false;
      nextChip.textContent = `▶ S${nextEpisode.season} · E${nextEpisode.number}`;
      return true;
    };
    const wirePillReveal = () => {
      if (!nextBtn) return;
      const reveal = () => { if (player.nextEpisodeId) nextBtn.classList.add('show'); };
      shell.addEventListener('up-next', reveal);
      shell.addEventListener('episode-ended', reveal);
    };
    wirePillReveal();
    if (type === 'tv') {
      if (!applyNext(info && info.episodes)) {
        API.info(mediaId)
          .then((freshInfo) => applyNext(freshInfo && freshInfo.episodes))
          .catch(() => {}); // silent: last-episode/no-data hides the affordance
      }
    }

    player.load({ mediaId, episodeId, title, image: info ? info.image : '', imdbId: info ? info.imdbId : null });
    shell.addEventListener('torrent-vpn', () => {
      toastMsg('Peer mode shares your IP with other downloaders — a VPN is recommended.');
    });
    shell.addEventListener('torrent-ready', (e) => {
      toastMsg(`Playing peer copy${e.detail.seeds ? ` (${e.detail.seeds} seeds)` : ''} — thanks for seeding back.`);
    });
  };

  // ---------------- router (History API — real paths for SEO) ----------------
  function parseRoute() {
    let path = location.pathname.replace(/^\//, '');
    let query = location.search.replace(/^\?/, '');
    // Legacy hash links still work: /#/movies -> /movies
    if (location.hash.startsWith('#/')) {
      const legacy = location.hash.slice(1);
      const [lp, lq] = legacy.split('?');
      path = lp.replace(/^\//, '');
      query = lq || query;
    }
    const parts = path.split('/').filter(Boolean).map((p) => decodeURIComponent(p));
    const params = Object.fromEntries(new URLSearchParams(query || ''));
    return { parts, params };
  }
  function stripLegacyHash() {
    if (location.hash.startsWith('#/')) {
      try { history.replaceState(null, '', location.hash.slice(1) || '/'); } catch (e) {}
    }
  }
  function navigate(href, replace = false) {
    if (!href) return;
    const target = String(href);
    if (replace) history.replaceState(null, '', target);
    else history.pushState(null, '', target);
    route();
  }

  // Same-origin <a href="/..."> links stay SPA-fast but keep real hrefs so
  // crawlers can follow them (hash links were invisible to search engines).
  document.addEventListener('click', (e) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const a = e.target.closest('a[href]');
    if (!a || (a.target && a.target !== '_self') || a.hasAttribute('download')) return;
    const href = a.getAttribute('href');
    if (!href || href.startsWith('#') || href.startsWith('http') || href.startsWith('//') || href.startsWith('mailto:') || href.startsWith('tel:')) return;
    e.preventDefault();
    navigate(href);
  });

  const CANONICAL_ORIGIN = SHARE_ORIGIN;
  function setCanonical() {
    try {
      let link = document.querySelector('link[rel="canonical"]');
      if (!link) { link = document.createElement('link'); link.rel = 'canonical'; document.head.appendChild(link); }
      link.href = CANONICAL_ORIGIN + location.pathname;
    } catch (e) {}
  }

  // Subtle cross-view fade (CSS, reduced-motion aware): every route swap
  // re-triggers the animation on <main> so navigation feels smooth instead of
  // an abrupt content replace. The skeleton screens still do the "loading"
  // work; this only softens the transition itself.
  let firstRoute = true;
  function paintRoute() {
    if (firstRoute) {
      firstRoute = false;
      return;
    }
    view.classList.remove('route-fade');
    void view.offsetWidth; // restart the CSS animation
    view.classList.add('route-fade');
  }

  async function route() {
    stripLegacyHash();
    setCanonical();
    destroySpotlight();
    const { parts, params } = parseRoute();
    destroyAnimeHls();
    stopActivePlayer();
    if (watchCleanup) {
      try { watchCleanup(); } catch (e) {}
      watchCleanup = null;
    }
    // The SSR home markup only survives until the first navigation — any
    // other view replaces it, so the flag must not outlive that render
    // (otherwise a later home visit would skip its template and query DOM
    // that no longer exists).
    if (parts.length) {
      // Deep link (/watch/…, /movies…): the server's pre-rendered HOME is
      // stale for this URL. index.html's head script already hides it before
      // the first paint; dropping the nodes here as well closes the second
      // window — between removing the flag (which re-exposes it) and the async
      // view actually rendering — so a refresh never flashes the home page.
      view.textContent = '';
      view.removeAttribute('data-ssr-home');
    }
    paintRoute();
    if (!parts.length) return views.home();
    switch (parts[0]) {
      case 'movie':
      case 'tv':
        if (parts[1]) return views.detail({ type: parts[0], id: parts[1] });
        break;
      case 'watch':
        if (parts[1] && parts[2]) return views.watch({ type: parts[1], id: parts[2], episodeId: parts[3] || '1-1', torrent: params.torrent });
        break;
      case 'movies':
        return views.browse({ kind: 'movies' });
      case 'tv-shows':
        return views.browse({ kind: 'tv-shows' });
      case 'top-rated':
        return views.browse({ kind: 'top-rated' });
      case 'imdb75':
        return views.browse({ kind: 'imdb75' });
      case 'genre':
        if (parts[1]) return views.browse({ kind: 'genre', genre: parts[1] });
        break;
      case 'anime':
        if (parts[1]) return views.animeDetail({ id: parts[1] });
        return views.anime({ q: params.q });
      case 'anime-watch':
        if (parts[1]) return views.animeWatch({ id: parts[1], ep: parts[2] || 1, dub: params.dub === '1' });
        break;
      case 'search':
        if (params.q) return views.search({ q: params.q });
        break;
      case 'collection':
        if (parts[1]) return views.collection({ id: parts[1] });
        break;
    }
    views.home();
  }

  startPresence();
  window.addEventListener('popstate', route);
  // Legacy hash deep link on first load: rewrite to a path (no history entry).
  stripLegacyHash();
  route();
})();
