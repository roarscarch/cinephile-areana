// functions/[[path]].js — Cloudflare Pages Function: entire metadata API.
// (The [[path]] name is a Pages routing convention = catch-all route.)
//
// Same routes as the Express app (src/routes/*.js), same JSON shapes.
// Not ported: SSR home (client hydrates — the no-ssr guard covers it),
// /download (needs ffmpeg — 302s to the Vercel deployment, untouched),
// rate limiter (Cloudflare edge absorbs it).
//
// Static assets fall through to env.ASSETS (Pages static); HTML responses get
// the same window.__CFG__ injection as the Express app.

import { CinephileHQ } from './lib/tmdb.js';
import { fetchSubdlVtt } from './lib/subtitles.js';
import { signPlayUrl } from './lib/extractor.js';

function signOrigins(env) {
  return new Set(
    String(env.ALLOW_ORIGINS || 'cinephilia.in,cinephilia-vercel.vercel.app,cinephiles-areana.vercel.app,cinephile-areana.pages.dev,localhost,127.0.0.1')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );
}
function signOriginAllowed(env, request) {
  const o = request.headers.get('Origin');
  if (!o) return true;
  try {
    const h = new URL(o).hostname.toLowerCase();
    const set = signOrigins(env);
    if (set.has(h)) return true;
    return [...set].some((d) => d !== 'localhost' && d !== '127.0.0.1' && (h === d || h.endsWith('.' + d)));
  } catch {
    return false;
  }
}

const PLAY_WORKER_DEFAULT = 'https://cinephile-play.cinephilia-areana.workers.dev';
const DOWNLOAD_FALLBACK_DEFAULT = 'https://cinephilia-vercel.vercel.app';
const SHARE_ORIGIN_DEFAULT = 'https://cinephilia.in';

function runtimeCfg(env) {
  const cfg = {};
  if (env.API_PROXY_URL) {
    const proxy = String(env.API_PROXY_URL).trim();
    if (proxy) cfg.apiProxy = proxy;
  }
  if (env.API_MIRRORS) {
    const mirrors = String(env.API_MIRRORS).split(',').map((u) => u.trim()).filter(Boolean);
    if (mirrors.length) cfg.mirrors = mirrors;
  }
  const playProxyBase = String(env.PLAY_PROXY_BASE || PLAY_WORKER_DEFAULT).trim().replace(/\/$/, '');
  if (playProxyBase) cfg.playProxyBase = playProxyBase;
  const shareOrigin = String(env.SHARE_ORIGIN || SHARE_ORIGIN_DEFAULT).trim().replace(/\/$/, '');
  if (shareOrigin) cfg.shareOrigin = shareOrigin;
  const originFallback = String(env.ORIGIN_PROXY_FALLBACK || shareOrigin || '').trim().replace(/\/$/, '');
  if (originFallback) cfg.originProxyFallback = originFallback;
  if (env.CORS_OPEN_HOSTS) {
    const hosts = String(env.CORS_OPEN_HOSTS).split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
    if (hosts.length) cfg.corsOpenHosts = hosts;
  }
  return cfg;
}

function injectRuntimeCfg(html, env) {
  const tag = `<script>window.__CFG__=${JSON.stringify(runtimeCfg(env)).replace(/</g, '\\u003c')};</script>`;
  return html.includes('</head>') ? html.replace('</head>', `${tag}</head>`) : html;
}

async function serveAppHtml(env, url) {
  const response = await env.ASSETS.fetch(new URL('/index.html', url));
  if (!response.ok) return response;
  const headers = new Headers(response.headers);
  headers.delete('Content-Encoding');
  headers.delete('Content-Length');
  headers.delete('ETag');
  headers.set('Content-Type', 'text/html; charset=utf-8');
  headers.set('Cache-Control', 'no-cache');
  return new Response(injectRuntimeCfg(await response.text(), env), {
    status: response.status,
    headers,
  });
}

let flix = null;
function getFlix(env) {
  if (!flix) flix = new CinephileHQ(env);
  return flix;
}

function json(data, { status = 200, cache = null } = {}) {
  const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' };
  if (cache) headers['Cache-Control'] = cache;
  return new Response(JSON.stringify(data), { status, headers });
}
const err = (message, status = 500) => json({ error: message }, { status });

// Edge-cache wrapper for idempotent GETs (listings, info, subs, dubs).
// /sources is deliberately NOT edge-cached (tokenized per-user URLs).
async function cachedJson(request, ctx, ttlS, fn, extraHeaders = {}) {
  const cache = caches.default;
  try {
    const hit = await cache.match(request);
    if (hit) return hit;
  } catch {}
  const data = await fn();
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': `public, max-age=300, s-maxage=${ttlS}, stale-while-revalidate=86400`,
    ...extraHeaders,
  };
  const res = new Response(JSON.stringify(data), { headers });
  try {
    ctx.waitUntil(cache.put(request, res.clone()));
  } catch {}
  return res;
}


// ---- Community Picks + Live Presence (Cloudflare D1, env.ANALYTICS_DB) ----
// Zero-login viewer recommendations + anonymous tab presence. Tables are
// auto-created on first request (per-isolate memoized promise). Without the
// D1 binding both features degrade gracefully: picks=[] / online=0.
const PICK_MOODS = ['Hidden Gem', 'Mind-Bending', 'Late Night', 'Masterpiece', 'Tearjerker', 'Pure Adrenaline'];
let _d1Ready = null;
async function ensureD1(env) {
  const db = env && env.ANALYTICS_DB;
  if (!db) return null;
  if (!_d1Ready) {
    _d1Ready = Promise.all([
      db.prepare(`CREATE TABLE IF NOT EXISTS community_picks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        media_id TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL,
        image TEXT,
        release_year TEXT,
        rating REAL DEFAULT 0,
        note TEXT NOT NULL,
        mood TEXT DEFAULT 'Hidden Gem',
        author TEXT DEFAULT 'Anonymous',
        votes INTEGER DEFAULT 1,
        created_at INTEGER NOT NULL
      )`).run(),
      db.prepare(`CREATE TABLE IF NOT EXISTS live_presence (
        sid TEXT PRIMARY KEY,
        seen_at INTEGER NOT NULL
      )`).run(),
    ]).then(() => db).catch(() => { _d1Ready = null; return null; });
  }
  return _d1Ready;
}
function clientIp(request) {
  return request.headers.get('CF-Connecting-IP') || (request.headers.get('X-Forwarded-For') || '').split(',')[0].trim() || 'unknown';
}
// Best-effort per-isolate rate cap (Pages edge absorbs sustained abuse).
const _rateBuckets = new Map();
function rateOk(key, max, windowMs) {
  const now = Date.now();
  let b = _rateBuckets.get(key);
  if (!b || b.reset < now) { b = { count: 0, reset: now + windowMs }; _rateBuckets.set(key, b); }
  b.count++;
  if (_rateBuckets.size > 5000) for (const [k, v] of _rateBuckets) if (v.reset < now) _rateBuckets.delete(k);
  return b.count <= max;
}
const clip = (v, n) => String(v == null ? '' : v).trim().slice(0, n);

export async function onRequest({ request, env, params, next, waitUntil }) {
  const ctx = { waitUntil };
  const url = new URL(request.url);
  const seg = url.pathname.split('/').filter(Boolean);
  const q = url.searchParams;

  if (request.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Access-Control-Max-Age': '86400',
      },
    });
  }

  // ---- POST routes: community picks + presence (D1) ----
  if (request.method === 'POST') {
    try {
      const ip = clientIp(request);
      if (a === 'picks' && seg.length === 1) {
        const db = await ensureD1(env);
        if (!db) return err('Picks unavailable', 503);
        if (!rateOk(`pick:${ip}`, 10, 60 * 60 * 1000)) return err('Slow down — too many picks', 429);
        let body = {};
        try { body = await request.json(); } catch { return err('Invalid JSON body', 400); }
        const mediaId = clip(body.mediaId, 40);
        if (!/^(movie|tv)\/\d+$/.test(mediaId)) return err('Invalid mediaId', 400);
        const title = clip(body.title, 140);
        if (!title) return err('Title is required', 400);
        const image = clip(body.image, 300);
        if (image && !/^https:\/\/image\.tmdb\.org\//.test(image)) return err('Invalid poster URL', 400);
        const note = clip(body.note, 400);
        if (note.length < 4 || note.length > 160) return err('Note must be 4–160 characters', 400);
        const mood = PICK_MOODS.includes(body.mood) ? body.mood : 'Hidden Gem';
        const author = clip(body.author, 24) || 'Anonymous';
        const rating = Math.min(10, Math.max(0, Number(body.rating) || 0));
        const releaseYear = clip(body.releaseYear ?? body.release_year, 10);
        const now = Date.now();
        await db.prepare(
          `INSERT INTO community_picks (media_id, title, image, release_year, rating, note, mood, author, votes, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
           ON CONFLICT(media_id) DO UPDATE SET
             title = excluded.title, image = excluded.image, release_year = excluded.release_year,
             rating = excluded.rating, note = excluded.note, mood = excluded.mood, author = excluded.author,
             votes = votes + 1`
        ).bind(mediaId, title, image || null, releaseYear || null, rating, note, mood, author, now).run();
        const row = await db.prepare('SELECT * FROM community_picks WHERE media_id = ?').bind(mediaId).first();
        return json({ pick: row }, { status: 201 });
      }
      if (a === 'picks' && seg.length === 3 && c === 'vote') {
        const db = await ensureD1(env);
        if (!db) return err('Picks unavailable', 503);
        if (!/^\d+$/.test(b)) return err('Invalid pick id', 400);
        if (!rateOk(`vote:${ip}`, 60, 60 * 60 * 1000)) return err('Slow down', 429);
        const res = await db.prepare('UPDATE community_picks SET votes = votes + 1 WHERE id = ?').bind(Number(b)).run();
        if (!res.meta || !res.meta.changes) return err('Pick not found', 404);
        const row = await db.prepare('SELECT id, votes FROM community_picks WHERE id = ?').bind(Number(b)).first();
        return json({ id: Number(b), votes: row ? row.votes : null });
      }
      if (a === 'presence' && seg.length === 1) {
        const db = await ensureD1(env);
        if (!db) return json({ online: 0 });
        let body = {};
        try { body = await request.json(); } catch {}
        const sid = clip(body.sid, 64);
        const now = Date.now();
        if (sid && /^[\w-]+$/.test(sid)) {
          await db.prepare(
            'INSERT INTO live_presence (sid, seen_at) VALUES (?, ?) ON CONFLICT(sid) DO UPDATE SET seen_at = excluded.seen_at'
          ).bind(sid, now).run();
        }
        // Probabilistic prune of dead tabs (rows idle > 10 min).
        if (Math.random() < 0.05 && typeof waitUntil === 'function') {
          try { waitUntil(db.prepare('DELETE FROM live_presence WHERE seen_at < ?').bind(now - 10 * 60 * 1000).run()); } catch {}
        }
        const row = await db.prepare('SELECT COUNT(*) AS n FROM live_presence WHERE seen_at > ?').bind(now - 3 * 60 * 1000).first();
        return json({ online: row ? Number(row.n) || 0 : 0 }, { cache: 'no-store' });
      }
      return err('Method not allowed', 405);
    } catch (e) {
      return err(e.message || 'Something broke!', 500);
    }
  }
  if (request.method !== 'GET') return err('Method not allowed', 405);

  const wantsHtml = String(request.headers.get('accept') || '').includes('text/html') && !q.has('query') && !q.has('page');

  try {
    const api = getFlix(env);
    const [a, b, c, d] = seg;

    // ---- health ----
    if (seg.length === 1 && a === 'health') {
      return json({ ok: true, edge: 'cinephile-areana', ts: Date.now() });
    }

    // ---- health/upstreams: routing introspection (mirrors Express
    // /health/upstreams minus the live probe — edge isolates are stateless
    // so breakers aren't meaningful here; config + env override are).
    // No secrets: referers shown as (set)/(missing), never values.
    if (seg.length === 2 && a === 'health' && b === 'upstreams') {
      const { loadUpstreams } = await import('./lib/upstreams.js');
      const table = loadUpstreams(env);
      const fams = {};
      for (const [name, fam] of Object.entries(table.families || {})) {
        fams[name] = {
          api: fam.api,
          referer: fam.referer ? '(set)' : '(missing)',
          providers: (fam.providers || []).map((p) => p.name),
          count: (fam.providers || []).length,
        };
      }
      return json({
        ok: true, edge: 'cinephile-areana', version: table.version, ts: Date.now(),
        families: fams, envOverride: Boolean(env.UPSTREAMS_JSON), canary: table.canary || {},
      });
    }

    // ---- sign: mint a signed proxy URL (subtitle tracks; same-origin only,
    // no ACAO header). No strict per-IP cap here — Pages has no durable
    // counters; the 2h expiry + origin check carry the protection.
    if (a === 'sign' && seg.length === 1) {
      if (!signOriginAllowed(env, request)) return err('Forbidden origin', 403);
      const target = q.get('url');
      if (!target || !/^https?:\/\//i.test(target)) return err('Valid url required', 400);
      const play = await signPlayUrl(env, { url: target, referer: q.get('ref'), origin: q.get('origin') });
      if (!play) return err('Signing not configured', 503);
      return json({ play });
    }

    // ---- /sitemap.xml: canonical sitemap is generated by the Vercel app ----
    if (seg.length === 1 && a === 'sitemap.xml') {
      const base = (env.SITEMAP_ORIGIN || 'https://cinephiles-areana.vercel.app').replace(/\/$/, '');
      try {
        const r = await fetch(`${base}/sitemap.xml`);
        return new Response(r.body, {
          status: r.status,
          headers: { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'public, max-age=1800' },
        });
      } catch (e) {
        return err('sitemap unavailable', 502);
      }
    }

    // ---- /play: video bytes live on the dedicated Worker, never here ----
    if (a === 'play') {
      const base = (env.PLAY_PROXY_BASE || PLAY_WORKER_DEFAULT).replace(/\/$/, '');
      const target = `${base}${url.pathname}${url.search}`;
      return Response.redirect(target, 302);
    }

    // ---- /download: needs ffmpeg + long-lived connections — neither exists
    // on serverless (Vercel kills functions at 60 s mid-movie, Workers have
    // no ffmpeg). Direct-file downloads (mp4, no subs) are a plain
    // byte-passthrough that CAN finish for episode-sized files, so those
    // hand off to the Vercel deployment (untouched). Anything needing a
    // remux (hls=1 or subtitle muxing) would die mid-stream with
    // ERR_INVALID_RESPONSE — fail fast here with an explanation instead of
    // navigating the user to a dead error page.
    if (a === 'download') {
      const needsRemux = q.get('hls') === '1' || (q.get('subs') || '').trim() !== '';
      if (needsRemux) {
        const back = `<a href="javascript:history.back()">← back to the movie</a>`;
        return new Response(
          `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Download unavailable</title></head>` +
            `<body style="font-family:system-ui;background:#0a0a12;color:#eee;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0">` +
            `<main style="max-width:34rem;padding:2rem;text-align:center">` +
            `<h1>Movie downloads need the self-hosted app</h1>` +
            `<p>Converting this stream to MP4 takes minutes, but free serverless hosting kills ` +
            `long downloads mid-file. Direct episode files still download fine.</p>` +
            `<p>For full-movie downloads, run <code>docker compose up -d --build</code> ` +
            `on your own machine (ffmpeg included) and download from there.</p>` +
            `<p>${back}</p></main></body></html>`,
          { status: 422, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
        );
      }
      const base = (env.DOWNLOAD_FALLBACK || DOWNLOAD_FALLBACK_DEFAULT).replace(/\/$/, '');
      return Response.redirect(`${base}${url.pathname}${url.search}`, 302);
    }

    // ---- community picks (top by votes, edge-cached 30s) ----
    if (a === 'picks' && seg.length === 1) {
      const db = await ensureD1(env);
      if (!db) return json({ picks: [] });
      return cachedJson(request, ctx, 30, async () => {
        const { results } = await db.prepare(
          'SELECT * FROM community_picks ORDER BY votes DESC, created_at DESC LIMIT 18'
        ).all();
        return { picks: results || [] };
      });
    }
    if (a === 'presence' && seg.length === 1) {
      const db = await ensureD1(env);
      if (!db) return json({ online: 0 }, { cache: 'no-store' });
      const now = Date.now();
      if (Math.random() < 0.05) {
        try { ctx.waitUntil(db.prepare('DELETE FROM live_presence WHERE seen_at < ?').bind(now - 10 * 60 * 1000).run()); } catch {}
      }
      const row = await db.prepare('SELECT COUNT(*) AS n FROM live_presence WHERE seen_at > ?').bind(now - 3 * 60 * 1000).first();
      return json({ online: row ? Number(row.n) || 0 : 0 }, { cache: 'no-store' });
    }

    // ---- search ----
    if (a === 'search' && seg.length === 1 && !wantsHtml) {
      const query = q.get('query');
      if (!query) return err('Query parameter is required', 400);
      return json(await api.search(query, parseInt(q.get('page') || '1', 10)));
    }

    // ---- info (mediaId contains a slash: /info/movie/603) ----
    if (a === 'info' && seg.length === 3) {
      const mediaId = `${b}/${c}`;
      if (!/^(movie|tv)\/[\w-]+$/.test(mediaId)) return err('Invalid media ID format', 400);
      const info = await api.fetchMediaInfo(mediaId);
      if (!info) return err('Media not found', 404);
      return cachedJson(request, ctx, 3600, async () => info);
    }

    // ---- collection (franchise parts in release-date order) ----
    if (a === 'collection' && seg.length === 2 && /^\d+$/.test(b)) {
      const data = await api.fetchCollection(b);
      if (!data || !data.parts.length) return err('Collection not found', 404);
      return cachedJson(request, ctx, 3600, async () => data);
    }

    // ---- sources ----
    if (a === 'sources' && seg.length === 2) {
      const mediaId = q.get('mediaId');
      if (!mediaId) return err('mediaId query parameter is required', 400);
      const skip = q.get('skip') ? String(q.get('skip')).split(',').map((s) => s.trim()).filter(Boolean) : [];
      const sources = await api.fetchEpisodeSources(b, mediaId, q.get('server'), skip);
      if (!sources || !(sources.sources || []).length) {
        return json({
          provider: (sources && sources.provider) || q.get('server') || null,
          sources: [],
          subtitles: [],
          message: 'No sources available — try another server',
        });
      }
      return json(sources);
    }

    // ---- servers ----
    if (a === 'servers' && seg.length === 2) {
      if (!q.get('mediaId')) return err('mediaId query parameter is required', 400);
      const probe = q.get('probe') === '1' || q.get('probe') === 'true';
      const servers = probe
        ? await api.probeEpisodeServers(b, q.get('mediaId'))
        : await api.fetchEpisodeServers(b, q.get('mediaId'));
      if (!servers || !servers.length) return err('No servers found', 404);
      return json(servers);
    }

    // ---- subtitles/subdl (zip -> vtt) ----
    if (a === 'subtitles' && b === 'subdl' && seg.length === 2) {
      const zip = q.get('zip');
      if (!zip) return err('zip parameter is required', 400);
      const vtt = await fetchSubdlVtt(env, zip, q.get('ep'));
      return new Response(vtt, {
        headers: {
          'Content-Type': 'text/vtt; charset=utf-8',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'public, max-age=86400',
        },
      });
    }

    // ---- subtitles tracks ----
    if (a === 'subtitles' && seg.length === 2) {
      if (!q.get('mediaId')) return err('mediaId query parameter is required', 400);
      return cachedJson(request, ctx, 3600, async () => ({
        subtitles: await api.fetchEpisodeSubtitles(b, q.get('mediaId')),
      }));
    }

    // ---- dubs ----
    if (a === 'dubs' && seg.length === 2) {
      if (!q.get('mediaId')) return err('mediaId query parameter is required', 400);
      return cachedJson(request, ctx, 3600, async () => api.fetchDubs(b, q.get('mediaId')));
    }

    // ---- browse ----
    if (a === 'recent' && (b === 'movies' || b === 'tv') && seg.length === 2) {
      return cachedJson(request, ctx, 3600, async () =>
        b === 'movies' ? api.fetchRecentMovies() : api.fetchRecentTvShows()
      );
    }
    if (a === 'trending' && (b === 'movies' || b === 'tv') && seg.length === 2) {
      return cachedJson(request, ctx, 3600, async () =>
        b === 'movies' ? api.fetchTrendingMovies() : api.fetchTrendingTvShows()
      );
    }
    if ((a === 'movies' || a === 'tv') && seg.length === 1 && !wantsHtml) {
      const page = parseInt(q.get('page') || '1', 10);
      return cachedJson(request, ctx, 3600, async () =>
        a === 'movies' ? api.fetchMoviesByPage(page) : api.fetchTvShowsByPage(page)
      );
    }
    if (a === 'genre' && seg.length === 2 && !wantsHtml) {
      const page = parseInt(q.get('page') || '1', 10);
      return cachedJson(request, ctx, 3600, async () => api.fetchByGenre(b, page));
    }
    if (a === 'top-imdb' && seg.length === 1) {
      const mv = q.get('minVote');
      return cachedJson(request, ctx, 3600, async () =>
        api.fetchTopIMDB(q.get('type') || 'all', parseInt(q.get('page') || '1', 10), mv ? parseFloat(mv) : undefined)
      );
    }

    // ---- anime: separate catalog (AniList ids + Megaplay MAL streams) ----
    if (a === 'anime') {
      const anime = await import('./lib/anime.js');
      const page = Math.max(1, parseInt(q.get('page') || '1', 10) || 1);
      if (b === 'trending' && seg.length === 2) {
        return await cachedJson(request, ctx, 1800, async () => anime.trending(page));
      }
      if (b === 'popular' && seg.length === 2) {
        return await cachedJson(request, ctx, 1800, async () => anime.popular(page));
      }
      if (b === 'top' && seg.length === 2) {
        return await cachedJson(request, ctx, 1800, async () => anime.topRated(page));
      }
      if (b === 'upcoming' && seg.length === 2) {
        return await cachedJson(request, ctx, 1800, async () => anime.trending(page));
      }
      if (b === 'search' && seg.length === 2) {
        const term = String(q.get('q') || '').trim();
        if (!term) return json([]);
        return await cachedJson(request, ctx, 600, async () => anime.search(term, page));
      }
      if (b === 'info' && seg.length === 3) {
        if (!/^\d+$/.test(c)) return err('invalid anime id', 400);
        return await cachedJson(request, ctx, 1800, async () => anime.info(c));
      }
      if (b === 'sources' && seg.length === 3) {
        const malId = c;
        if (!/^\d+$/.test(malId)) return err('invalid mal id', 400);
        const episode = parseInt(q.get('ep') || '1', 10) || 1;
        const dub = q.get('dub') === '1' || q.get('dub') === 'true';
        try {
          const result = await anime.resolveSources({ malId, episode, dub });
          if (result && result.url) {
            const play = await signPlayUrl(env, { url: result.url, referer: result.referer, origin: result.origin });
            if (play) result.play = play;
          }
          return json(result);
        } catch (e) {
          return json({ url: null, isM3U8: false, subtitles: [], intro: null, outro: null, error: e.message });
        }
      }
      return err('Unknown anime path', 404);
    }

    // ---- embed ----
    if ((a === 'movie' || a === 'tv') && b === 'embed' && (seg.length === 3 || seg.length === 4)) {
      const srv = q.get('server');
      if (seg.length === 4 && !srv) return err('Server parameter is required', 400);
      if (a === 'movie') return json(await api.fetchMovieEmbedLinks(c, srv));
      return json(await api.fetchTvEpisodeEmbedLinks(c, srv));
    }

    // ---- SPA fallback: real path routes (/movies, /movie/603, /anime/…,
    // /watch/…) have no file on disk — serve index.html so the client router
    // renders them (this is what makes the path URLs work on the CDN). Asset
    // paths (with a dot) and robots.txt fall through to static. ----
    const lastSeg = seg[seg.length - 1] || '';
    if (seg.length === 0 || !lastSeg.includes('.')) {
      try {
        return await serveAppHtml(env, url);
      } catch (e) {
        return next();
      }
    }

    // ---- static passthrough (assets, sw.js, manifest, robots.txt) ----
    return next();
  } catch (e) {
    // /sources-style graceful empty is handled above; anything else is a 500.
    if (e && /TMDB_API_KEY|PEACHIFY_KEY_HEX|VIDNEST_ALPHABET/.test(e.message || '')) {
      return err(`Server misconfigured: ${e.message}`, 500);
    }
    return err(e.message || 'Something broke!', 500);
  }
}
