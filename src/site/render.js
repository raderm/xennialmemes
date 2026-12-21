/** Server-rendered HTML for every page. Plain template strings; no framework. */
import { ALT_SHORT_MAX, ALT_TEXT_MAX, clip, escapeHtml as e } from '../lib/util.js';
import { CATEGORIES, categoryLabel } from '../lib/tags.js';
import { textOf } from '../lib/pages.js';
import { SEARCH_LIMIT } from '../lib/search.js';
import { VARIANT_WIDTHS } from '../lib/media.js';
import { KINDS, creatorJsonLd, creditFor } from '../lib/sources.js';
import { profileUrl } from '../lib/bluesky.js';
import { publicSpecial } from '../lib/listings/specials.js';

export function siteConfig(env) {
  return {
    url: String(env.SITE_URL || 'https://xennialmemes.com').replace(/\/$/, ''),
    name: env.SITE_NAME || 'Xennial Memes',
    tagline: env.SITE_TAGLINE || 'Memes for the analog childhood, digital adulthood generation.',
    publicKey: env.E9_PUBLIC_API_KEY || ''
  };
}

export const imageUrl = (post) => `/i/${post.image_key}`;
export const thumbUrl = (post) => `/i/${post.thumb_key || post.image_key}`;

function thumbSize(post) {
  if (!post.width || !post.height) return { w: 640, h: 640 };
  if (!post.thumb_key) return { w: post.width, h: post.height };
  return { w: 640, h: Math.round((640 * post.height) / post.width) };
}

/** The first tiles on a page are what the visitor sees at once: load them right away instead of lazily. */
const EAGER_TILES = 6;

/**
 * The big picture on a meme's page. The original can be many megabytes, so the page offers resized WebP
 * copies (src/lib/media.js, served from /v/) and the browser picks the one that fits the screen. The link
 * around it, and the Download button, still go to the original.
 */
export function postImage(env, post) {
  const alt = e(post.alt_text);
  const size = post.width ? ` width="${post.width}" height="${post.height}"` : '';
  const base = `alt="${alt}"${size} fetchpriority="high" decoding="async"`;
  const resizable = env.IMAGES && post.width && post.mime_type !== 'image/gif';
  const widths = resizable ? VARIANT_WIDTHS.filter((w) => w < post.width) : [];
  if (!widths.length) return `<img src="${e(imageUrl(post))}" ${base}>`;
  const candidates = widths.map((w) => `/v/${w}/${e(post.image_key)} ${w}w`);
  // A meme only a little wider than the largest copy is cheap enough to offer as it is.
  if (post.width <= VARIANT_WIDTHS[VARIANT_WIDTHS.length - 1]) candidates.push(`${e(imageUrl(post))} ${post.width}w`);
  const fallback = `/v/${widths[widths.length - 1]}/${e(post.image_key)}`;
  return `<img src="${fallback}" srcset="${candidates.join(', ')}" sizes="(max-width: 900px) 100vw, 60vw" ${base}>`;
}

/** One tile in the mosaic. Also returned by /api/site/posts for infinite scroll. */
/** `level` is the heading level of the title: 2 on pages of memes, 3 under another h2 ("More like this"). */
export function postCard(post, { level = 2, eager = false, priority = false } = {}) {
  const { w, h } = thumbSize(post);
  const href = `/p/${e(post.slug)}`;
  return `<article class="tile" data-id="${post.id}" style="--ar:${w}/${h}">
  <a class="tile-img" href="${href}" tabindex="-1"><img src="${e(thumbUrl(post))}" alt="${e(clip(post.alt_text, ALT_SHORT_MAX))}" width="${w}" height="${h}" ${eager ? (priority ? 'fetchpriority="high"' : '') : 'loading="lazy"'} decoding="async"></a>
  <h${level} class="tile-title"><a href="${href}">${e(post.title)}</a></h${level}>
</article>`;
}

/** The page shell: head, masthead, footer, scripts. */
export function layout(env, { title, description, path = '/', image, imageAlt, imageSize, jsonLd, body, noindex = false, page = '', searchValue = '', ogType, published, feed, scripts = [] }) {
  const site = siteConfig(env);
  const canonical = `${site.url}${path}`;
  const fullTitle = title ? `${title} | ${site.name}` : `${site.name}: ${site.tagline}`;
  const desc = description || site.tagline;
  const ogImage = image ? `${site.url}${image}` : `${site.url}/assets/og-card.png`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${e(fullTitle)}</title>
<meta name="description" content="${e(desc)}">
<link rel="canonical" href="${e(canonical)}">
${noindex ? '<meta name="robots" content="noindex">' : ''}
<meta property="og:site_name" content="${e(site.name)}">
<meta property="og:type" content="${ogType || (image ? 'article' : 'website')}">
${published ? `<meta property="article:published_time" content="${e(published)}">` : ''}
<meta property="og:title" content="${e(title || site.name)}">
<meta property="og:description" content="${e(desc)}">
<meta property="og:url" content="${e(canonical)}">
<meta property="og:image" content="${e(ogImage)}">
${imageSize?.width && imageSize?.height ? `<meta property="og:image:width" content="${imageSize.width}">\n<meta property="og:image:height" content="${imageSize.height}">` : ''}
${imageSize?.type ? `<meta property="og:image:type" content="${e(imageSize.type)}">` : ''}
${imageAlt ? `<meta property="og:image:alt" content="${e(imageAlt)}">` : ''}
<meta name="twitter:card" content="summary_large_image">
${image ? '' : '<meta property="og:image:width" content="1200">\n<meta property="og:image:height" content="630">\n<meta property="og:image:type" content="image/png">\n<meta property="og:image:alt" content="Xennial Memes: analog childhood, digital adulthood.">'}
<meta name="theme-color" content="#e6e5df" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#17181b" media="(prefers-color-scheme: dark)">
<link rel="icon" href="/favicon.ico" sizes="32x32">
<link rel="icon" href="/assets/favicon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<link rel="manifest" href="/site.webmanifest">
<link rel="alternate" type="application/rss+xml" title="${e(site.name)}" href="/feed.xml">
${feed ? `<link rel="alternate" type="application/rss+xml" title="${e(feed.title)}" href="${e(feed.href)}">` : ''}
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@500;700&family=IBM+Plex+Mono:wght@500;600&family=Atkinson+Hyperlegible:ital,wght@0,400;0,700;1,400&display=swap">
<link rel="stylesheet" href="/assets/site.css">
${jsonLd ? `<script type="application/ld+json">${JSON.stringify(jsonLd).replace(/</g, '\\u003c')}</script>` : ''}
</head>
<body data-page="${e(page)}">
<a class="skip" href="#main">Skip to the memes</a>
<header class="masthead">
  <div class="masthead-row">
    <a class="wordmark" href="/" aria-label="${e(site.name)} home">${e(site.name)}</a>
    <form class="search" role="search" action="/search" method="get">
      <label class="visually-hidden" for="site-search">Search memes</label>
      <input id="site-search" type="search" name="q" value="${e(searchValue)}" placeholder="Search memes" maxlength="80" autocomplete="off" enterkeyhint="search">
      <button type="submit" class="button-quiet">Search</button>
    </form>
    <nav class="nav" aria-label="Site">
      <a href="/tags">Topics</a>
      <a href="/news"${page.startsWith('news') ? ' aria-current="page"' : ''}>News</a>
      ${env.LISTINGS_ON ? `<a href="/listings"${page === 'listings' ? ' aria-current="page"' : ''}>The Listings</a>` : ''}
      <a href="/about">About</a>
      <a href="/favorites" class="nav-favs" hidden>Your favorites</a>
      <a href="/admin/stats" class="admin-badge" data-admin-badge hidden title="Admin: stats, voice rewrites and alerts">Admin<span class="badge-count" data-alert-badge hidden></span></a>
      <span data-e9-login-widget></span>
    </nav>
  </div>
  <p class="account-msg" role="status" data-account-msg hidden></p>
</header>
<main id="main">
${body}
</main>
<footer class="footer">
  <p>${e(site.name)}. New memes land here as soon as they're added. <a href="/feed.xml">RSS feed</a> <span aria-hidden="true">/</span> <a href="/news">News</a> <span aria-hidden="true">/</span> <a href="/about">About</a> <span aria-hidden="true">/</span> <a href="/privacy">Privacy</a> <span aria-hidden="true">/</span> <a href="/contact" rel="nofollow">Contact</a></p>
</footer>
<script type="application/json" id="xm-config">${JSON.stringify({ publicKey: site.publicKey, siteName: site.name }).replace(/</g, '\\u003c')}</script>
<script type="module" src="/assets/vendor/engine9-id/iife.js"></script>
<script src="/assets/site.js" defer></script>
${scripts.map((src) => `<script src="${e(src)}" defer></script>`).join('\n')}
</body>
</html>`;
}

/** Fallback label for a bare slug ("dial-up-internet" -> "dial-up internet" stays readable enough). */
export const tagLabel = (tag) => String(tag).replace(/-/g, ' ');

const tagHref = (tag) => `/tag/${encodeURIComponent(tag)}`;

/** A row of tag pills. `tags` are {tag, label} rows or bare slugs. */
function tagLinks(tags, { current, label = 'Browse by topic', lead = '', allTopics = false } = {}) {
  if (!tags.length && !allTopics) return '';
  const links = tags.map((t) => {
    const tag = typeof t === 'string' ? t : t.tag;
    const name = typeof t === 'string' ? tagLabel(t) : t.label || tagLabel(t.tag);
    const example = typeof t === 'string' ? '' : t.example || '';
    // The chip shows a short example; the name is still what screen readers and hovering reveal.
    const extra = example ? ` aria-label="${e(`${example}: ${name}`)}" title="${e(name)}"` : '';
    return `<a href="${tagHref(tag)}"${tag === current ? ' aria-current="page"' : ''}${extra}>${e(example || name)}</a>`;
  });
  if (allTopics) links.push('<a class="tags-all" href="/tags">All topics</a>');
  const leadHtml = lead ? `<span class="tags-lead" aria-hidden="true">${e(lead)}</span>` : '';
  return `<nav class="tags" aria-label="${e(label)}">${leadHtml}${links.join('')}</nav>`;
}

function mosaic({ posts, next, tag, emptyText }) {
  if (!posts.length) {
    return `<p class="empty">${e(emptyText)}</p>`;
  }
  const feed = `/api/site/posts${tag ? `?tag=${encodeURIComponent(tag)}` : ''}`;
  return `<div class="mosaic" data-feed="${e(feed)}" data-next="${next ?? ''}">
${posts.map((p, i) => postCard(p, { eager: i < EAGER_TILES, priority: i < 2 })).join('\n')}
</div>
${next ? `<p class="more"><a class="button" href="?before=${next}" data-load-more>Show more memes</a></p>` : ''}`;
}

/** The Listings' tagline, on its page and the homepage strip. */
export const LISTINGS_TAGLINE = 'A daily mini-crossword for Xennials. No cheat codes.';

/* The homepage strip: today's grid before you play. The page is cached for everyone,
   so /assets/listings-strip.js switches it to "partway through" or "solved" from the
   progress the game keeps in this browser, and adds a member's streak. */
function listingsStrip(listing) {
  if (!listing) return '';
  const pattern = String(listing.pattern).split('/');
  const n = pattern.length;
  const step = 32 / n;
  const at = (i) => (1 + i * step).toFixed(2);
  const cells = [];
  pattern.forEach((row, r) =>
    [...row].forEach((ch, c) => {
      cells.push(
        ch === '#'
          ? `<rect x="${at(c)}" y="${at(r)}" width="${step.toFixed(2)}" height="${step.toFixed(2)}" class="lstrip-black"/>`
          : `<rect x="${at(c)}" y="${at(r)}" width="${step.toFixed(2)}" height="${step.toFixed(2)}" class="lstrip-cell" data-cell="${r},${c}"/>`
      );
    })
  );
  const lines = Array.from({ length: n - 1 }, (_, i) => `M${at(i + 1)} 1v32M1 ${at(i + 1)}h32`).join('');
  const day = new Date(`${listing.air_date}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric', timeZone: 'UTC' });
  // A special edition (Christmas Day): its own name, tagline and button, and a bonus to point at once it's solved.
  const special = publicSpecial(listing.theme);
  const bonusAttrs = special && listing.bonus ? ` data-bonus="${e(special.bonusName)}"` : '';
  return `<section class="lstrip${special ? ' is-special' : ''}" aria-label="The Listings, today's crossword" data-lstrip data-date="${e(listing.air_date)}" data-pattern="${e(pattern.join('/'))}"${bonusAttrs}>
  <svg class="lstrip-icon" data-lstrip-grid aria-hidden="true" viewBox="0 0 34 34" width="34" height="34">${cells.join('')}<path d="${lines}" class="lstrip-lines"/><rect x="1" y="1" width="32" height="32" class="lstrip-frame"/></svg>
  <svg class="lstrip-icon lstrip-check" data-lstrip-check role="img" aria-label="Solved" viewBox="0 0 34 34" width="34" height="34" hidden><rect x="1" y="1" width="32" height="32"/><path d="M9 17.5l5.5 5.5L25.5 11"/></svg>
  <div class="lstrip-text">
    <p class="lstrip-kicker" data-lstrip-kicker>The Listings · ${special ? `${e(special.name)} · ` : ''}${e(day)}</p>
    <p class="lstrip-line"><strong data-lstrip-head>${e(listing.title)}</strong> <span class="lstrip-sub" data-lstrip-sub><span aria-hidden="true">· </span>${e(special?.tagline || LISTINGS_TAGLINE)}</span></p>
  </div>
  <div class="lstrip-week" data-lstrip-week role="img" hidden></div>
  <div class="lstrip-actions">
    <a class="lstrip-play" href="/listings" data-lstrip-play>${e(special?.play || "Play today's grid")}</a>
    <a class="lstrip-lineup" href="/listings" data-lstrip-lineup hidden>See the lineup</a>
    <button type="button" class="lstrip-login" data-lstrip-login hidden>Log in to save your win</button>
  </div>
</section>`;
}

export function homePage(env, { posts, next, tags, before, listing }) {
  const site = siteConfig(env);
  const body = `<h1 class="visually-hidden">${e(site.name)}</h1>
${env.LISTINGS_ON && !before ? listingsStrip(listing) : ''}
${tagLinks(tags, { allTopics: true })}
${mosaic({ posts, next, emptyText: 'No memes yet. Drop an image into the Google Drive folder and it will show up here within ten minutes.' })}`;
  return layout(env, {
    path: before ? `/?before=${before}` : '/',
    noindex: !!before,
    page: 'home',
    scripts: env.LISTINGS_ON && !before && listing ? ['/assets/listings-strip.js'] : [],
    jsonLd: {
      '@context': 'https://schema.org',
      '@type': 'WebSite',
      name: site.name,
      url: `${site.url}/`,
      description: site.tagline
    },
    body
  });
}

export function tagPage(env, { tag, info, posts, next, related, before }) {
  const site = siteConfig(env);
  const label = info?.label || tagLabel(tag);
  const category = info?.category || 'other';
  const description = info?.description || `Xennial memes about ${label}.`;
  const body = `<header class="tag-head">
  <p class="crumbs"><a href="/tags">Topics</a> <span aria-hidden="true">/</span> <a href="/tags#${e(category)}">${e(categoryLabel(category))}</a></p>
  <h1 class="page-title">${e(label)}</h1>
  ${info?.example ? `<p class="tag-example">${e(`“${info.example}”`)}</p>` : ''}
  ${info?.description ? `<p class="tag-intro">${e(info.description)}</p>` : ''}
</header>
${related.length ? tagLinks(related, { label: `Often tagged with ${label}`, lead: 'Often tagged with' }) : ''}
${mosaic({ posts, next, tag, emptyText: `Nothing tagged “${label}” yet.` })}`;
  return layout(env, {
    title: `${label} memes`,
    description,
    path: `${tagHref(tag)}${before ? `?before=${before}` : ''}`,
    noindex: !!before,
    page: 'tag',
    jsonLd: {
      '@context': 'https://schema.org',
      '@type': 'CollectionPage',
      name: `${label} memes`,
      description,
      url: `${site.url}${tagHref(tag)}`,
      isPartOf: { '@type': 'WebSite', name: site.name, url: `${site.url}/` }
    },
    body
  });
}

/** Font step for a tag on the topics page, from how many memes use it. */
function weight(n, max) {
  if (n >= 3 && n >= max * 0.6) return 'w3';
  if (n >= 2 && n >= max * 0.3) return 'w2';
  return 'w1';
}

export function tagsIndexPage(env, { tags }) {
  const max = tags.reduce((m, t) => Math.max(m, t.n), 0);
  const groups = CATEGORIES.map((c) => ({ ...c, tags: tags.filter((t) => t.category === c.id) })).filter((g) => g.tags.length);
  const body = `<header class="tag-head">
  <h1 class="page-title">Topics</h1>
  <p class="tag-intro">Every tag on the site, grouped by subject. Bigger names have more memes.</p>
  <div class="topic-filter">
    <label for="topic-filter">Find a topic</label>
    <input id="topic-filter" type="search" placeholder="Oregon Trail, mixtapes, AOL…" autocomplete="off" data-topic-filter>
    <p class="form-msg" role="status" data-topic-count></p>
  </div>
</header>
${
  groups.length
    ? `<div class="topics">
${groups
  .map(
    (g) => `<section class="topic-group" id="${e(g.id)}" aria-labelledby="h-${e(g.id)}">
  <h2 id="h-${e(g.id)}">${e(g.label)} <span class="count">${g.tags.length}</span></h2>
  <ul class="topic-list">
    ${g.tags
      .sort((a, b) => (a.example || a.label).localeCompare(b.example || b.label))
      .map(
        (t) =>
          `<li class="${weight(t.n, max)}" data-topic="${e([t.label, t.example, t.tag].filter(Boolean).join(' ').toLowerCase())}"><a href="${tagHref(t.tag)}"${t.example ? ` title="${e(t.label)}"` : ''}>${e(t.example || t.label)}</a>${t.example ? ` <span class="topic-name">${e(t.label)}</span>` : ''} <span class="n">${t.n}</span></li>`
      )
      .join('\n    ')}
  </ul>
</section>`
  )
  .join('\n')}
</div>`
    : '<p class="empty">Topics appear here as memes come in.</p>'
}`;
  return layout(env, {
    title: 'Topics',
    description: 'Browse Xennial memes by topic: TV, music, toys, games, tech and more.',
    path: '/tags',
    page: 'tags',
    body
  });
}

function formatDate(iso) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' });
}

/**
 * Bluesky's compose intent (https://docs.bsky.app/docs/advanced-guides/intent-links):
 * opens the composer prefilled; the visitor still presses Post. The page link
 * goes on its own line after the title so the composer turns it into a link
 * card from the page's Open Graph tags. Posts are capped at 300 characters.
 */
export function blueskyShareUrl(title, url) {
  const room = 300 - url.length - 2;
  const head = title.length > room ? `${title.slice(0, room - 1)}…` : title;
  return `https://bsky.app/intent/compose?text=${encodeURIComponent(`${head}\n\n${url}`)}`;
}

/**
 * Reddit's submit page, prefilled as a link post: the visitor picks a
 * community and presses Post. Reddit titles are capped at 300 characters.
 */
export function redditShareUrl(title, url) {
  const params = new URLSearchParams({ url, title: title.slice(0, 300) });
  return `https://www.reddit.com/submit?${params}`;
}

/** Name, slug and link for a tag row or bare slug. */
function tagRef(t) {
  const tag = typeof t === 'string' ? t : t.tag;
  return { tag, name: typeof t === 'string' ? tagLabel(t) : t.label || tagLabel(t.tag), href: tagHref(tag) };
}

/**
 * Structured data for a meme page: the image with its details, the page it
 * lives on, and a breadcrumb trail that matches the visible one.
 */
export function postJsonLd(site, post, tags, url, crumbs) {
  const refs = tags.map(tagRef);
  const image = `${url}#image`;
  const publisher = { '@type': 'Organization', name: site.name, url: `${site.url}/`, logo: { '@type': 'ImageObject', url: `${site.url}/assets/icon-512.png`, width: 512, height: 512 } };
  const description = post.description || post.alt_text.slice(0, 300);
  // A known maker is the image's creator and gets the credit (src/lib/sources.js); otherwise the site does.
  const made = creatorJsonLd(post.source);
  return {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'ImageObject',
        '@id': image,
        name: post.title,
        description,
        caption: post.title,
        abstract: post.alt_text,
        contentUrl: `${site.url}${imageUrl(post)}`,
        thumbnailUrl: `${site.url}${thumbUrl(post)}`,
        url,
        representativeOfPage: true,
        datePublished: post.created_at,
        inLanguage: 'en',
        isFamilyFriendly: true,
        creditText: made ? made.creditText : site.name,
        ...(made ? { creator: made.creator } : {}),
        publisher,
        ...(refs.length ? { keywords: refs.map((r) => r.name).join(', '), about: refs.map((r) => ({ '@type': 'Thing', name: r.name, url: `${site.url}${r.href}` })) } : {}),
        ...(post.width ? { width: { '@type': 'QuantitativeValue', value: post.width, unitCode: 'E37' }, height: { '@type': 'QuantitativeValue', value: post.height, unitCode: 'E37' } } : {}),
        ...(post.mime_type ? { encodingFormat: post.mime_type } : {})
      },
      {
        '@type': 'WebPage',
        '@id': url,
        url,
        name: post.title,
        description,
        inLanguage: 'en',
        datePublished: post.created_at,
        isPartOf: { '@type': 'WebSite', name: site.name, url: `${site.url}/` },
        primaryImageOfPage: { '@id': image },
        breadcrumb: { '@id': `${url}#breadcrumb` }
      },
      {
        '@type': 'BreadcrumbList',
        '@id': `${url}#breadcrumb`,
        itemListElement: crumbs.map((c, i) => ({
          '@type': 'ListItem',
          position: i + 1,
          name: c.name,
          // Google wants the last crumb to be the current page; it needs no link.
          ...(c.href ? { item: `${site.url}${c.href}` } : { item: url })
        }))
      }
    ]
  };
}

export function postPage(env, { post, tags = post.tags, comments, neighbours: near, related = [] }) {
  const site = siteConfig(env);
  const url = `${site.url}/p/${post.slug}`;
  // Breadcrumb: Topics > the meme's first topic > this meme. Shown and marked up the same way.
  const first = tags.length ? tagRef(tags[0]) : null;
  const crumbs = [
    { name: 'Topics', href: '/tags' },
    ...(first ? [{ name: first.name, href: first.href }] : []),
    { name: post.title }
  ];
  const crumbsHtml = `<nav class="crumbs" aria-label="Breadcrumb">${crumbs
    .map((c) => (c.href ? `<a href="${c.href}">${e(c.name)}</a>` : `<span aria-current="page">${e(c.name)}</span>`))
    .join(' <span aria-hidden="true">/</span> ')}</nav>`;
  const body = `<article class="post" data-post-id="${post.id}">
  <figure class="post-figure">
    <a href="${e(imageUrl(post))}">${postImage(env, post)}</a>
  </figure>
  <div class="post-side">
    ${crumbsHtml}
    <h1 class="post-title">${e(post.title)}</h1>
    ${post.description ? `<p class="post-desc">${e(post.description)}</p>` : ''}
    ${sourceCredit(post.source)}
    <p class="post-date"><time datetime="${e(post.created_at)}">${e(formatDate(post.created_at))}</time></p>
    <div class="post-actions">
      <button type="button" class="fav" data-fav aria-pressed="false">
        <svg aria-hidden="true" viewBox="0 0 24 24" width="20" height="20"><path d="M12 20.5 3.6 12.6a5 5 0 0 1 7.1-7.1L12 6.8l1.3-1.3a5 5 0 0 1 7.1 7.1Z"/></svg>
        <span data-fav-label>Favorite</span>
        <span class="fav-count" data-fav-count>${post.favorite_count || 0}</span>
      </button>
      <a class="button-quiet share-bsky" href="${e(blueskyShareUrl(post.title, `${site.url}/p/${post.slug}`))}" target="_blank" rel="noopener" data-bsky-share>
        <img src="/assets/bluesky.png" alt="" width="20" height="18"> Share to Bluesky
      </a>
      <a class="button-quiet share-reddit" href="${e(redditShareUrl(post.title, `${site.url}/p/${post.slug}`))}" target="_blank" rel="noopener" data-reddit-share>
        <img src="/assets/reddit.png" alt="" width="20" height="20"> Share to Reddit
      </a>
      <button type="button" class="button-quiet" data-native-share hidden>Share…</button>
      <button type="button" class="button-quiet" data-share>Copy link</button>
      ${post.mime_type === 'image/gif' ? '' : `<button type="button" class="button-quiet" data-download data-src="${e(imageUrl(post))}" data-name="${e(post.slug)}" hidden>Download image</button>`}
      <button type="button" class="button-quiet admin-only" data-edit-post hidden>Edit</button>
      <button type="button" class="button-quiet admin-only" data-hide-post hidden>Hide from site</button>
    </div>
    <p class="form-msg" role="status" data-post-msg></p>
    ${tagLinks(tags, { label: 'Topics in this meme' })}
    <p class="post-report"><a href="/contact?post=${e(post.slug)}" rel="nofollow">Report this meme or ask for it to be removed</a></p>
    <details class="alt-text">
      <summary>Image description</summary>
      <p>${e(post.alt_text)}</p>
    </details>
    <section class="comments" aria-labelledby="comments-h">
      <h2 id="comments-h">Comments <span class="count">${comments.length || ''}</span></h2>
      <ol class="comment-list" data-comments>
        ${comments.map((c) => commentItem(c)).join('')}
      </ol>
      ${comments.length ? '' : '<p class="empty-small" data-no-comments>No comments yet. Start the thread.</p>'}
      <div class="comment-gate" data-comment-gate>
        <p>Log in to comment and save favorites.</p>
      </div>
      <form class="comment-form" data-comment-form hidden>
        <label for="comment-body">Add a comment as <strong data-handle></strong></label>
        <textarea id="comment-body" name="body" rows="3" maxlength="1000" required></textarea>
        <div class="form-row"><button type="submit" class="button">Post comment</button><span class="form-msg" role="status" data-comment-msg></span></div>
      </form>
    </section>
    <nav class="post-nav" aria-label="More memes">
      ${near.newer ? `<a rel="prev" href="/p/${e(near.newer.slug)}">Newer: ${e(near.newer.title)}</a>` : '<span></span>'}
      ${near.older ? `<a rel="next" href="/p/${e(near.older.slug)}">Older: ${e(near.older.title)}</a>` : ''}
    </nav>
  </div>
</article>
${
  related.length
    ? `<section class="related" aria-labelledby="related-h">
  <h2 id="related-h">More like this</h2>
  <div class="mosaic">
${related.map((p) => postCard(p, { level: 3 })).join('\n')}
  </div>
</section>`
    : ''
}
<dialog class="handle-dialog" data-handle-dialog aria-labelledby="handle-dialog-title">
  <form method="dialog" data-handle-form>
    <h2 id="handle-dialog-title">Pick a handle</h2>
    <p>This is the name shown next to your comments. Your email stays private.</p>
    <label for="handle-input">Handle</label>
    <input id="handle-input" name="handle" minlength="3" maxlength="24" pattern="[A-Za-z0-9_]{3,24}" required autocomplete="nickname">
    <p class="form-msg" role="status" data-handle-msg></p>
    <div class="form-row"><button type="submit" class="button" value="save">Save handle</button><button type="button" class="button-quiet" data-handle-cancel>Cancel</button></div>
  </form>
</dialog>
<dialog class="handle-dialog edit-dialog" data-edit-dialog aria-labelledby="edit-dialog-title">
  <form method="dialog" data-edit-form>
    <h2 id="edit-dialog-title">Edit this meme</h2>
    <label for="edit-title">Title</label>
    <input id="edit-title" name="title" maxlength="120" required>
    <label for="edit-description">Description <span class="hint">(search snippet, up to 300 characters)</span></label>
    <textarea id="edit-description" name="description" rows="3" maxlength="300"></textarea>
    <label for="edit-alt">Alt text <span class="hint">(describe the picture and transcribe its words)</span></label>
    <textarea id="edit-alt" name="alt_text" rows="8" maxlength="${ALT_TEXT_MAX}" required></textarea>
    <label for="edit-tags">Tags <span class="hint">(comma-separated, up to 12; existing tags are matched, new ones are created)</span></label>
    <input id="edit-tags" name="tags" autocomplete="off">
    <fieldset class="edit-source">
      <legend>Source <span class="hint">(leave the name empty for no credit; a new link or kind applies to every meme from this source)</span></legend>
      <label for="edit-source-name">Name <span class="hint">(the comic, artist, author or person quoted)</span></label>
      <input id="edit-source-name" name="source_name" maxlength="120" autocomplete="off" list="edit-source-list">
      <datalist id="edit-source-list" data-source-list></datalist>
      <label for="edit-source-kind">Kind</label>
      <select id="edit-source-kind" name="source_kind">${KINDS.map((k) => `<option value="${k}">${e(KIND_LABEL[k])}</option>`).join('')}</select>
      <label for="edit-source-person">Person behind it <span class="hint">(optional, e.g. the cartoonist behind a webcomic)</span></label>
      <input id="edit-source-person" name="source_person" maxlength="120" autocomplete="off">
      <label for="edit-source-url">Link <span class="hint">(their own site, never social media or a meme maker; Wikipedia for historical figures; empty for name only, for notable people)</span></label>
      <input id="edit-source-url" name="source_url" maxlength="500" inputmode="url" autocomplete="off">
    </fieldset>
    <p class="form-msg" role="status" data-edit-msg></p>
    <div class="form-row"><button type="submit" class="button" value="save">Save changes</button><button type="button" class="button-quiet" data-edit-cancel>Cancel</button></div>
  </form>
</dialog>`;
  return layout(env, {
    title: post.title,
    description: post.description || post.alt_text.slice(0, 160),
    path: `/p/${post.slug}`,
    // Link previews get a 1200x630 card made from the meme (src/site/routes.js /og/), or the original when the Images binding is off.
    image: env.IMAGES ? `/og/${post.slug}.jpg` : imageUrl(post),
    imageSize: env.IMAGES ? { width: 1200, height: 630, type: 'image/jpeg' } : { width: post.width, height: post.height, type: post.mime_type },
    imageAlt: clip(post.alt_text, ALT_SHORT_MAX),
    page: 'post',
    jsonLd: postJsonLd(site, post, tags, url, crumbs),
    body
  });
}

export function contactPage(env, { about = '' } = {}) {
  const site = siteConfig(env);
  const siteKey = env.TURNSTILE_SITE_KEY || '';
  const ready = !!siteKey && !!env.EMAIL && !!env.CONTACT_TO && !!env.TURNSTILE_SECRET;
  const form = ready
    ? `<form class="contact-form" data-contact-form novalidate>
    ${about ? `<p class="contact-about">About the meme at <a href="/p/${e(about)}">/p/${e(about)}</a>. It will be included in your message.</p><input type="hidden" name="about" value="${e(about)}">` : ''}
    <label for="contact-name">Your name</label>
    <input id="contact-name" name="name" type="text" maxlength="80" autocomplete="name" required>
    <label for="contact-email">Your email <span class="hint">(so we can reply; it is not published)</span></label>
    <input id="contact-email" name="email" type="email" maxlength="254" autocomplete="email" required>
    <label for="contact-message">Message${about ? ' <span class="hint">(for a takedown, say who you are and how you hold the rights)</span>' : ''}</label>
    <textarea id="contact-message" name="message" rows="7" minlength="10" maxlength="5000" required></textarea>
    <div class="contact-trap" aria-hidden="true"><label>Leave this empty<input name="website" type="text" tabindex="-1" autocomplete="off"></label></div>
    <div class="cf-turnstile" data-sitekey="${e(siteKey)}" data-appearance="interaction-only"></div>
    <div class="form-row"><button type="submit" class="button">Send message</button><span class="form-msg" role="status" data-contact-msg></span></div>
  </form>
  <script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>`
    : '<p class="empty">The contact form is not switched on yet. Please check back soon.</p>';
  const body = `<section class="contact">
  <h1 class="page-title">Contact</h1>
  <p class="policy-lead">Questions, corrections, or a takedown request? Send a note and it goes straight to the person who runs the site. See the <a href="/privacy">privacy policy</a> for how messages are handled.</p>
  ${form}
</section>`;
  return layout(env, {
    title: 'Contact',
    description: `Send a message to ${site.name}.`,
    path: '/contact',
    noindex: true,
    page: 'contact',
    body
  });
}

/** Prompts shown to the admin while writing; they never appear on the public page. */
const ABOUT_PROMPTS = [
  'Who is behind Xennial Memes, and why did you start it?',
  'What kinds of memes belong here, and how do you choose them?',
  'How can readers reach you or send in a meme?'
];

const EDITOR_BUTTONS = [
  ['bold', 'Bold', '<strong>B</strong>'],
  ['italic', 'Italic', '<em>I</em>'],
  ['block:h2', 'Heading', 'Heading'],
  ['block:p', 'Paragraph', 'Paragraph'],
  ['insertUnorderedList', 'Bulleted list', 'Bullets'],
  ['insertOrderedList', 'Numbered list', 'Numbers'],
  ['block:blockquote', 'Quote', 'Quote'],
  ['link', 'Add link', 'Link'],
  ['unlink', 'Remove link', 'Unlink']
];

export function aboutPage(env, { page }) {
  const site = siteConfig(env);
  const html = page?.html || '';
  const description = textOf(html).slice(0, 160) || `About ${site.name}.`;
  const body = `<article class="about" data-about>
  <div class="about-head">
    <h1 class="page-title">About</h1>
    <button type="button" class="button admin-only" data-about-edit hidden>${html ? 'Edit this page' : 'Write this page'}</button>
  </div>
  <p class="about-source"><a href="${e(env.GITHUB_URL || 'https://github.com/raderm/xennialmemes')}" rel="noopener"><svg aria-hidden="true" viewBox="0 0 16 16" width="20" height="20"><path fill="currentColor" fill-rule="evenodd" d="M8 0C3.58 0 0 3.58 0 8C0 11.54 2.29 14.53 5.47 15.59C5.87 15.66 6.02 15.42 6.02 15.21C6.02 15.02 6.01 14.39 6.01 13.72C4 14.09 3.48 13.23 3.32 12.78C3.23 12.55 2.84 11.84 2.5 11.65C2.22 11.5 1.82 11.13 2.49 11.12C3.12 11.11 3.57 11.7 3.72 11.94C4.44 13.15 5.59 12.81 6.05 12.6C6.12 12.08 6.33 11.73 6.56 11.53C4.78 11.33 2.92 10.64 2.92 7.58C2.92 6.71 3.23 5.99 3.74 5.43C3.66 5.23 3.38 4.41 3.82 3.31C3.82 3.31 4.49 3.1 6.02 4.13C6.66 3.95 7.34 3.86 8.02 3.86C8.7 3.86 9.38 3.95 10.02 4.13C11.55 3.09 12.22 3.31 12.22 3.31C12.66 4.41 12.38 5.23 12.3 5.43C12.81 5.99 13.12 6.7 13.12 7.58C13.12 10.65 11.25 11.33 9.47 11.53C9.76 11.78 10.01 12.26 10.01 13.01C10.01 14.08 10 14.94 10 15.21C10 15.42 10.15 15.67 10.55 15.59C13.71 14.53 16 11.53 16 8C16 3.58 12.42 0 8 0Z"/></svg>Source code on GitHub</a></p>
  <div class="prose" data-about-body>${html}</div>
  <p class="empty"${html ? ' hidden' : ''} data-about-empty>This page has not been written yet.</p>
  <div class="about-editor" data-about-editor hidden>
    <aside class="about-prompts" aria-label="What to cover">
      <p>Things to cover</p>
      <ul>${ABOUT_PROMPTS.map((q) => `<li>${e(q)}</li>`).join('')}</ul>
    </aside>
    <div class="editor-toolbar" role="toolbar" aria-label="Formatting" data-editor-toolbar>
      ${EDITOR_BUTTONS.map(([cmd, label, shown]) => `<button type="button" class="button-quiet" data-cmd="${cmd}" aria-label="${e(label)}" title="${e(label)}">${shown}</button>`).join('')}
    </div>
    <form class="link-row" data-link-row hidden>
      <label for="about-link">Link address</label>
      <input id="about-link" type="url" placeholder="https://" autocomplete="off">
      <button type="submit" class="button">Add link</button>
      <button type="button" class="button-quiet" data-link-cancel>Cancel</button>
    </form>
    <div class="editor-area prose" contenteditable="true" role="textbox" aria-multiline="true" aria-label="About page text" data-about-area></div>
    <div class="form-row"><button type="button" class="button" data-about-save>Save page</button><button type="button" class="button-quiet" data-about-cancel>Cancel</button><span class="form-msg" role="status" data-about-msg></span></div>
  </div>
</article>`;
  return layout(env, {
    title: 'About',
    description,
    path: '/about',
    page: 'about',
    noindex: !html,
    jsonLd: html
      ? { '@context': 'https://schema.org', '@type': 'AboutPage', name: `About ${site.name}`, url: `${site.url}/about`, description, isPartOf: { '@type': 'WebSite', name: site.name, url: `${site.url}/` } }
      : undefined,
    body
  });
}

export const PRIVACY_UPDATED = 'December 9, 2026';

export function privacyPage(env) {
  const site = siteConfig(env);
  const body = `<article class="policy">
  <h1 class="page-title">Privacy policy</h1>
  <p class="policy-date">Last updated <time datetime="2026-12-09">${PRIVACY_UPDATED}</time></p>
  <p class="policy-lead">${e(site.name)} is a meme collection. Looking at it needs no account, sets no cookies and runs no tracking scripts. This page says what is counted, what is kept and who else is involved.</p>

  <h2>Just looking around</h2>
  <p>When you open a page, the site counts the visit. Each count keeps only:</p>
  <ul>
    <li>which page was viewed (a meme, a topic, the home page or the topics list)</li>
    <li>the site that sent you here, as a domain only (for example, bsky.app)</li>
    <li>your country, as estimated by Cloudflare</li>
    <li>whether you are on a phone, tablet or desktop</li>
    <li>the network your connection comes from, as a network number (for example, the one your internet provider uses), and whether it belongs to a hosting or cloud company</li>
    <li>an anonymous code for estimating how many different people visited</li>
  </ul>
  <p>The anonymous code is a scrambled value made from your connection and browser details, today's date and a secret held by the site. It changes every day, so it cannot follow you from one day to the next, and it cannot be turned back into your IP address. Your IP address, your full browser details and anything else about you are not stored in these counts.</p>
  <p>A page counts once it has loaded in your browser, which sends a one-line note back to this site (nothing goes to anyone else). Known search engine and monitoring robots are not counted, and neither are visits from hosting and cloud networks, which are almost always automated. Counts are kept for 90 days. Nothing is sold, shared or used for advertising.</p>

  <h2>Searching</h2>
  <p>The words you search for are used to find memes while the results page is built. They are not stored or counted, and the visit is recorded like any other page view, without the words.</p>

  <h2>Share and download buttons</h2>
  <p>When you press Share to Bluesky, Share to Reddit, Share, Copy link or Download image, the site records that a share happened and which button it was, nothing more. Bluesky and Reddit only get information from you if you go on to post there, under their own policies.</p>

  <h2>Bluesky posts on the News page</h2>
  <p>The <a href="/news">News</a> page shows the site owner's latest Bluesky posts. The site fetches them, with their pictures and the profile picture, from Bluesky's public service and serves them itself, so opening the page sends nothing to Bluesky. Follow on Bluesky and the other Bluesky links take you to bsky.app, where Bluesky's own policies apply.</p>

  <h2>If you log in</h2>
  <p>Logging in is optional. It lets you save favorites and post comments. Login is provided by engine9, which holds your email address to sign you in. Your browser keeps a login token in its local storage (similar to a cookie, but not sent with every request) so you stay logged in. It is removed when you log out or clear your site data.</p>
  <p>The site stores the handle you pick, the memes you favorite and the comments you write. Your handle and comments are public, next to the meme. Your email address is not shown to other visitors.</p>

  <h2>Contact form</h2>
  <p>The <a href="/contact">contact form</a> asks for your name, your email address and a message. These go by email to the site owner so they can reply, and the site does not keep a copy. To keep out spam, the form uses Cloudflare Turnstile, a check that runs only on that page and stays out of sight unless it has doubts. It receives your IP address and browser details in order to tell people from bots, under <a href="https://www.cloudflare.com/privacypolicy/" rel="noopener">Cloudflare's privacy policy</a>.</p>

  <h2>Who made these memes</h2>
  <p>We don't claim authorship of the vast majority of the memes here. They are collected from around the web, and their original makers are usually unknown to us. If you made a meme, or hold the rights to one, and want it removed, send a request through the <a href="/contact">contact form</a> and tell us which meme it is (the link on its page does this for you). We will honor any legitimate takedown request.</p>
  <p>Where a meme's image names who made it (a signature, a watermark, a web address) we credit them on its page and link to their own site, never to their social media accounts. A quote credited in the image to a historical figure links to that person's Wikipedia article. If a credit is wrong, or you made a meme and would rather not be linked, tell us through the same form.</p>

  <h2>Cookies</h2>
  <p>${e(site.name)} sets none.</p>

  <h2>Who else is involved</h2>
  <ul>
    <li><strong>Cloudflare</strong> hosts the site, delivers the pages and images, and stores the data above. Like any host, it sees the IP address of each request in order to answer it, under <a href="https://www.cloudflare.com/privacypolicy/" rel="noopener">its own privacy policy</a>.</li>
    <li><strong>Google Fonts</strong> supplies the typefaces. Your browser fetches them from Google, which receives your IP address when it does, under <a href="https://policies.google.com/privacy" rel="noopener">Google's privacy policy</a>.</li>
    <li><strong>engine9</strong> handles login, as described above.</li>
    <li><strong>Cloudflare Turnstile and email delivery</strong> handle the contact form, as described above.</li>
  </ul>

  <h2>Your choices</h2>
  <p>You can use the whole site except favorites and comments without logging in. You can ask for your handle, favorites and comments to be removed at any time. Because visits are not tied to you, there is no visit history to look up or delete.</p>
  <p>Questions, or want your comments or account data removed? Use the <a href="/contact">contact form</a>.</p>

  <h2>Changes</h2>
  <p>If this page changes, the date at the top changes with it.</p>
</article>`;
  return layout(env, {
    title: 'Privacy policy',
    description: `What ${site.name} counts, what it keeps and who else is involved. No cookies, no tracking scripts.`,
    path: '/privacy',
    page: 'privacy',
    body
  });
}

export function commentItem(c) {
  return `<li class="comment" data-comment-id="${c.id}">
  <p class="comment-meta"><strong>${e(c.handle)}</strong> <time datetime="${e(c.created_at)}">${e(formatDate(c.created_at))}</time></p>
  <p class="comment-body">${e(c.body).replace(/\n/g, '<br>')}</p>
  <button type="button" class="link-button" data-delete-comment hidden>Delete</button>
</li>`;
}

export function favoritesPage(env) {
  const body = `<h1 class="page-title">Your favorites</h1>
<div data-favorites>
  <p class="empty" data-favorites-msg>Log in to see the memes you've saved.</p>
  <div class="mosaic" data-favorites-grid hidden></div>
</div>`;
  return layout(env, { title: 'Your favorites', path: '/favorites', noindex: true, page: 'favorites', body });
}

/** Links between the admin pages, shown at the top of each. */
function adminTabs(current) {
  const item = (href, label, id) => `<a href="${href}"${current === id ? ' aria-current="page"' : ''}>${label}</a>`;
  return `<nav class="admin-tabs" aria-label="Admin pages">${item('/admin/stats', 'Stats', 'stats')}${item('/admin/rewrites', 'Voice rewrites', 'rewrites')}${item('/admin/sources', 'Sources', 'sources')}${item('/admin/alerts', 'Alerts <span class="tab-count" data-alert-count hidden></span>', 'alerts')}${item('/admin/duplicates', 'Duplicates', 'duplicates')}${item('/admin/listings', 'The Listings', 'listings-admin')}</nav>`;
}

export function statsPage(env) {
  const body = `${adminTabs('stats')}
<div class="stats" data-stats>
  <div class="stats-head">
    <div><h1 class="page-title">Site stats</h1><p class="stats-note" data-stats-note>Log in as an admin to see stats.</p></div>
    <div class="range" role="group" aria-label="Date range" data-stats-range hidden>
      <button type="button" data-days="7" aria-pressed="false">7 days</button>
      <button type="button" data-days="30" aria-pressed="true">30 days</button>
      <button type="button" data-days="90" aria-pressed="false">90 days</button>
    </div>
  </div>
  <div data-stats-body hidden></div>
  <section class="usage" data-usage hidden>
    <h2>AI usage <small>tokens, last <span data-usage-days>30</span> days</small></h2>
    <div data-usage-body></div>
  </section>
  <section class="privacy"><h2>How this is counted</h2>
    <p>No cookies, no tracking scripts, no third parties. A page counts as viewed when it has loaded in a browser: the page's own script sends a one-line ping back to this site, so scrapers that only download the HTML are left out.</p>
    <ul>
      <li>Kept: page address, the site that linked here (domain only), country, phone, tablet or desktop, and the visitor's network number (which internet provider or hosting company, never the address itself).</li>
      <li>Not kept: IP addresses, full browser details, or anything that follows a person across days or other sites.</li>
      <li>Visitors are estimated from a fingerprint that changes every day and is never stored, so the same person counts once per day at most.</li>
      <li>Share counts come from a one-line ping the share buttons send to this site when pressed; favorites and comments come from the site's own records.</li>
      <li>News article clicks come from the same kind of ping when a link in a weekly News post is pressed. Only the article's address is kept, without its query string, so gift-link codes are never stored.</li>
      <li>Your own visits are left out while you are logged in as an admin: the site remembers your anonymous daily code, nothing more, and drops matching visits from these numbers (including ones counted before you logged in that day).</li>
      <li>The AI usage table counts tokens only (how much work Claude and Cloudflare Workers AI did for captions, rewrites and tags), never the memes' text or anything about visitors.</li>
      <li>Known bots are skipped. Visits from hosting and cloud networks (AWS, Google Cloud, Alibaba, DigitalOcean and the like) are treated as automated and left out of every number here; the note above the numbers says how many were dropped. Apple Private Relay and Cloudflare WARP users still count.</li>
      <li>Numbers from before the browser ping started (early December 2026) were counted when the server sent the page and can't be filtered this way, so they include more bots.</li>
    </ul>
  </section>
</div>`;
  return layout(env, { title: 'Site stats', path: '/admin/stats', noindex: true, page: 'stats', body });
}

export function duplicatesPage(env) {
  const body = `${adminTabs('duplicates')}
<h1 class="page-title">Duplicates</h1>
<div class="dupes" data-dupes>
  <p class="lede">New files are checked against every meme on the site before Claude sees them, so a copy never costs a caption. An identical file is skipped on its own. A file whose picture looks almost the same as an existing meme (a resized or re-saved copy, or the same template with different words) waits here for you.</p>
  <p class="empty" data-dupes-msg>Log in as an admin to see duplicates.</p>
  <p class="stats-note" data-dupes-note hidden></p>
  <h2 data-dupes-review-title hidden>Waiting for your decision</h2>
  <ol class="dupe-list" data-dupes-review></ol>
  <details class="dupe-skipped" data-dupes-skipped-box hidden>
    <summary>Identical files skipped automatically</summary>
    <ol class="dupe-list" data-dupes-skipped></ol>
  </details>
</div>`;
  return layout(env, { title: 'Duplicates', path: '/admin/duplicates', noindex: true, page: 'duplicates', body });
}

/** Search results. `words` is empty when nothing searchable was typed. */
export function searchPage(env, { text, typed = false, words, posts, topics, popular }) {
  const found = posts.length;
  const capped = found >= SEARCH_LIMIT;
  let body;
  if (!words.length) {
    body = `<h1 class="page-title">Search</h1>
<p class="lede">${typed ? 'Use words of two letters or more.' : 'Type a few words from a meme, a show, a toy or a year.'} Or start from a topic.</p>
${tagLinks(popular, { allTopics: true })}`;
  } else if (!found) {
    body = `<h1 class="page-title">No memes found for “${e(text)}”</h1>
<p class="lede">Check the spelling, try fewer or more general words, or pick a topic.</p>
${tagLinks(topics.length ? topics : popular, { allTopics: true, label: topics.length ? 'Matching topics' : 'Browse by topic' })}`;
  } else {
    body = `<h1 class="page-title">${capped ? `${found} or more memes` : `${found} ${found === 1 ? 'meme' : 'memes'}`} for “${e(text)}”</h1>
${capped ? `<p class="lede">Showing the first ${found}. Add a word to narrow it down.</p>` : ''}
${topics.length ? tagLinks(topics, { label: 'Matching topics', lead: 'Topics' }) : ''}
${mosaic({ posts, next: null, emptyText: '' })}`;
  }
  return layout(env, { title: text ? `Search: ${text}` : 'Search', path: '/search', noindex: true, page: 'search', searchValue: text, body });
}

export function alertsPage(env) {
  const body = `${adminTabs('alerts')}
<h1 class="page-title">Alerts</h1>
<div class="alerts" data-alerts>
  <p class="lede">Problems that would otherwise go unnoticed, each with what usually causes it and what to do. This list is worked out from the site's own records every time you open it. Nothing is emailed; the count on the Admin badge tells you when to look.</p>
  <p class="empty" data-alerts-msg>Log in as an admin to see alerts.</p>
  <div class="alerts-bar" data-alerts-bar hidden>
    <span data-alerts-summary></span>
    <button type="button" class="button-quiet" data-alerts-refresh>Check again</button>
  </div>
  <ol class="alert-list" data-alerts-list></ol>
</div>`;
  return layout(env, { title: 'Alerts', path: '/admin/alerts', noindex: true, page: 'alerts', body });
}

/** Kinds of source as the Edit dialog and the Sources page name them. */
export const KIND_LABEL = {
  webcomic: 'Webcomic',
  artist: 'Artist',
  author: 'Author',
  historical: 'Historical figure (quote)',
  publication: 'Publication or show',
  other: 'Other'
};

/** The credit line under a meme's description, or nothing when it has no known source. */
export function sourceCredit(source) {
  const c = creditFor(source);
  if (!c) return '';
  const arrow = '<svg class="ext" aria-hidden="true" viewBox="0 0 12 12" width="11" height="11"><path d="M4 2h6v6M10 2 3 9" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>';
  const link = (text, label) => `<a href="${e(c.url)}" rel="noopener" target="_blank">${e(text)}${arrow}<span class="visually-hidden"> (${e(label)}, opens in a new tab)</span></a>`;
  let line;
  if (c.historical) line = c.url ? `${link(c.who, 'Wikipedia article')} on Wikipedia` : e(c.who);
  else if (c.url) line = `${e(c.who)} <span aria-hidden="true">·</span> ${link(c.linkText, `${c.who === c.linkText ? 'their' : `${c.who}'s`} site`)}`;
  else line = e(c.who);
  return `<p class="post-credit"><span class="credit-verb">${e(c.verb)}</span> ${line}</p>`;
}

export function sourcesPage(env) {
  const body = `${adminTabs('sources')}
<h1 class="page-title">Sources</h1>
<div class="sources" data-sources>
  <p class="lede">When a meme's image names its maker (a signature, a watermark, a web address, a quote credited to someone), Claude looks up their own site and the meme page credits them. Sources already in the list below are credited on their own; a new source waits here until you apply it. Applying one credits every meme waiting with the same name. Claude never guesses a maker from drawing style.</p>
  <p class="empty" data-sources-msg>Log in as an admin to review sources.</p>
  <div class="rewrite-bar" data-sources-bar hidden>
    <span data-sources-counts></span>
    <button type="button" class="button" data-sources-scan>Find sources in 10 more memes</button>
    <button type="button" class="button-quiet" data-sources-resolve hidden>Look up waiting names now</button>
    <button type="button" class="button-quiet" data-sources-retry hidden>Retry failed</button>
    <button type="button" class="button-quiet" data-sources-recheck>Re-check credits under current rules</button>
  </div>
  <details class="rewrite-failures" data-sources-failures hidden><summary>Why some lookups failed</summary><ul></ul></details>
  <details class="rewrite-failures" data-sources-ruled-out hidden><summary>Names ruled out (not looked up again)</summary><p class="stats-note">A name turned down once is turned down for every later meme without another web search. Use "Look up again" if that was wrong.</p><ul></ul></details>
  <form data-sources-form hidden>
    <ol class="rewrite-list" data-sources-list></ol>
    <div class="form-row rewrite-actions">
      <button type="submit" class="button">Apply checked</button>
      <button type="button" class="button-quiet" data-sources-skip>No source for unchecked</button>
    </div>
  </form>
  <section class="source-registry" data-sources-registry hidden>
    <h2>Known sources <small data-sources-registry-count></small></h2>
    <p class="stats-note">Memes from these are credited without review. Links are re-checked daily; a link that fails twice is hidden (the name still shows) until you fix it here.</p>
    <ol class="registry-list" data-sources-registry-list></ol>
  </section>
</div>`;
  return layout(env, { title: 'Sources', path: '/admin/sources', noindex: true, page: 'sources', body });
}

export function rewritesPage(env) {
  const body = `${adminTabs('rewrites')}
<h1 class="page-title">Voice rewrites</h1>
<div class="rewrites" data-rewrites>
  <p class="lede">Claude proposes a new title and description for each meme in the site voice (<code>src/voice.js</code>). Nothing changes on the site until you apply it. Alt text is left alone, and memes you've edited by hand are skipped unless you choose to re-review them; even then your text stays until you apply a proposal.</p>
  <p class="empty" data-rewrites-msg>Log in as an admin to review rewrites.</p>
  <div class="rewrite-bar" data-rewrites-bar hidden>
    <span data-rewrites-counts></span>
    <button type="button" class="button" data-rewrites-generate>Propose 5 more</button>
    <button type="button" class="button-quiet" data-rewrites-retry hidden>Retry failed</button>
    <button type="button" class="button-quiet" data-rewrites-manual hidden>Re-review hand-edited</button>
    <button type="button" class="button-quiet" data-rewrites-repeats hidden title="Memes whose text leans on motifs the voice now rations (the voice's worn-out list), including ones already rewritten">Freshen repetitive</button>
  </div>
  <details class="rewrite-failures" data-rewrites-failures hidden><summary>Why some failed</summary><ul></ul></details>
  <form data-rewrites-form hidden>
    <ol class="rewrite-list" data-rewrites-list></ol>
    <div class="form-row rewrite-actions">
      <button type="submit" class="button">Apply checked</button>
      <button type="button" class="button-quiet" data-rewrites-skip>Skip unchecked</button>
    </div>
  </form>
</div>`;
  return layout(env, { title: 'Voice rewrites', path: '/admin/rewrites', noindex: true, page: 'rewrites', body });
}

/**
 * What a visitor gets at /admin/... without an admin session: no tabs, no tools, nothing about the page.
 * An admin whose page cookie lapsed lands here too; site.js reloads the page once /me confirms them.
 */
export function adminGatePage(env) {
  const body = `<div class="notfound" data-admin-gate>
  <h1 class="page-title">Staff only</h1>
  <p data-admin-gate-note>Log in with an admin account to continue.</p>
  <p><a class="button" href="/">Back to the memes</a></p>
</div>`;
  return layout(env, { title: 'Staff only', path: '/admin', noindex: true, page: 'admin-gate', body });
}

export function notFoundPage(env) {
  const body = `<div class="notfound">
  <h1 class="page-title">This page has gone the way of Blockbuster</h1>
  <p>The link may be old, or the meme was taken down.</p>
  <p><a class="button" href="/">Back to the memes</a></p>
</div>`;
  return layout(env, { title: 'Page not found', path: '/404', noindex: true, page: 'notfound', body });
}

/* ---- News: weekly roundups of saved articles (src/lib/news.js) ------------ */

const NEWS_TZ = 'America/New_York';
const newsDay = (iso, opts) => new Date(iso).toLocaleDateString('en-US', { timeZone: NEWS_TZ, ...opts });

/** "Nov 20–27, 2026" or "Nov 27 – Dec 4, 2026": the days a week covers, in Eastern time. */
export function newsRange(post) {
  const start = new Date(post.week_start);
  // week_end is exclusive (Friday morning); the post covers through that Friday.
  const end = new Date(post.week_end);
  const sameMonth = newsDay(start, { month: 'short', year: 'numeric' }) === newsDay(end, { month: 'short', year: 'numeric' });
  const first = newsDay(start, { month: 'short', day: 'numeric' });
  const last = sameMonth ? newsDay(end, { day: 'numeric' }) : newsDay(end, { month: 'short', day: 'numeric' });
  return `${first}${sameMonth ? '–' : ' – '}${last}, ${newsDay(end, { year: 'numeric' })}`;
}

const NEWS_FEED = { title: 'Xennial Memes News', href: '/news/feed.xml' };

function shortDate(ymd) {
  const d = new Date(`${ymd}T12:00:00Z`);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

const thumbSrc = (slug, id) => `/news/thumb/${e(slug)}/${e(id)}.webp`;

/** A horizontal strip of article thumbnails. On a post each one jumps to its article; on the listing the strip links to the week. */
function newsGallery(slug, items, { listing = false } = {}) {
  const shown = items.filter((i) => i.thumb);
  if (!shown.length) return '';
  const tile = (i) => {
    const img = `<img src="${thumbSrc(slug, i.thumb)}" alt="" width="480" height="270" loading="lazy" decoding="async">`;
    if (listing) return `<li>${img}</li>`;
    return `<li><a href="#save-${i.index + 1}">${img}<span class="news-tile-source">${e(i.source || 'Article')}</span><span class="news-tile-title">${e(i.title)}</span></a></li>`;
  };
  const list = `<ul class="news-gallery${listing ? ' news-gallery-strip' : ''}"${listing ? '' : ' aria-label="This week’s articles"'}>${shown.map(tile).join('')}</ul>`;
  return listing ? `<a class="news-strip-link" href="/news/${e(slug)}" tabindex="-1" aria-hidden="true">${list}</a>` : list;
}

function newsItem(item, index) {
  const meta = [item.source, item.author, item.published ? shortDate(item.published) : ''].filter(Boolean).map(e).join(' <span aria-hidden="true">·</span> ');
  return `<li class="news-item" id="save-${index + 1}">
  <h3><a href="${e(item.url)}" rel="noopener">${e(item.title)}</a></h3>
  ${meta ? `<p class="news-source">${meta}</p>` : ''}
  <p>${e(item.summary)}</p>
</li>`;
}

/* ---- Bluesky: the owner's recent posts beside the News listing (src/lib/bluesky.js) ---- */

const fmtCount = (n) => Number(n || 0).toLocaleString('en-US');

/** "4m", "3h", or "Dec 5" (with the year once it isn't this year), in Eastern time. */
export function bskyWhen(iso, now = Date.now()) {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '';
  const mins = Math.max(0, Math.floor((now - t) / 60000));
  if (mins < 60) return `${Math.max(1, mins)}m`;
  if (mins < 24 * 60) return `${Math.floor(mins / 60)}h`;
  const sameYear = newsDay(iso, { year: 'numeric' }) === newsDay(new Date(now).toISOString(), { year: 'numeric' });
  return newsDay(iso, sameYear ? { month: 'short', day: 'numeric' } : { month: 'short', day: 'numeric', year: 'numeric' });
}

const runsHtml = (runs = []) => runs.map((r) => (r.href ? `<a href="${e(r.href)}" rel="noopener">${e(r.text)}</a>` : e(r.text))).join('');

const ICONS = {
  replies: '<path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z"/>',
  reposts: '<path d="M17 2l4 4-4 4"/><path d="M3 11V9a3 3 0 0 1 3-3h15"/><path d="M7 22l-4-4 4-4"/><path d="M21 13v2a3 3 0 0 1-3 3H3"/>',
  likes: '<path d="M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.7l-1-1.1a5.5 5.5 0 0 0-7.8 7.8L12 21l8.8-8.6a5.5 5.5 0 0 0 0-7.8z"/>'
};
const stat = (kind, n) =>
  `<span class="bsky-stat"><svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ICONS[kind]}</svg>${fmtCount(n)}<span class="visually-hidden"> ${n === 1 ? kind.slice(0, -1) : kind}</span></span>`;

/** A post's pictures (up to four) or a video's poster, served from this site. Each opens the post on Bluesky. */
function bskyPictures(p, m, pics) {
  const one = pics.length === 1;
  const video = m.kind === 'video';
  const img = (i) => {
    const size = i.width && i.height ? ` width="${Math.round(i.width)}" height="${Math.round(i.height)}"` : ' width="640" height="360"';
    const alt = i.alt || (video ? 'Video' : 'Picture with no description');
    return `<img src="/news/bluesky/img/${e(i.id)}.webp" alt="${e(alt)}"${size} loading="lazy" decoding="async">`;
  };
  const more = m.count > pics.length ? `<span class="bsky-pics-more">+${m.count - pics.length} more on Bluesky</span>` : '';
  // The pictures' alt text names the link, so it is kept; this only says where it goes.
  const where = `<span class="visually-hidden">${video ? ' (play on Bluesky)' : ' (open on Bluesky)'}</span>`;
  return `<a class="bsky-pics${one ? ' bsky-pics-one' : ''}${video ? ' bsky-pics-video' : ''}" href="${e(p.url)}" rel="noopener">${pics.map(img).join('')}${video ? '<span class="bsky-play" aria-hidden="true"></span>' : ''}${more}${where}</a>`;
}

function bskyPost(p, { name, handle, now }) {
  const q = p.quote
    ? `<a class="bsky-embed" href="${e(p.quote.url)}" rel="noopener"><span class="bsky-embed-who"><strong>${e(p.quote.name)}</strong> @${e(p.quote.handle)}</span>${p.quote.text ? `<span class="bsky-embed-text">${e(p.quote.text)}</span>` : ''}</a>`
    : '';
  const m = p.media;
  const pics = m?.images || [];
  const media =
    pics.length
      ? bskyPictures(p, m, pics)
      : m?.kind === 'link'
      ? `<a class="bsky-embed" href="${e(m.url)}" rel="noopener"><strong class="bsky-embed-title">${e(m.title)}</strong>${m.description ? `<span class="bsky-embed-text">${e(m.description)}</span>` : ''}<span class="bsky-embed-domain">${e(m.domain)}</span></a>`
      : m?.kind === 'images' || m?.kind === 'video'
        ? `<a class="bsky-media-note" href="${e(p.url)}" rel="noopener">${m.kind === 'video' ? 'Video' : m.count === 1 ? '1 picture' : `${m.count} pictures`} on Bluesky</a>`
        : '';
  return `<li class="bsky-post">
  <p class="bsky-who"><strong>${e(name)}</strong> <span>@${e(handle)} · <time datetime="${e(p.createdAt)}">${e(bskyWhen(p.createdAt, now))}</time></span></p>
  ${p.runs?.length ? `<p class="bsky-text">${runsHtml(p.runs)}</p>` : ''}
  ${media}${q}
  <p class="bsky-stats">${stat('replies', p.replies)}${stat('reposts', p.reposts)}${stat('likes', p.likes)}<a href="${e(p.url)}" rel="noopener">View on Bluesky</a></p>
</li>`;
}

/** The sidebar: profile card with a follow link, then the latest posts. Empty when there is nothing to show. */
export function blueskySide(bsky, { now = Date.now() } = {}) {
  const pr = bsky?.profile;
  if (!pr?.handle) return '';
  const url = profileUrl(pr.handle);
  const avatar = pr.avatarId
    ? `<img class="bsky-avatar" src="/news/bluesky/${e(pr.avatarId)}.webp" alt="" width="64" height="64" loading="lazy" decoding="async">`
    : '';
  const posts = bsky.posts || [];
  return `<aside class="bsky" aria-labelledby="bsky-title">
  <section class="bsky-card">
    <h2 id="bsky-title" class="bsky-bar">On Bluesky</h2>
    <div class="bsky-profile">
      <div class="bsky-id">${avatar}<p><strong>${e(pr.name)}</strong><span>@${e(pr.handle)}</span></p></div>
      ${pr.bio ? `<p class="bsky-bio">${e(pr.bio)}</p>` : ''}
      <p class="bsky-counts"><strong>${fmtCount(pr.followers)}</strong> followers · <strong>${fmtCount(pr.following)}</strong> following · <strong>${fmtCount(pr.posts)}</strong> posts</p>
      <a class="button bsky-follow" href="${e(url)}" rel="noopener me"><img src="/assets/bluesky.png" alt="" width="20" height="18"> Follow on Bluesky</a>
    </div>
  </section>
  ${
    posts.length
      ? `<h3 class="bsky-recent">Recent posts</h3>
  <ol class="bsky-posts">${posts.map((p) => bskyPost(p, { name: pr.name, handle: pr.handle, now })).join('')}</ol>
  <p class="bsky-more"><a href="${e(url)}" rel="noopener">More on Bluesky →</a></p>`
      : ''
  }
</aside>`;
}

export function newsIndexPage(env, { posts, bluesky = null, now = Date.now() }) {
  const site = siteConfig(env);
  const list = posts.length
    ? `<ol class="news-list">${posts
        .map(
          (p) => `<li>
  ${newsGallery(p.slug, p.thumbs || [], { listing: true })}
  <h2><a href="/news/${e(p.slug)}">${e(p.title)}</a></h2>
  <p class="news-meta">${e(newsRange(p))} <span aria-hidden="true">·</span> ${p.item_count} ${p.item_count === 1 ? 'save' : 'saves'}</p>
  <p>${e(p.description)}</p>
</li>`
        )
        .join('')}</ol>`
    : '<p class="empty">The first weekly roundup lands on a Friday morning. Check back then.</p>';
  const side = blueskySide(bluesky, { now });
  const section = `<section class="news">
  <header class="news-head">
    <h1 class="page-title">News</h1>
    <p class="news-lede">Every Friday, a roundup of the articles and threads we saved that week: a link and a short summary of each, and a summary of the week on top. <a href="/news/feed.xml">RSS feed</a></p>
  </header>
  ${list}
</section>`;
  const body = side ? `<div class="news-page">${section}\n${side}</div>` : section;
  return layout(env, {
    title: 'News',
    description: 'A weekly roundup of the articles and threads saved that week, each with a link and a short summary, plus a summary of the week.',
    path: '/news',
    page: 'news',
    feed: NEWS_FEED,
    noindex: !posts.length,
    jsonLd: posts.length
      ? {
          '@context': 'https://schema.org',
          '@type': 'Blog',
          name: `${site.name} News`,
          url: `${site.url}/news`,
          blogPost: posts.slice(0, 20).map((p) => ({ '@type': 'BlogPosting', headline: p.title, url: `${site.url}/news/${p.slug}`, datePublished: p.published_at }))
        }
      : undefined,
    body
  });
}

export function newsPostPage(env, { post, older, newer }) {
  const site = siteConfig(env);
  const url = `${site.url}/news/${post.slug}`;
  const count = post.items.length;
  const body = `<article class="news news-post">
  <nav class="crumbs" aria-label="Breadcrumb"><a href="/news">News</a> <span aria-hidden="true">/</span> ${e(newsRange(post))}</nav>
  <h1 class="page-title">${e(post.title)}</h1>
  <p class="news-meta">Published <time datetime="${e(post.published_at)}">${e(newsDay(post.published_at, { month: 'long', day: 'numeric', year: 'numeric' }))}</time> <span aria-hidden="true">·</span> ${count} ${count === 1 ? 'save' : 'saves'}</p>
  ${newsGallery(post.slug, post.items.map((item, index) => ({ ...item, index })))}
  <section class="news-summary" aria-labelledby="week-summary">
    <h2 id="week-summary">The week in brief</h2>
    ${post.summary.map((p) => `<p>${e(p)}</p>`).join('\n    ')}
  </section>
  <section aria-labelledby="week-saves">
    <h2 id="week-saves">What got saved</h2>
    <ol class="news-items">${post.items.map((item, i) => newsItem(item, i)).join('')}</ol>
  </section>
  <p class="news-note">Summaries are ours; follow the links for the full stories. Gift links may expire.</p>
  <nav class="post-nav news-nav" aria-label="More weeks">
    ${newer ? `<a href="/news/${e(newer.slug)}" class="news-newer">← Newer: ${e(newer.title)}</a>` : '<span></span>'}
    ${older ? `<a href="/news/${e(older.slug)}" class="news-older">Older: ${e(older.title)} →</a>` : '<a href="/news">All weeks</a>'}
  </nav>
</article>`;
  return layout(env, {
    title: post.title,
    description: post.description,
    path: `/news/${post.slug}`,
    page: 'news-post',
    ogType: 'article',
    published: post.published_at,
    feed: NEWS_FEED,
    jsonLd: {
      '@context': 'https://schema.org',
      '@graph': [
        {
          '@type': 'BlogPosting',
          headline: post.title,
          description: post.description,
          url,
          mainEntityOfPage: url,
          datePublished: post.published_at,
          dateModified: post.updated_at || post.published_at,
          author: { '@type': 'Organization', name: site.name, url: `${site.url}/` },
          publisher: { '@type': 'Organization', name: site.name, url: `${site.url}/` },
          isPartOf: { '@type': 'Blog', name: `${site.name} News`, url: `${site.url}/news` },
          citation: post.items.map((i) => ({ '@type': 'CreativeWork', name: i.title, url: i.url, ...(i.source ? { publisher: { '@type': 'Organization', name: i.source } } : {}) }))
        },
        {
          '@type': 'BreadcrumbList',
          itemListElement: [
            { '@type': 'ListItem', position: 1, name: 'News', item: `${site.url}/news` },
            { '@type': 'ListItem', position: 2, name: post.title, item: url }
          ]
        }
      ]
    },
    body
  });
}

export function newsRssXml(env, posts) {
  const site = siteConfig(env);
  const items = posts
    .map((p) => {
      const html = `${p.summary.map((x) => `<p>${e(x)}</p>`).join('')}<ul>${p.items
        .map((i) => `<li><a href="${e(i.url)}">${e(i.title)}</a>${i.source ? ` (${e(i.source)})` : ''}: ${e(i.summary)}</li>`)
        .join('')}</ul>`;
      return `<item>
  <title>${xml(p.title)}</title>
  <link>${site.url}/news/${xml(p.slug)}</link>
  <guid isPermaLink="true">${site.url}/news/${xml(p.slug)}</guid>
  <pubDate>${new Date(p.published_at).toUTCString()}</pubDate>
  <description>${xml(html)}</description>
</item>`;
    })
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
<channel>
<title>${xml(`${site.name} News`)}</title>
<link>${site.url}/news</link>
<atom:link href="${site.url}/news/feed.xml" rel="self" type="application/rss+xml"/>
<description>A weekly roundup of saved articles and threads, summarized.</description>
${items}
</channel>
</rss>`;
}

/* ---- feeds --------------------------------------------------------------- */

const xml = (s) => e(s);

export function sitemapXml(env, rows, tags, { about = null, news = [] } = {}) {
  const site = siteConfig(env);
  const urls = [
    `<url><loc>${site.url}/</loc><changefreq>hourly</changefreq></url>`,
    `<url><loc>${site.url}/tags</loc><changefreq>daily</changefreq></url>`,
    ...(env.LISTINGS_ON ? [`<url><loc>${site.url}/listings</loc><changefreq>daily</changefreq></url>`] : []),
    ...(news.length ? [`<url><loc>${site.url}/news</loc><lastmod>${xml(String(news[0].updated_at || news[0].published_at).slice(0, 10))}</lastmod></url>`] : []),
    ...news.map((n) => `<url><loc>${site.url}/news/${xml(n.slug)}</loc><lastmod>${xml(String(n.updated_at || n.published_at).slice(0, 10))}</lastmod></url>`),
    ...(about ? [`<url><loc>${site.url}/about</loc><lastmod>${xml(String(about.updated_at).slice(0, 10))}</lastmod></url>`] : []),
    ...tags.map((t) => `<url><loc>${site.url}/tag/${xml(encodeURIComponent(t.tag))}</loc></url>`),
    ...rows.map(
      (r) =>
        `<url><loc>${site.url}/p/${xml(r.slug)}</loc><lastmod>${xml(String(r.created_at).slice(0, 10))}</lastmod><image:image><image:loc>${site.url}/i/${xml(r.image_key)}</image:loc></image:image></url>`
    )
  ];
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">
${urls.join('\n')}
</urlset>`;
}

export function robotsTxt(env) {
  const site = siteConfig(env);
  return `User-agent: *
Disallow: /api/
Disallow: /favorites
Disallow: /search
Disallow: /admin/
Sitemap: ${site.url}/sitemap.xml
`;
}

export function rssXml(env, posts) {
  const site = siteConfig(env);
  const items = posts
    .map(
      (p) => `<item>
  <title>${xml(p.title)}</title>
  <link>${site.url}/p/${xml(p.slug)}</link>
  <guid isPermaLink="true">${site.url}/p/${xml(p.slug)}</guid>
  <pubDate>${new Date(p.created_at).toUTCString()}</pubDate>
  <description>${xml(`<p><img src="${site.url}${imageUrl(p)}" alt="${e(p.alt_text)}"></p><p>${e(p.description)}</p>`)}</description>
  <enclosure url="${site.url}${xml(imageUrl(p))}" type="${xml(p.mime_type)}" length="0"/>
</item>`
    )
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
<channel>
<title>${xml(site.name)}</title>
<link>${site.url}/</link>
<description>${xml(site.tagline)}</description>
${items}
</channel>
</rss>`;
}

/* ---- The Listings: the daily crossword ------------------------------------
   The page is a shell: /assets/listings.js asks the API for the grid for the
   player's own date, so the page itself carries no answers and can be cached. */

const KEYBOARD_ROWS = ['QWERTYUIOP', 'ASDFGHJKL', 'ZXCVBNM'];

export function listingsPage(env) {
  const hint = (name, step, label, short, help, dashed = false) =>
    `<button type="button" class="hint${dashed ? ' hint-last' : ''}" data-hint="${name}" aria-label="${label}: ${help}"><span class="hint-label"><span class="hint-long">${step}. ${label}</span><span class="hint-short" aria-hidden="true">${short}</span></span><span class="hint-help">${help}</span></button>`;
  const body = `<div class="listings" data-listings>
  <header class="listings-head">
    <div>
      <p class="kicker" data-listings-date>The Listings</p>
      <h1 class="listings-title" data-listings-title>The Listings</h1>
      <p class="listings-dek">${e(LISTINGS_TAGLINE)} Same grid for everyone, new at midnight Eastern.</p>
    </div>
    <div class="listings-clock" data-listings-clock hidden>
      <span class="listings-time" data-listings-time aria-live="off">0:00</span>
      <button type="button" class="button-quiet" data-listings-pause aria-pressed="false">Pause</button>
    </div>
  </header>

  <p class="listings-status" role="status" data-listings-status>Loading today's grid…</p>
  <noscript><p class="listings-status">The Listings needs JavaScript to play.</p></noscript>

  <div class="listings-play" data-listings-play hidden>
    <section class="listings-board" aria-label="Puzzle">
      <div class="clue-bar" data-clue-bar><span class="clue-bar-num" data-clue-bar-num></span><span class="clue-bar-text" data-clue-bar-text></span></div>
      <div class="grid-wrap">
        <div class="grid" role="grid" tabindex="0" data-grid aria-describedby="grid-help"></div>
        <div class="grid-paused" data-grid-paused hidden><p>Commercial break.</p><button type="button" class="button" data-listings-resume>Back to the show</button></div>
      </div>
      <p class="visually-hidden" id="grid-help">Type letters to fill the grid. Arrow keys move, space switches between across and down, Tab goes to the next clue.</p>
      <p class="visually-hidden" aria-live="polite" data-listings-announce></p>
      <div class="hints" data-hints>
        <p class="hints-head">Stuck on <span data-hints-for>this one</span>?</p>
        <div class="hint-grid">
          ${hint('straight', 1, 'Straight clue', 'Straight', 'Swap in a plain clue')}
          ${hint('tracking', 2, 'Adjust the tracking', 'Tracking', 'Check this word')}
          ${hint('rewind', 3, 'Rewind a letter', 'Rewind', 'Reveal this square')}
          ${hint('eject', 4, 'Eject', 'Eject', 'Reveal the word', true)}
        </div>
        <p class="hints-used" data-hints-used>Hints show up in your share text, and that's the whole penalty.</p>
      </div>
      <div class="keyboard" data-keyboard aria-label="Keyboard">
        ${KEYBOARD_ROWS.map(
          (row, i) =>
            `<div class="keyboard-row">${[...row].map((ch) => `<button type="button" data-key="${ch}">${ch}</button>`).join('')}${i === 2 ? '<button type="button" class="key-wide" data-key="Backspace" aria-label="Delete">⌫</button>' : ''}</div>`
        ).join('')}
      </div>
    </section>

    <section class="listings-clues" aria-label="Clues">
      <div class="clue-list"><h2>Across</h2><ol data-clues="A"></ol></div>
      <div class="clue-list"><h2>Down</h2><ol data-clues="D"></ol></div>
      <p class="listings-links"><button type="button" class="link-button" data-listings-giveup>Reveal the whole grid</button></p>
    </section>
  </div>

  <section class="listings-end" data-listings-end hidden aria-labelledby="listings-end-title">
    <h2 class="listings-end-title" id="listings-end-title" tabindex="-1" data-end-title>Solved.</h2>
    <div class="end-summary">
      <div class="mini-grid" role="img" data-end-grid></div>
      <div class="end-stats">
        <span class="end-time" data-end-time></span>
        <span class="end-hints" data-end-hints></span>
      </div>
    </div>
    <div class="end-save" data-end-save hidden>
      <p class="end-save-title">This win isn't saved yet.</p>
      <p>Log in to keep it. Members get a streak that follows them to every device, plus the back catalog of past grids.</p>
      <button type="button" class="end-save-button" data-end-login>Log in to save this win</button>
    </div>
    <div class="end-streak" data-end-streak hidden>
      <div class="end-streak-head"><p class="end-streak-title" data-streak-title></p><span>Saved</span></div>
      <div class="week" role="img" data-week></div>
      <p data-streak-totals></p>
    </div>
    <div class="end-share">
      <pre data-share-text></pre>
      <div class="end-share-buttons"><button type="button" class="button" data-share-copy>Copy</button><button type="button" class="button-quiet" data-share-native hidden>Share</button></div>
    </div>
    <section class="bonus" id="bonus" data-bonus hidden aria-labelledby="bonus-title">
      <h3 id="bonus-title" data-bonus-title>Bonus</h3>
      <p class="bonus-intro" data-bonus-intro></p>
      <div class="bonus-play">
        <div class="bonus-grid" data-bonus-grid></div>
        <div class="bonus-clues">
          <h4>Across</h4><ol data-bonus-clues="A"></ol>
          <h4>Down</h4><ol data-bonus-clues="D"></ol>
        </div>
      </div>
      <div class="bonus-actions"><button type="button" class="button" data-bonus-check>Check it</button><button type="button" class="link-button" data-bonus-giveup>Show me the answers</button></div>
      <p class="bonus-status" role="status" data-bonus-status></p>
    </section>
    <div class="lineup" data-lineup hidden>
      <h3>Tonight's lineup</h3>
      <ul data-lineup-list></ul>
    </div>
    <p class="end-next">Next grid at midnight Eastern.</p>
  </section>
</div>`;
  return layout(env, {
    title: 'The Listings: a daily Xennial crossword',
    description: 'A 5×5 crossword every day, built from our vocabulary and clued in the Xennial voice. Same grid for everyone.',
    path: '/listings',
    page: 'listings',
    // Off the air, the page stays up for admins to try grids, but out of search.
    noindex: !env.LISTINGS_ON,
    body,
    scripts: ['/assets/listings.js']
  });
}

/* The Listings review page: the on/off switch, the next two weeks, and the
   grids waiting for review. /assets/listings-admin.js fills it in. */
export function listingsAdminPage(env) {
  const body = `${adminTabs('listings-admin')}
<div class="ladmin" data-ladmin>
  <h1 class="page-title">The Listings</h1>
  <p class="empty" data-ladmin-msg>Log in as an admin to review grids.</p>
  <div class="ladmin-body" data-ladmin-body hidden>
    <section class="ladmin-switch" aria-labelledby="ladmin-switch-title">
      <div>
        <h2 id="ladmin-switch-title">On the air</h2>
        <p data-switch-note></p>
      </div>
      <button type="button" class="switch" role="switch" aria-checked="false" aria-labelledby="ladmin-switch-title" data-switch>
        <span class="switch-track" aria-hidden="true"><span class="switch-thumb"></span></span>
        <span class="switch-label" data-switch-label>Off</span>
      </button>
    </section>
    <p class="ladmin-flash" role="status" data-ladmin-flash hidden></p>

    <section aria-labelledby="ladmin-week-title">
      <h2 id="ladmin-week-title">The next two weeks <small>(days change at midnight Eastern)</small></h2>
      <p class="stats-note" data-spares></p>
      <ol class="ladmin-days" data-days></ol>
    </section>

    <section aria-labelledby="ladmin-review-title">
      <h2 id="ladmin-review-title">Waiting for review <span class="tab-count" data-proposed-count></span></h2>
      <p class="lede">Fix any clue in place, then approve the grid for a date or as a spare. Spares fill any day that has no grid.</p>
      <div class="ladmin-draft">
        <label>Draft <select data-draft-count><option>1</option><option selected>3</option><option>5</option><option>10</option></select> new grids</label>
        <label>for <select data-draft-special><option value="">any day</option></select></label>
        <button type="button" class="button" data-draft>Draft</button>
        <p class="ladmin-draft-note">Your browser fills each grid from the word lists, then Claude writes its clues: about 20 seconds a grid. Keep this page open until it's done. (Or use <code>node scripts/listings.js draft</code>.)</p>
        <p class="ladmin-draft-progress" role="status" data-draft-progress></p>
      </div>
      <p class="empty" data-proposed-empty hidden>Nothing waiting. Draft a new batch when the spares run low.</p>
      <ol class="ladmin-list" data-proposed></ol>
    </section>

    <section aria-labelledby="ladmin-approved-title">
      <h2 id="ladmin-approved-title">Scheduled and spare</h2>
      <p class="empty" data-approved-empty hidden>No approved grids yet.</p>
      <ol class="ladmin-list" data-approved></ol>
    </section>
  </div>
</div>`;
  return layout(env, { title: 'The Listings', path: '/admin/listings', noindex: true, page: 'listings-admin', body, scripts: ['/assets/listings-admin.js'] });
}
