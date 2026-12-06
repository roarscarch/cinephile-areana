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

  // Top 10 ranked card: oversized stroked number, poster to the right.
  function rankedCard(item, rank, eager = false) {
    const url = detailHref(item);
    const year = yearOf(item);
    return `
      <div class="card ranked-card" data-href="${url}">
        <span class="rank-num" aria-hidden="true">${rank}</span>
        <div class="ranked-body">
          <div class="poster-wrap">
            <span class="card-badge ${typeOf(item) === 'tv' ? 'tv' : 'movie'}">${TYPE_LABEL[typeOf(item)] || ''}</span>
            ${posterImg(item.image, item.title, eager)}
            ${item.rating ? `<span class="card-rating">★ ${Number(item.rating).toFixed(1)}</span>` : ''}
          </div>
          <div class="card-title">${esc(item.title)}</div>
          ${year ? `<div class="card-year">${esc(String(year).slice(0, 4))}</div>` : ''}
        </div>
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
          <span class="bento-kicker">Editor's pick</span>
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

  // Full-bleed cinematic spotlight hero + mini-poster dock. Renders with zero
  // items too (skeleton) so the client can hydrate it after Row 0 lands.
  function spotlightHero(items) {
    const list = (items || []).filter(Boolean).slice(0, 5);
    const first = list[0] || {};
    const bg = heroImage(first);
    const dataAttr = list.length
      ? ` data-items="${esc(JSON.stringify(list.map((it) => ({
          title: it.title || '',
          image: heroImage(it),
          description: it.description || it.subtitle || 'Now streaming on Cinephiles Areana.',
          rating: it.rating || 0,
          year: yearOf(it),
          href: detailHref(it),
          watch: watchHref(it),
          type: typeOf(it),
        }))))}"`
      : '';
    const dots = list
      .map(
        (it, i) => `
        <button class="spot-thumb${i === 0 ? ' active' : ''}" data-spot-idx="${i}" type="button" aria-label="Show ${esc(it.title)}">
          ${thumbImage(it) ? `<img src="${esc(thumbImage(it))}" alt="" loading="lazy" decoding="async" />` : ''}
          <span class="spot-progress"><i></i></span>
        </button>`
      )
      .join('');
    return `
      <section class="spotlight${list.length ? '' : ' is-empty'}" id="spotlightHero"${dataAttr}>
        <div class="spotlight-bg" id="spotBg"${bg ? ` style="background-image:url(${esc(bg)})"` : ''}></div>
        <div class="spotlight-vignette"></div>
        <div class="spotlight-inner">
          <div class="spotlight-copy">
            <span class="spotlight-kicker">Featured</span>
            <h1 class="spotlight-title" id="spotTitle">${esc(first.title || '')}</h1>
            <div class="spotlight-meta" id="spotMeta">${metaPills(first)}</div>
            <p class="spotlight-desc" id="spotDesc">${esc(first.description || first.subtitle || 'Now streaming on Cinephiles Areana.')}</p>
            <div class="spotlight-cta">
              <a class="btn btn-primary" id="spotWatch" href="${list.length ? watchHref(first) : '/'}">▶ Watch Now</a>
              <a class="btn btn-ghost" id="spotInfo" href="${list.length ? detailHref(first) : '/'}">More Info</a>
            </div>
          </div>
          <div class="spotlight-dots" id="spotDots">${dots}</div>
        </div>
      </section>`;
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
    const posterRow = (items, title, href, layout, eager) => {
      let content;
      if (!items) content = skeletonRow();
      else if (layout === 'ranked') content = items.slice(0, 10).map((item, i) => rankedCard(item, i + 1, i < 6)).join('');
      else if (layout === 'wide') content = items.slice(0, 12).map(wideCard).join('');
      else content = items.slice(0, 14).map((item, i) => card(item, Boolean(eager) && i < 8)).join('');
      return `
        <section class="section" data-row data-layout="${layout || 'poster'}">
          <div class="section-head"><h2>${title}</h2><a class="see-all" href="${href}">See all</a></div>
          ${rowWithArrows(content)}
        </section>`;
    };
    const bentoRow = (items, title, href) => `
        <section class="section" data-row data-layout="bento">
          <div class="section-head"><h2>${title}</h2><a class="see-all" href="${href}">See all</a></div>
          <div class="row-wrap">${items ? bentoContent(items) : skeletonBento()}</div>
        </section>`;
    return `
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
      ${spotlightHero(r.trendingMovies)}
      ${genreStrip()}
      ${posterRow(r.trendingMovies, 'Trending Movies', '/movies', 'ranked')}
      ${posterRow(r.trendingTv, 'Trending TV Shows', '/tv-shows', 'poster', true)}
      <section class="section" data-anime-row>
        <div class="section-head"><h2>Trending Anime</h2><a class="see-all" href="/anime">See all</a></div>
        ${rowWithArrows(skeletonRow())}
      </section>
      ${bentoRow(r.imdb75, "IMDb 7.5+ Critics' Picks", '/imdb75')}
      ${posterRow(r.recent, 'Now Playing', '/movies', 'wide')}
      ${posterRow(r.topRated, 'Top Rated', '/top-rated', 'poster')}`;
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
  };
});
