// worker/api-proxy.js — single-URL front for the metadata API.
//
// Browser -> https://cinephile-api.<account>.workers.dev/<api-path>
//         -> healthiest backend (Pages mirror / Vercel).
//
// Why: one URL to share, and backend hostnames stay out of DevTools in
// normal operation (forwarding happens server-side). If this proxy itself
// fails, the frontend falls back to the backends directly (api.js) —
// hostnames reappear only in failure mode, availability never depends on us.
//
// Access is origin-locked: only the production sites listed below (or the
// comma-separated ALLOWED_ORIGINS Worker var) may call this proxy. Cloned
// forks and localhost can never spend this deployment's upstream quota.
//
// Never proxied here (by design):
//   /play     — video bytes go straight to the play Worker (quota clarity)
//   /sign     — same-origin CORS lockdown is the hotlink defense; proxying
//               it with ACAO:* would punch a hole in that
//   /download — page-origin flow (422 explainer / Vercel handoff in Functions)
//
// Quota: ~10-15 requests per watch -> ~7k watches/day on the free 100k/day
// pool (shared account-wide with the play Worker).

const DEFAULT_BACKENDS = [
  'https://cinephile-areana.pages.dev',
  'https://cinephilia.in',
];
// Overridable without a code change: set BACKENDS="https://a,https://b"
// as Worker vars (wrangler.api.toml [vars] or dashboard). Public URLs, not
// secrets — the default below just saves the step.
function backends(env) {
  const raw = String((env && env.BACKENDS) || '')
    .split(',')
    .map((s) => s.trim().replace(/\/$/, ''))
    .filter((s) => /^https?:\/\//i.test(s));
  return raw.length ? raw : DEFAULT_BACKENDS;
}

// Only these sites may use the proxy. Override with ALLOWED_ORIGINS="https://a,https://b".
const DEFAULT_ALLOWED_ORIGINS = [
  'https://cinephilia.in',
  'https://www.cinephilia.in',
  'https://cinephile-areana.pages.dev',
];
function allowedOrigins(env) {
  const raw = String((env && env.ALLOWED_ORIGINS) || '')
    .split(',')
    .map((s) => s.trim().replace(/\/$/, ''))
    .filter((s) => /^https?:\/\//i.test(s));
  return new Set(raw.length ? raw : DEFAULT_ALLOWED_ORIGINS);
}
function matchOrigin(request, env) {
  const allowed = allowedOrigins(env);
  const origin = (request.headers.get('Origin') || '').replace(/\/$/, '');
  if (origin) return allowed.has(origin) ? origin : null;
  const referer = request.headers.get('Referer') || '';
  if (referer) {
    try {
      const refOrigin = new URL(referer).origin;
      return allowed.has(refOrigin) ? refOrigin : null;
    } catch {
      return null;
    }
  }
  return null;
}

const REFUSE = new Set(['play', 'download', 'sign']);
const UPSTREAM_TIMEOUT_MS = 12000;

let lastGood = 0; // per-isolate backend preference (passive health check)

function cors(origin, extra = {}) {
  const h = { 'Access-Control-Allow-Methods': 'GET, OPTIONS', Vary: 'Origin', ...extra };
  if (origin) h['Access-Control-Allow-Origin'] = origin;
  return h;
}

async function fetchWithTimeout(url, ms) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { signal: ctrl.signal, redirect: 'follow' });
  } finally {
    clearTimeout(t);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = matchOrigin(request, env);

    if (request.method === 'OPTIONS') {
      if (!origin) {
        return new Response(null, { status: 403, headers: { Vary: 'Origin' } });
      }
      return new Response(null, { status: 204, headers: cors(origin, { 'Access-Control-Max-Age': '86400' }) });
    }
    if (request.method !== 'GET') {
      return new Response(JSON.stringify({ error: 'Method not allowed' }), {
        status: 405,
        headers: { 'Content-Type': 'application/json', ...cors(origin) },
      });
    }
    if (url.pathname === '/' || url.pathname === '/health') {
      // Liveness only — never expose the backend pool or internal hostnames.
      return new Response(JSON.stringify({ ok: true }), {
        headers: { 'Content-Type': 'application/json', ...cors(origin) },
      });
    }

    // Every real API request must come from an allowed production origin.
    if (!origin) {
      return new Response(JSON.stringify({ error: 'Forbidden origin' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json', Vary: 'Origin' },
      });
    }

    const first = url.pathname.split('/').filter(Boolean)[0] || '';
    if (REFUSE.has(first)) {
      return new Response(JSON.stringify({ error: 'Not proxied — use the site origin for this path' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json', ...cors(origin) },
      });
    }

    // Only forward known API shapes; anything else is not ours to serve.
    const KNOWN = /^\/(?:anime|search|info|sources|servers|subtitles|dubs|recent|trending|movies|tv|tv-shows|genre|collection|top-imdb|movie\/embed|tv\/embed)(?:\/|\?|$)/;
    if (!KNOWN.test(url.pathname)) {
      return new Response(JSON.stringify({ error: 'Unknown API path' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json', ...cors(origin) },
      });
    }

    const BACKENDS = backends(env);
    const order = [lastGood, ...BACKENDS.map((_, i) => i).filter((i) => i !== lastGood)];
    let notFound = null; // a 404 may just mean this mirror predates the route
    for (const i of order) {
      try {
        const upstream = await fetchWithTimeout(`${BACKENDS[i]}${url.pathname}${url.search}`, UPSTREAM_TIMEOUT_MS);
        // 2xx/4xx are definitive (a 400 fails on the mirror too) — return.
        // 5xx/429 may succeed on the mirror — try next. A 404 is also retried
        // (one deployment can lag a new route), but remembered for the final
        // answer if every backend says not-found.
        if (upstream.ok || (upstream.status !== 429 && upstream.status < 500 && upstream.status !== 404)) {
          lastGood = i;
          const headers = new Headers(cors(origin));
          const ct = upstream.headers.get('content-type');
          if (ct) headers.set('Content-Type', ct);
          const cc = upstream.headers.get('cache-control');
          if (cc) headers.set('Cache-Control', cc);
          return new Response(upstream.body, { status: upstream.status, headers });
        }
        if (upstream.status === 404 && !notFound) notFound = upstream;
      } catch {
        // try the next backend
      }
    }
    if (notFound) {
      const headers = new Headers(cors(origin));
      const ct = notFound.headers.get('content-type');
      if (ct) headers.set('Content-Type', ct);
      return new Response(notFound.body, { status: 404, headers });
    }
    // Generic failure — never leak internal backend hostnames/statuses.
    return new Response(JSON.stringify({ error: 'All backends unavailable' }), {
      status: 502,
      headers: { 'Content-Type': 'application/json', ...cors(origin) },
    });
  },
};
