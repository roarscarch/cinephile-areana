# Sources & Research

This document explains **how the stream sources in this project were found**, how
each one works, which ones are alive, and how to add a new one safely.

It is a field guide, not a promise: these upstreams rename hosts, rotate ciphers,
and go dark constantly. Everything here can change overnight.

---

## TL;DR

- Sources are **embed-player APIs**, not official APIs. We find them by reading
  the player's own JavaScript (or public reverse-engineering repos) and then
  calling the same endpoints it does.
- Routing lives in [`config/upstreams.json`](config/upstreams.json) — a
  `families` table (`peachify`, `vidnest`, `meowtv`, `byse`, `cinejoy`,
  `vidcore`, `hexa`, `vidlink`) consumed by the
  resolver (`src/services/extractor.js`) and mirrored for the edge
  (`functions/lib/extractor.js`).
- Anime is a **separate catalog**: [AniList](https://anilist.co) metadata +
  **Megaplay** streams, exposed under `/anime/*`.
- The canary (`scripts/check-upstreams.mjs`, `GET /health/upstreams?probe=1`)
  tells you whether the table still works.

---

## 1. Where the leads came from

These are the real starting points used while building this project:

| Lead | What it gave us |
|---|---|
| [`smy778/EncDecEndpoints`](https://github.com/smy778/EncDecEndpoints) | A collection of **sample clients** (`samples/*.py`) for embed players. Each sample documents the base host, the request shape, and which decryptor to call. This is where `megaplay`, `byse`, `nexa`, `hexa` and `meowtv` first appeared. |
| [DeepWiki mirror of that repo](https://deepwiki.com/smy778/EncDecEndpoints/3.4-cinejoy-peachify-meowtv-onetouchtv) | Human-readable summaries of the server lists (e.g. Peachify's `Multi/Horizon/Spider/Wolf/Iron`). |
| [`cinepro-org/core`](https://github.com/cinepro-org/core) (PR adding Peachify) | Confirmed Peachify's newer API hosts (`uwu.eat-peach.sbs`, `usa.eat-peach.sbs`) after the old ones died. |
| The embed site itself (DevTools / `curl`) | The authoritative source. Fetch the page, find its JS bundle, read the endpoint names and payload shapes. |
| [enc-dec.app](https://enc-dec.app) | A public decryptor service several of these players rely on (`/api/dec-*`, `/api/enc-*`). Used by `meowtv`, `megaplay` (and had stale `nexa`/`byse` helpers). |

> The tracking repo periodically **removes dead sources**. When Peachify vanished
> it was dropped there with the note "additionaly removed dead" — that matched our
> own probes (every `*.eat-peach.sbs` host answered Cloudflare **523**).

---

## 2. The discovery method (repeatable)

For any new streaming site, the workflow is always the same:

1. **Find the player.** Open a title in the browser, DevTools → Network. The
   `movie/...` XHRs point at the player/embed host (e.g. `new.vidnest.fun`,
   `mfw09.org`, `providers.nexa.mov`).
2. **Grab its bundle.** Fetch the embed HTML and list `<script src>` / module
   chunks. Pretty-print and grep for `api`, `sources`, `playback`, `encrypt`,
   `challenge`, `subtitles`, `m3u8`.
3. **Identify the crypto.** Either the bundle decrypts locally (WebCrypto:
   AES-GCM, ECDSA P-256) or it calls a third-party decoder. Reproduce whichever
   it uses.
4. **Probe the endpoint with `curl`/Node** before writing any app code:
   confirm status codes, list the fields you actually get, and check whether the
   returned stream URL plays.
5. **Verify the bytes.** A fast JSON answer is not a playable stream. Fetch the
   playlist/segment *through the app's `/play` proxy with the correct `Referer`*
   — that is what the browser will see.
6. **Only then** wire it into the resolver.

Useful greppable strings that have paid off:

- `m3u8-proxy`, `/master.txt`, `/hls`, `streamsvr` — HLS shapes.
- `"enc"`, `"data"`, `isEncrypted`, `encrypted` — encrypted payloads.
- `/stream/`, `/streams/`, `/playlist`, `/getSources` — endpoint names.
- `subtle`, `AES-GCM`, `ECDSA`, `P-256`, `importKey`, `atob` — client-side crypto.
- `runtime.json`, `.wasm`, `import(` — dynamically loaded crypto modules.

---

## 3. Source by source

### Vidnest — `new.vidnest.fun` ✅ core source

- Request: `GET /{provider}/{movie|tv}/{id}[/{season}/{episode}]?_n={nonce}`
- Response: `{ d, n, v }`; payload is **AES-256-GCM**, key =
  `SHA-256(nonce | VIDNEST_SECRET)`, `iv` = first 12 bytes, tag = last 16 bytes.
- Providers are UI names mapped to slugs in `config/upstreams.json` (some are
  content-gated per title — the race + dead-marking handles that).
- Why it is primary: in-process decryption, many providers, self-contained.
- Note: on the Cloudflare edge this once silently failed because the port
  passed an **un-awaited** `crypto.subtle.importKey` promise to `decrypt`. Fixed.

### Peachify — `*.eat-peach.sbs` ☠️ dead (kept for shape compatibility)

- Old flow: `GET /{provider}/{type}/{id}` → encrypted (AES-GCM, key from their
  bundle) → `{sources, subtitles}`; streams were wrapped in `/m3u8-proxy?url=…`.
- Discovered via the EncDecEndpoints sample + `cinepro-org/core`.
- As of this build **every host returns Cloudflare 523** and the tracking repo
  removed it. `providers: []` in config, so it costs nothing to leave wired: if
  it ever returns on a new host, add the slug back + `?refresh=1` — no code change.

### MeowTV — `api.meowtv.ru` ✅ added

- Flow: `POST /streams/ticket` → `GET /streams/{type}/{id}[/{s}/{e}]?s={server}`
  with `X-Stream-Ticket` → encrypted JSON → `POST enc-dec.app/api/dec-meowtv`
  → `{ language, url, headers }` (HLS).
- Servers (authoritative list from meowtv.ru's own JS bundle): `peak`
  (movie-only), `dcloud`, `acme` (TV-only), `tik`/TCloud, `hindi`, `english`.
  `peak` + `english` carry the most titles; `dcloud`/`tik`/`hindi` are 410 on
  English catalogs (language/title-gated), so they're not raced by default —
  fewer concurrent requests also avoids meowtv's per-IP throttle.
- Header quirks: the stream CDN checks **Origin/Referer `https://meowtv.ru`**
  and a **recent Chrome UA** — an old UA version gets a misleading `403
  "Forbidden Origin"`. The resolver falls back to the family referer/origin and
  the proxies now send Chrome/137.
- Bonus: a subtitle endpoint `GET /subs/{type}/{id}[/{s}/{e}]` serving VTT —
  used as the subtitle fallback now that Peachify's subs are gone.

### Byse — reachable via `0123movie.space` ✅ added (forced server on edge)

- `0123movie.space/mv/{imdb}/{tmdb}/` (movies) or `/pl/{tmdb}/{s}/{e}/` (TV)
  → `302` → an embed page like `https://mfw09.org/e/{code}`.
- The player is an SPA; its bundle (`assets/videoPagesBundle-*.js`,
  `assets/pow-*.js`) revealed a three-stage gate:
  1. **Device attestation** — the client generates a **P-256 ECDSA** key, signs
     the server nonce, and posts the public JWK + a browser fingerprint to
     `/api/videos/access/attest` (after `/access/challenge`).
  2. **Hashcash PoW** — `/embed/captcha` returns `pow_nonce` / `pow_difficulty`;
     the client brute-forces a counter whose custom hash clears the difficulty
     (solver ported from `samples/challenge/byse_optimized.js`).
  3. **Playback config** — `/embed/playback` returns `{key_parts, version, iv,
     payload}`; the key is a concatenation of `key_parts` selected by `version`
     (`[v, 31-v]`), then **AES-GCM** decrypts the source list.
- Details matter: the embed path is `/api/videos/{code}/embed/details` (the
  plain `/details` 404s), and requests need `X-Embed-Origin/Referer/Parent`.
- Stream URLs live on `sprintcdn` and are **Referer-gated** — play them through
  `/play` with the embed origin as `Referer`.

### Nexa — `providers.nexa.mov` ⏸ protocol solved, upstream down

- The sample used `enc-dec.app`'s `enc-nexa`, but that now returns
  **`BAD_ENVELOPE`**. Reading the site bundle revealed the real protocol:
  `GET /v1/runtime.json` → `{ moduleUrl: /v1/runtime/sources.mjs, wasmUrl,
  abi: 3 }`. The `.mjs` is an emscripten wrapper exporting
  `createSources` / default, with an ABI of
  `sourcesAbi, catalogue, hasSession, handshake, accept, reset, serving, plan, open`.
  The browser:
  1. builds a **session** envelope (`/v1/session`) from a device report,
  2. **plans** an envelope for the query, and
  3. POSTs it to `/v1/playlist`, then `open()`s the response.
- We drove that WASM directly from Node (pass the wasm as `wasmBinary`, provide a
  plausible fingerprint `report`) and got **sessions accepted** and envelopes
  accepted. The blocker is upstream: movies return **502** from their origin and
  TV returns **NO_STREAM** on every server. Not integrated; revisit if it heals.

### Cinejoy — `api.wing.st` ✅ added (4 servers, live-discovered)

- Flow: `GET /servers` (live lineup) → `GET
  enc-dec.app/api/enc-cinejoy?url={cinejoy-api-url}` → `POST /g` (octet-stream)
  → `POST enc-dec.app/api/dec-cinejoy {text, state}` →
  `{ data: { stream: [{ type:'hls', playlist, captions:[{url,language}] }] } }`.
- The upstream URL needs **title + year + imdb + tmdb + server** (TMDB metadata),
  so the resolver fetches that once (cached) before racing the servers.
- **Servers are discovered** from `/servers` (Light, Nebula, Sirius, Polaris …)
  and cached 10 min; `config/upstreams.json` is only the offline fallback. A new
  or renamed server appears/plays with no code or config change.
- Egress split (verified with a Vercel preview vs the Worker): **Polaris** plays
  through the Cloudflare Worker (free egress); **Light/Nebula/Sirius** reject
  Cloudflare (404 / redirect loop) but serve AWS, so their sources are tagged
  `proxy:'origin'` and ride the Vercel Node `/play` (the Pages mirror borrows
  `cinephilia.in` cross-origin). Streams are HLS on `lightspeed.st` /
  `*.bright67.online` / `*.ferb.st` / `*.cursed.st`, Referer-gated to
  `https://cinejoy.pk/`.

### Hexa — `hexa.su` ✅ added (2026-12)

- TMDB-keyed. Flow: `POST cap.hexa.su/{siteKey}/challenge` → `POST
  enc-dec.app/api/enc-hexa` → `POST cap.hexa.su/{siteKey}/redeem` → cap token
  (valid ~20 invocations, cached 4 min) → `GET
  theemoviedb.hexa.su/api/tmdb/{movie/{id}|tv/{id}/season/{s}/episode/{e}}/images`
  with `X-Cap-Token` + a random 32-byte hex `X-Api-Key` + `X-Fingerprint-Lite`
  → `POST dec-hexa {text,key}` → `{ sources: [{ server, url }] }`.
- **One call returns every server** (`alpha`, `charlie`, `delta`, `echo`), so a
  resolve yields the whole failover list — the player advances through them
  automatically. HLS on `*.dragonballzfans.xyz`.
- Egress quirk: the CDN serves **Cloudflare** (Worker) but answers **400 to
  AWS/Vercel**. Hexa is a Server-Side-Only source: its sources carry
  `skipProbe`/`skipVerify` so the Node race doesn't reject them, and playback
  rides the Cloudflare Worker like everything else.
- Discovery notes: `enc-hexa`/`dec-hexa` are online (see
  `enc-dec.app/status`); the catalog was empty in the earlier build and has
  since come back. The `siteKey`/`fingerprint` live in config so a rotation is
  a one-line edit.

### Vidlink — `vidlink.pro` ✅ added (2026-12)

- Flow: `enc-dec.app/api/enc-vidlink?text={tmdb}` → `GET
  vidlink.pro/api/b/{movie|tv}/{enc}[/{season}/{episode}]` →
  `{ stream: { qualities: { 360:{url,codecName}, … }, captions } }` — progressive
  **MP4** with Range support (`deliveryType: file`, `TTL: 3600`).
- **The 429 mystery, solved:** the CDN (`bcdn.hakunaymatata.com`) treats
  browser-like clients as hotlinkers — `Chrome UA + any Referer` → **429**,
  `Chrome UA, no Referer` → **428**, but a **non-browser UA with NO
  Referer/Origin → 206**. Both `/play` proxies now special-case these hosts:
  plain UA, omit Referer/Origin, forward Range.
- Only **H.264** qualities are exposed; the rest are HEVC (`codecName: hevc`)
  and would black-screen in browsers. In practice one playable quality per
  title (movie 1080p, TV 2160p). Subtitles are `.srt` (incompatible with the
  VTT player), so they're skipped.

### Vidcore — `vidcore.io` ✅ added

- Flow: `GET /{movie|tv}/{tmdbId}[/{s}/{e}]/` → the Next.js **flight payload**
  carries an escaped bootstrap token (`\"en\":\"<token>\"`) →
  `GET enc-dec.app/api/enc-vidcore?text={token}&stage=1` → `{stage1, token}` →
  **POST** `stage1` with `X-CSRF-Token` → opaque text →
  `GET enc-vidcore?text={that}&stage=2` → `{servers, stream, token}` →
  **POST** `servers` (CSRF'd) → **POST** `dec-vidcore` →
  `[{name, description, data}]` (Supreme 4K, Prime, …) → **POST**
  `{stream}/{data}` → **POST** `dec-vidcore` → `{url (HLS master), tracks}`.
- The one-shot bootstrap URL + CSRF pair are minted per page load; we don't
  cache them (each resolve re-walks the 4-hop dance, ~3 s, cached per title
  via the usual last-known-good map).
- Streams are HLS masters on `*.goldenkite.top` with an `?s=` signature. The
  CDN **403s unless UA + Referer + Origin are ALL sent** — playback rides
  `/play` with vidcore referer/origin. Their nginx also **403s any request
  carrying `X-Requested-With`** (the official sample sets it — drop it).
- Verified end-to-end: TV + movie both resolve in ~3 s; master → 4K/1080p
  variants → real video segments.
- Found via the EncDecEndpoints repo (`samples/vidcore.py`); the sample's
  regex needed adjusting for the RSC payload's backslash-escaped quotes.
- **Edge caveat:** vidcore.io is fronted by Cloudflare with a WAF rule that
  403s datacenter/hosting ASNs — it answers fine from residential IPs (local
  dev, self-host) but both Vercel (AWS) and Cloudflare Workers egress get 403
  on the page fetch. Same class of block as AniList/cinejoy. It stays wired:
  the failure is a fast 403 (not a hang), the family breaker skips it after
  the first miss, and the race still crowns other families. If they ever
  relax the rule, prod picks it back up with no change.

### Tried, not added (and why)

| Candidate | Endpoint | Verdict |
|---|---|---|
| **Videasy** | `api.wecollege.net/{server}/sources` | 18 servers incl. 4K, but `api.wecollege.net` returns a **Cloudflare JS challenge (403)** from residential and AWS alike; blocked. |
| **Vidfast** | `vidfast.vc` | Same platform as vidcore; page/token fine but the bootstrap POST 404s (`enc-dec` reports `dec-vidfast` **down**) — dead until enc-dec re-cracks it. |
| **Vidup** | `vidup.to` | Same two-stage design as Vidfast; tracks the same broken bootstrap. |
| **Cinesrc** | `cinesrc.st` | Alive but heavy: 2-stage PoW challenges + Next.js `Next-Action` server actions + per-request bootstrap cookies; all challenge-solving rides `enc-dec.app` (`enc-cinesrc` + `solve_stage1/2`). Viable, deferred until a source gap justifies the CPU cost. |
| **Flixcloud** | `flixcloud.cc/e/{token}` | Embed-hoster decryptor (used by reanime.to, 1anime.app), not a TMDB-keyed catalog — no id-based lookup, so it can't join the race. |
| **Abyss** | `playhydrax.com/?v={contentId}` | Needs a site-specific content id (no TMDB lookup) — same blocker as OneTouchTV. |
| **Rapidshare** | (yflix embeds) | Pure decryptor (`dec-rapid`) for `yflix.to`/`1movies` embed URLs — only useful behind the yflix database flow (below), which stays deferred. |
| **4KHDHub** (integrated for downloads) | `4khdhub.one` (domain rotates via phisher98/TVVVV domains.json) | Real 2160p/1080p files — **HEVC/x265 MKV, often BluRay REMUX**, so browsers cannot play them, but they are ideal for the `/download` route (saved to disk, played in VLC/mpv). Node-only provider `src/services/4khdhub.js`: search → details → `greenmotors.club/?id=` 302 → obfuscated `s('o')` blob (b64→b64→rot13→b64) → `hubcloud.pw/drive/{id}` → `gamerxyt.com/hubcloud.php` → direct signed file URL (R2/Workers CDN, ~8h validity). UI: watch page ⋯ → "↓ 4K files". Downloads forward `Range` (206, resumable). Not edge compatible (multi-hop scraping) — Node/Vercel only. (The 4K *playback* ecosystem — vidfast, videasy, vidlink's CDN, vidrock (dead upstream) — all bot-gates or rate-limits datacenter IPs, so 4K streaming in prod needs a residential-IP hop; vidcore covers that locally/self-hosted.) |
| **OneTouchTV** | `api3.devcorp.me/web/vod/{slug}` | Needs a site-specific content **slug** (not TMDB); requires scraping the catalog. |
| **LordFlix** | `lordflix.org` | New `enc-lordflix`/`dec-lordflix` exist, but the site itself is **unreachable** (000 residential, 502 AWS) and its decryptor is a Kotlin/Wasm RSA binary — dead end. |
| **Vidstack / xPrime / Mapple / Vidsrc / Cloudnestra** | listed on `enc-dec.app/status` (0 req/min, undocumented) | Endpoints exist but there are **no public samples/docs**; not explored yet. Revisit if a sample appears. |
| **1movies / yflix** | `yflix.to/ajax/*` | The new `enc-dec.app/db/flix/find?tmdb_id=` database removes the catalog-scraping step (it maps TMDB → flix `eid` directly, then `links/list` + `links/view` + `dec-movies-flix`). Still 3+ chained requests with encrypted query params; deferred, but the DB makes it a realistic future source. |

### Megaplay — `megaplay.buzz` ✅ anime

- Anime-only (MAL / AniList ids). `GET /stream/mal/{malId}/{ep}/{sub|dub}` →
  HTML whose `<title>` carries an internal content id →
  `GET /stream/getSources?id={id}&platform=OTHER` →
  `POST enc-dec.app/api/dec-megaplay` → `{ file, tracks, intro, outro }`.
- Needs `Referer: https://megaplay.buzz/` on the CDN. Subtitle tracks are VTT.

### AniList / Jikan — anime metadata

- [AniList GraphQL](https://graphql.anilist.co) provides trending/popular/top,
  search and detail, and maps to **MAL ids** (`idMal`) which Megaplay needs.
- **AniList blocks Cloudflare Workers egress** ("You have been manually
  blocked" 403), and Jikan was unreachable from the edge too. The Vercel (Node)
  deployment reaches AniList fine, so the **edge proxies anime metadata to
  Vercel** while resolving streams natively. MAL ids are the canonical anime id
  on both deployments so links work everywhere.

---

## 4. How the resolver uses the table

```
config/upstreams.json
   families: { peachify, vidnest, meowtv, byse, cinejoy, vidcore }  ← hosts, referers, slugs
   (cinejoy present but providers:[] while its CDN blocks the proxy)
        │
        ├─ src/services/upstreams.js        (Node: reads config + UPSTREAMS_JSON env)
        └─ functions/lib/upstreams.js       (Edge: bundled JSON + UPSTREAMS_JSON env)
                │
                ▼
        src/services/extractor.js  (Node)      functions/lib/extractor.js  (Edge)
                │                                   │
                └───────────── resolveStream() ─────┘
                                   │
                     first-win race across families
                     (probe → verify → crown)
```

- `resolveStream({ type, id, season, episode, server? })` races every healthy
  provider and returns the **first source whose stream actually starts**
  (a HEAD/GET probe plus a duration check rejects wrong-content stubs).
- `?server={name}` forces one provider (used by the UI server picker and by
  `/sources?server=byse`).
- Per-title "last known good" + 30 s dead-marks + a 60 s family breaker keep bad
  upstreams from slowing every request.
- Routing changes are hot-patchable: edit `config/upstreams.json` (or set
  `UPSTREAMS_JSON`) and hit `GET /health/upstreams?refresh=1`, no restart.

### Per-title source availability (switching sources)

A provider that works for one title may have nothing for another. So health is
tracked **per title**, not globally:

- `GET /servers/{episodeId}?mediaId={type}/{id}&probe=1` resolves **every**
  provider for *that* title/episode (forced, with a per-provider deadline) and
  returns `[{ name, available, ms }]`. Results are cached in memory for 10
  minutes (server-side) — availability and tokens change, so this is a short
  TTL, not a permanent record.
- The watch page keeps **Auto** as the default and does **no probing on load**.
  The probe is **lazy**: it runs only when the user opens the Server dropdown
  (cached ~10 min server-side + page-session, so reopening is instant). When it
  lands, the picker **prunes servers with no source for this title** and ticks
  (`✓`) the ones that have one.
- Result: when you switch sources, the dropdown only offers servers that
  actually have a stream for *this* movie/episode.

---

## 5. Adding a new source — checklist

1. **Find it.** Same workflow as §2. Get the base host + exact request path.
2. **Confirm it is alive** from both runtimes that matter:
   - Node/local: `curl`/`node -e "fetch(...)"`
   - Edge: `npx wrangler pages dev public` and hit the route (some hosts block
     Cloudflare egress — see AniList above).
3. **Crack the response.** Either in-process crypto (prefer: no third-party
   dependency) or a decoder service. Port it to **both** `src/services/extractor.js`
   (Node: `crypto`, `axios` via `httpClient`) and `functions/lib/extractor.js`
   (edge: `crypto.subtle`, `fetch`, no `Buffer`).
4. **Playback-check** through `/play` with the correct `Referer` before trusting it.
5. **Register the family** in `config/upstreams.json` (`api`, `referer`,
   `origin`, `providers[]`), then run `npm run sync:upstreams` so
   `functions/lib/upstreams.json` matches.
6. **Normalize the output** to the common shape:
   `{ provider, sources: [{ url, quality, isM3U8, headers, referer, origin }], subtitles }`.
7. **Wire into the race** (`autoRace`) and the forced-server branch, with
   dead-marks and a family breaker. On the edge, keep CPU-heavy families
   (like byse's PoW) **forced-only** so they can't trip free-plan CPU limits.
8. **Subtitles:** if the source exposes VTTs, add a `fetch…Subtitles()` and a
   fallback in `fetchSubtitles()`.
9. **Verify:** `npm test`, `npm run check:upstreams`,
   `GET /health/upstreams?probe=1`, and a real browser check.
10. **Deploy both targets** and re-run the canary:
    - Vercel: `vercel --prod`
    - Cloudflare Pages: `npx wrangler pages deploy public --project-name=cinephile-areana --branch main`

---

## 6. Reality checks

- **These APIs are unofficial and hostile by nature.** They rotate secrets
  (`VIDNEST_SECRET` changed in 2026-10), rename hosts, add captchas, and vanish.
  The table + breaker design exists so a rename is a config edit, not an outage.
- **Some crypto is third-party.** `meowtv` and `megaplay` ride `enc-dec.app`;
  if it is down those families fail while Vidnest/byse (self-contained) keep
  working. Prefer self-contained crypto when adding sources.
- **Edge ≠ Node.** Cloudflare Workers have no `Buffer`, `axios`, or Node
  `crypto`, and tight CPU/metadata budgets. Always test both runtimes.
- **A 403 can be about the caller, not the source.** Watch for per-host rules
  on UA version (`Chrome/126` vs `/137`), Origin/Referer, egress ASN (CF vs
  AWS), and rate limits — the status text often lies ("Forbidden Origin" can
  simply mean throttled). Those servers are alive and fixable in the proxy
  layer; a 502/000 is usually the provider's own backend/host.
- **Only stream what you have the right to.** This project is a frontend that
  talks to third-party embed endpoints; that is a legal/ethical decision the
  operator makes. The software itself does not host or store any media.

---

*Last updated: 2026-12 — families `peachify` (dead, kept for shape), `vidnest`
(core), `meowtv`, `byse`, `cinejoy` (4 servers, dynamics discovered;
Light/Nebula/Sirius ride the Vercel origin proxy), `vidcore` (wired; upstream
bootstrap dead), `hexa` (added: CF-only egress, Worker playback); anime via
AniList + Megaplay.*
