// render.js — the ONLY place card/row/home markup lives.
//
// Shared by two runtimes:
//   - browser: plain script tag → window.Render (loaded before router.js)
//   - server: `require('./public/js/render.js')` → used by the '/' SSR route
//     to pre-render the home page into the HTML (instant first paint).
//
// Every function returns HTML strings — no DOM, so it runs identically in
// Node and the browser. If you change card markup here, both sides change.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Render = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  const TYPE_LABEL = { movie: 'Movie', tv: 'TV' };
  const GENRES = ['Action', 'Adventure', 'Comedy', 'Crime', 'Drama', 'Fantasy', 'Horror', 'Mystery', 'Romance', 'Sci-Fi', 'Thriller', 'War'];

  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  // Image markup: the poster art is authored once and rendered by both the
  // server (SSR home) and the browser, so every card on the site is tuned here.
  //
  // Why not plain w500: w500 is 62-125 KB per file while these cards render at
  // 168px (136px mobile) / up to ~240px in grid columns. A responsive srcset
  // lets the browser pick w342 (~29 KB, -54%) for normal density and only pay
  // for w500 where a 2x screen actually needs it.
  //
  // eager=true marks above-the-fold posters: fetchpriority=high + loading=eager
  // gets the Row 1 art into the first paint instead of competing with lazy
  // below-fold decodes.
  const SIZES = '(max-width: 700px) 45vw, 240px';
  function posterImg(src, alt, eager = false) {
    if (!src) return '';
    const s342 = esc(src.replace('/w500/', '/w342/'));
    const s500 = esc(src);
    return `<img
      src="${s342}"
      srcset="${s342} 342w, ${s500} 500w"
      sizes="${SIZES}"
      alt="${esc(alt)}"
      loading="${eager ? 'eager' : 'lazy'}"
      ${eager ? 'fetchpriority="high"' : ''}
      decoding="async"
      onerror="this.style.visibility='hidden'" />`;
  }

  function typeOf(item) {
    return String((item && item.id) || '').split('/')[0] || 'movie';
  }
  function idOf(item) {
    return String((item && item.id) || '').split('/')[1] || '';
  }
  function detailHref(item) {
    const type = typeOf(item);
    return item.href || `/${type}/${idOf(item)}`;
  }
  function watchHref(item) {
    const type = typeOf(item);
    if (type !== 'movie' && type !== 'tv') return detailHref(item);
    return `/watch/${type}/${idOf(item)}`;
  }
  // w500 poster → w1280 for the full-bleed hero backdrop (5x less bandwidth
  // than /original, visually identical behind the vignette/blur).
  function heroImage(item) {
    const src = (item && (item.cover || item.image)) || '';
    return src ? src.replace('/w500/', '/w1280/') : '';
  }
  function thumbImage(item) {
    const src = (item && (item.image || item.cover)) || '';
    return src ? src.replace('/w500/', '/w342/') : '';
  }
  function yearOf(item) {
    return (item && (item.releaseDate || item.year)) || '';
  }
  function metaPills(item) {
    if (!item) return '';
    const type = typeOf(item);
    const pills = [];
    if (yearOf(item)) pills.push(`<span class="spot-pill">${esc(String(yearOf(item)).slice(0, 4))}</span>`);
    if (item.rating) pills.push(`<span class="spot-pill rating">★ ${Number(item.rating).toFixed(1)}</span>`);
    if (item.duration) pills.push(`<span class="spot-pill">${esc(item.duration)}</span>`);
    pills.push(`<span class="spot-pill hd">HD</span>`);
    if (type === 'movie' || type === 'tv') pills.push(`<span class="spot-pill">${TYPE_LABEL[type]}</span>`);
    return pills.join('');
  }

  function card(item, eager = false) {
    const [type] = String(item.id || '').split('/');
    const url = item.href || `/${type}/${item.id.split('/')[1]}`;
    const year = item.releaseDate || item.year || '';
    const badge = type === 'tv' ? 'tv' : 'movie';
    return `
      <div class="card" data-href="${url}">
        <div class="poster-wrap">
          <span class="card-badge ${badge}">${TYPE_LABEL[type] || ''}</span>
          ${posterImg(item.image, item.title, eager)}
          ${item.rating ? `<span class="card-rating">★ ${Number(item.rating).toFixed(1)}</span>` : ''}
          ${item.progress ? `<div class="card-progress"><i style="width:${item.progress}%"></i></div>` : ''}
          <div class="card-hover">
            <div class="ch-title">${esc(item.title)}</div>
            <div class="ch-meta">${year ? esc(year) + ' · ' : ''}${TYPE_LABEL[type] || ''}</div>
            <span class="ch-play">${item.progress ? 'Continue' : 'Watch now'}</span>
          </div>
        </div>
        <div class="card-title">${esc(item.title)}</div>
        <div class="card-year">${item.subtitle ? esc(item.subtitle) + (year ? " · " + esc(year) : "") : esc(year)}</div>
      </div>`;
  }

  // Curated Folio plate: archival ledger entry — monospace index, hairline
  // rule and rating above a sharp poster frame. No giant hollow numerals.
  function rankedCard(item, rank, eager = false) {
    const url = detailHref(item);
    const year = yearOf(item);
    const idx = String(rank).padStart(2, '0');
    return `
      <div class="card ranked-card folio" data-href="${url}">
        <div class="folio-head mono">
          <span class="folio-idx">${idx}</span>
          <span class="folio-rule" aria-hidden="true"></span>
          ${item.rating ? `<span class="folio-rate">★ ${Number(item.rating).toFixed(1)}</span>` : '<span class="folio-rate"></span>'}
        </div>
        <div class="poster-wrap">
          ${posterImg(item.image, item.title, eager)}
        </div>
        <div class="card-title">${esc(item.title)}</div>
        ${year ? `<div class="card-year mono">${esc(String(year).slice(0, 4))}</div>` : ''}
      </div>`;
  }

  // 16:9 widescreen card with an ambient blurred backdrop behind the poster.
  function wideCard(item) {
    const url = detailHref(item);
    const bg = heroImage(item);
    const thumb = thumbImage(item);
    const year = yearOf(item);
    return `
      <div class="card wide-card" data-href="${url}">
        <div class="wide-media">
          ${bg ? `<div class="wide-bg" style="background-image:url(${esc(bg)})"></div>` : ''}
          <div class="wide-thumb">${item.image ? `<img src="${esc(thumb)}" alt="${esc(item.title)}" loading="lazy" decoding="async" />` : ''}</div>
          <span class="card-badge ${typeOf(item) === 'tv' ? 'tv' : 'movie'}">${TYPE_LABEL[typeOf(item)] || ''}</span>
          ${item.rating ? `<span class="card-rating">★ ${Number(item.rating).toFixed(1)}</span>` : ''}
          <span class="wide-play" aria-hidden="true">▶</span>
        </div>
        <div class="wide-info">
          <div class="card-title">${esc(item.title)}</div>
          <div class="card-year">${[year ? esc(String(year).slice(0, 4)) : '', TYPE_LABEL[typeOf(item)] || ''].filter(Boolean).join(' · ')}</div>
        </div>
      </div>`;
  }

  // Editorial bento grid: one large lead card + four stacked horizontal cards.
  function bentoContent(items) {
    const list = (items || []).filter(Boolean);
    if (!list.length) return skeletonBento();
    const lead = list[0];
    const leadUrl = detailHref(lead);
    const leadBg = heroImage(lead);
    const stack = list.slice(1, 5);
    const leadYear = yearOf(lead);
    const leadHtml = `
      <div class="card bento-lead" data-href="${leadUrl}">
        ${leadBg ? `<div class="bento-bg" style="background-image:url(${esc(leadBg)})"></div>` : ''}
        <div class="bento-lead-body">
          <span class="bento-kicker mono">Critics' Folio</span>
          <div class="bento-title">${esc(lead.title)}</div>
          <div class="bento-meta">
            ${lead.rating ? `<span class="spot-pill rating">★ ${Number(lead.rating).toFixed(1)}</span>` : ''}
            ${leadYear ? `<span class="spot-pill">${esc(String(leadYear).slice(0, 4))}</span>` : ''}
            <span class="spot-pill">${TYPE_LABEL[typeOf(lead)] || 'Movie'}</span>
          </div>
          <span class="bento-cta">▶ Watch now</span>
        </div>
      </div>`;
    const stackHtml = stack
      .map((item) => {
        const url = detailHref(item);
        const thumb = thumbImage(item);
        const year = yearOf(item);
        return `
          <div class="card bento-mini" data-href="${url}">
            <div class="bento-thumb">${thumb ? `<img src="${esc(thumb)}" alt="${esc(item.title)}" loading="lazy" decoding="async" />` : ''}</div>
            <div class="bento-mini-info">
              <div class="bento-mini-title">${esc(item.title)}</div>
              <div class="bento-mini-meta">
                ${item.rating ? `★ ${Number(item.rating).toFixed(1)}` : ''}
                ${year ? `${item.rating ? ' · ' : ''}${esc(String(year).slice(0, 4))}` : ''}
              </div>
            </div>
            <span class="bento-num">#${list.indexOf(item) + 1}</span>
          </div>`;
      })
      .join('');
    return `
      <div class="bento-grid">
        ${leadHtml}
        <div class="bento-stack">${stackHtml}</div>
      </div>`;
  }

  function skeletonBento() {
    return `
      <div class="bento-grid">
        <div class="card bento-lead"><div class="skel poster-wrap"></div></div>
        <div class="bento-stack">
          ${Array.from({ length: 4 }, () => '<div class="card bento-mini"><div class="skel" style="width:56px;height:80px;border-radius:8px"></div><div class="skel" style="height:14px;flex:1"></div></div>').join('')}
        </div>
      </div>`;
  }

  // Split-stage hero ("Tonight's Screening"): asymmetric two-column stage —
  // editorial copy left, framed 2:3 poster plinth right, numbered film-reel
  // selector (01-05) along the bottom. Zero full-bleed backdrop blur.
  function spotlightHero(items) {
    const list = (items || []).filter(Boolean).slice(0, 5);
    const first = list[0] || {};
    const poster = first.image || '';
    const dataAttr = list.length
      ? ` data-items="${esc(JSON.stringify(list.map((it) => ({
          title: it.title || '',
          image: heroImage(it),
          poster: it.image || thumbImage(it),
          description: it.description || it.subtitle || 'Now screening in the projection room.',
          rating: it.rating || 0,
          year: yearOf(it),
          href: detailHref(it),
          watch: watchHref(it),
          type: typeOf(it),
        }))))}"`
      : '';
    const total = String(Math.max(list.length, 1)).padStart(2, '0');
    const dots = list
      .map(
        (it, i) => `
        <button class="spot-thumb reel-slot${i === 0 ? ' active' : ''}" data-spot-idx="${i}" type="button" aria-label="Show ${esc(it.title)}">
          <span class="reel-num mono">${String(i + 1).padStart(2, '0')}</span>
          ${thumbImage(it) ? `<img src="${esc(thumbImage(it))}" alt="" loading="lazy" decoding="async" />` : ''}
        </button>`
      )
      .join('');
    return `
      <section class="spotlight proj-hero${list.length ? '' : ' is-empty'}" id="spotlightHero"${dataAttr}>
        <div class="proj-stage">
          <div class="spotlight-copy">
            <span class="spotlight-kicker mono" id="spotReel">REEL 01 / ${total}</span>
            <span class="spotlight-eyebrow mono">Tonight's Screening</span>
            <h1 class="spotlight-title serif" id="spotTitle">${esc(first.title || '')}</h1>
            <div class="spotlight-meta mono" id="spotMeta">${metaPills(first)}</div>
            <p class="spotlight-desc" id="spotDesc">${esc(first.description || first.subtitle || 'Now screening in the projection room.')}</p>
            <div class="spotlight-cta">
              <a class="btn btn-primary proj-cta" id="spotWatch" href="${list.length ? watchHref(first) : '/'}">Watch Now</a>
              <a class="btn btn-ghost proj-cta-ghost" id="spotInfo" href="${list.length ? detailHref(first) : '/'}">Programme Notes</a>
            </div>
          </div>
          <div class="proj-plinth" aria-hidden="true">
            <div class="proj-poster-frame">
              ${poster ? `<img id="spotPoster" src="${esc(poster)}" alt="" fetchpriority="high" decoding="async" />` : '<img id="spotPoster" alt="" decoding="async" />'}
            </div>
          </div>
        </div>
        <div class="proj-reels">${dots}</div>
      </section>`;
  }

  // Community Picks card: viewer recommendation with mood tag, serif quote,
  // author line and a live upvote. Vote state is applied by the router from
  // localStorage (class `voted` disables repeat voting locally).
  function pickCard(pick) {
    if (!pick) return '';
    const mediaId = pick.media_id || pick.mediaId || '';
    const [type, id] = String(mediaId).split('/');
    const url = type && id ? `/${type}/${id}` : '/';
    const year = pick.release_year || pick.releaseYear || '';
    const poster = pick.image ? esc(String(pick.image)) : '';
    return `
      <article class="card pick-card" data-href="${esc(url)}">
        <div class="poster-wrap pick-poster">
          ${poster ? `<img src="${poster}" alt="${esc(pick.title || '')}" loading="lazy" decoding="async" onerror="this.style.visibility='hidden'" />` : ''}
        </div>
        <div class="pick-body">
          <span class="pick-mood mono">${esc(pick.mood || 'Hidden Gem')}</span>
          <blockquote class="pick-note serif">&ldquo;${esc(pick.note || '')}&rdquo;</blockquote>
          <div class="pick-by mono">&mdash; ${esc(pick.author || 'Anonymous')}${year ? ' &middot; ' + esc(String(year).slice(0, 4)) : ''}</div>
          <button type="button" class="pick-vote mono" data-pick-id="${esc(pick.id)}" aria-label="Upvote this pick">▲ <span class="pick-votes">${Number(pick.votes) || 0}</span></button>
        </div>
      </article>`;
  }

  function genreStrip() {
    return `
      <div class="genre-strip" aria-label="Browse by genre">
        <span class="genre-label">Browse</span>
        ${GENRES.map((g) => `<a class="genre-pill" href="/genre/${encodeURIComponent(g)}">${esc(g)}</a>`).join('')}
      </div>`;
  }

  function grid(items) {
    return `<div class="grid">${items.map(card).join('')}</div>`;
  }

  // Anime cards share the poster-row styling but point at the separate
  // anime routes (/anime/<anilistId>) and speak anime metadata (episodes /
  // format) instead of movie/TV labels.
  function animeCard(item, eager = false) {
    const year = item.year || '';
    const sub = item.episodes ? `${item.episodes} eps` : item.format ? String(item.format).replace(/_/g, ' ') : '';
    const meta = [sub, year].filter(Boolean).map(esc).join(' · ');
    return `
      <div class="card" data-href="/anime/${item.id}">
        <div class="poster-wrap">
          <span class="card-badge tv">Anime</span>
          ${posterImg(item.image, item.title, eager)}
          ${item.rating ? `<span class="card-rating">★ ${Number(item.rating).toFixed(1)}</span>` : ''}
          <div class="card-hover">
            <div class="ch-title">${esc(item.title)}</div>
            <div class="ch-meta">${meta || 'Anime'}</div>
            <span class="ch-play">Watch now</span>
          </div>
        </div>
        <div class="card-title">${esc(item.title)}</div>
        <div class="card-year">${meta}</div>
      </div>`;
  }

  function skeletonRow(count) {
    let cards = '';
    for (let i = 0; i < (count || 8); i++) cards += `<div class="card"><div class="skel poster-wrap"></div><div class="skel" style="height:14px;margin-top:8px"></div></div>`;
    return cards;
  }

  function rowWithArrows(content) {
    return `
      <div class="row-wrap" style="position:relative">
        <button class="row-arrow prev">‹</button>
        <div class="row">${content}</div>
        <button class="row-arrow next">›</button>
      </div>`;
  }

  // The full home view: cinematic spotlight + genre strip + five rows in four
  // distinct layouts. No blank hero — the landing opens on content.
  // `rows` = { trendingMovies?, trendingTv?, imdb75?, recent?, topRated? } —
  // each an array of items (server: real data; client: null → skeleton shimmer).
  function homeView(rows) {
    const r = rows || {};
    const projHead = (num, label, title, href) => `
          <div class="section-head proj-head">
            <div class="proj-head-text">
              <span class="sec-kicker mono">${num} / ${label}</span>
              <h2 class="serif">${title}</h2>
            </div>
            ${href ? `<a class="see-all mono" href="${href}">See all</a>` : ''}
          </div>`;
    const posterRow = (items, title, href, layout, eager, kick = null) => {
      let content;
      if (!items) content = skeletonRow();
      else if (layout === 'ranked') content = items.slice(0, 10).map((item, i) => rankedCard(item, i + 1, i < 6)).join('');
      else if (layout === 'wide') content = items.slice(0, 12).map(wideCard).join('');
      else content = items.slice(0, 14).map((item, i) => card(item, Boolean(eager) && i < 8)).join('');
      return `
        <section class="section" data-row data-layout="${layout || 'poster'}">
          ${kick ? projHead(kick[0], kick[1], title, href) : `<div class="section-head"><h2>${title}</h2><a class="see-all" href="${href}">See all</a></div>`}
          ${rowWithArrows(content)}
        </section>`;
    };
    const bentoRow = (items, title, href, kick = null) => `
        <section class="section" data-row data-layout="bento">
          ${kick ? projHead(kick[0], kick[1], title, href) : `<div class="section-head"><h2>${title}</h2><a class="see-all" href="${href}">See all</a></div>`}
          <div class="ledger">
            <div class="row-wrap">${items ? bentoContent(items) : skeletonBento()}</div>
          </div>
        </section>`;
    return `
      ${spotlightHero(r.trendingMovies)}
      ${genreStrip()}
      <section class="section" id="cwSection" hidden>
        <div class="section-head"><h2>Continue Watching</h2></div>
        ${rowWithArrows('')}
      </section>
      <section class="section" id="wlSection" hidden>
        <div class="section-head"><h2>My List</h2></div>
        ${rowWithArrows('')}
      </section>
      <section class="section" id="hwSection" hidden>
        <div class="section-head"><h2>History</h2></div>
        ${rowWithArrows('')}
      </section>
      <section class="section" id="tasteSection" hidden>
        <div class="section-head"><h2 id="tasteTitle">Picked for you</h2></div>
        ${rowWithArrows('')}
      </section>
      ${posterRow(r.trendingMovies, 'Most Watched', '/movies', 'ranked', false, ['01', 'Curated Index'])}
      <section class="section picks-section" id="picksSection">
        <div class="section-head proj-head">
          <div class="proj-head-text">
            <span class="sec-kicker mono">02 / Viewer Recommendations</span>
            <h2 class="serif">Community Picks</h2>
          </div>
          <button type="button" class="btn btn-ghost pick-add" id="pickAddBtn">+ Recommend a Film</button>
        </div>
        <div class="picks-row" id="picksRow"><p class="picks-empty mono">Loading the projection room ledger…</p></div>
      </section>
      ${posterRow(r.trendingTv, 'Trending TV Shows', '/tv-shows', 'poster', true, ['03', 'Series'])}
      <section class="section" data-anime-row>
        ${projHead('04', 'Animation', 'Trending Anime', '/anime')}
        ${rowWithArrows(skeletonRow())}
      </section>
      ${bentoRow(r.imdb75, "Critics' Folio", '/imdb75', ['05', 'IMDb 7.5+'])}
      ${posterRow(r.recent, 'Now Playing', '/movies', 'wide', false, ['06', 'In Theaters'])}
      ${posterRow(r.topRated, 'Top Rated', '/top-rated', 'poster', false, ['07', 'Top Rated'])}`;
  }

  return {
    TYPE_LABEL,
    GENRES,
    esc,
    escapeHtml: esc,
    posterImg,
    card,
    animeCard,
    rankedCard,
    wideCard,
    bentoContent,
    spotlightHero,
    genreStrip,
    grid,
    skeletonRow,
    skeletonBento,
    rowWithArrows,
    homeView,
    pickCard,
  };
});
