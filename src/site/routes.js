/**
 * Page routes. Kept separate from worker.js (which wires up engine9 core) so
 * tests can run them against a plain SQLite database.
 */
import * as data from '../lib/db.js';
import * as tagsDb from '../lib/tags.js';
import { HIDDEN_PREFIX, VARIANT_WIDTHS, imagesAreSplit, makeShareCard, makeVariant, variantKey } from '../lib/media.js';
import { withSecurityHeaders } from '../lib/security.js';
import { adminCookieToken } from '../lib/adminCookie.js';
import { matchingTopics, parseQuery, searchPosts } from '../lib/search.js';
import { adminStatus, handleSiteApi } from './api.js';
import { recordServe } from '../lib/analytics.js';
import { isSlug } from '../lib/contact.js';
import { getPage } from '../lib/pages.js';
import { isEnabled as listingsOn, getByDate as listingByDate, gameDate } from '../lib/listings/listing.js';
import { getNews, isNewsSlug, listNews, recentNews } from '../lib/news.js';
import { serveNewsThumb } from '../lib/newsThumbs.js';
import { getBluesky, serveBlueskyAvatar, serveBlueskyImage } from '../lib/bluesky.js';
import {
  adminGatePage,
  favoritesPage,
  rewritesPage,
  sourcesPage,
  statsPage,
  alertsPage,
  duplicatesPage,
  searchPage,
  homePage,
  notFoundPage,
  privacyPage,
  contactPage,
  aboutPage,
  listingsPage,
  listingsAdminPage,
  newsIndexPage,
  newsPostPage,
  newsRssXml,
  postPage,
  robotsTxt,
  rssXml,
  sitemapXml,
  tagPage,
  tagsIndexPage
} from './render.js';

const HTML = { 'content-type': 'text/html; charset=utf-8' };
// Pages are cached briefly at the edge; new memes show up within a minute.
const PAGE_CACHE = 'public, max-age=60, stale-while-revalidate=300';

function html(body, status = 200, cache = PAGE_CACHE) {
  return new Response(body, { status, headers: { ...HTML, 'cache-control': cache } });
}

// Browsers may keep an image this long. Short enough that a meme removed
// from Drive or hidden by an admin drops out of caches within a day.
const IMAGE_CACHE = 'public, max-age=86400';

/** Only published memes' images are served; see src/lib/media.js for how R2 alone decides. */
async function isServable(env, key) {
  if (!key || key.includes('..') || key.startsWith(HIDDEN_PREFIX)) return false;
  // Hidden and removed memes' images are moved under hidden/, so R2 alone decides and no
  // database rows are read. Until that one-time move has run, check D1.
  return (await imagesAreSplit(env)) || (await data.imageIsPublished(env.DB, key));
}

/** An R2 object as a response, honouring conditional and range requests. */
function respondWith(object, request) {
  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set('etag', object.httpEtag);
  headers.set('cache-control', IMAGE_CACHE);
  headers.set('x-content-type-options', 'nosniff');
  // R2 returns an object without a body when the conditional request matched.
  if (!('body' in object) || !object.body) return new Response(null, { status: 304, headers });
  return new Response(object.body, { headers });
}

async function serveImage(env, key, request) {
  if (!(await isServable(env, key))) return null;
  const object = await env.MEDIA.get(key, { onlyIf: request.headers, range: request.headers });
  return object ? respondWith(object, request) : null;
}

/**
 * /v/<width>/<image key>: a WebP copy of a meme, made from the original the first time it is asked
 * for and kept in R2 (it moves under hidden/ with the meme, see imageKeys). Without the Images
 * binding, for animated GIFs, or if resizing fails, the original is sent instead.
 */
async function serveVariant(env, width, key, request) {
  if (!VARIANT_WIDTHS.includes(width) || key.includes('/')) return null;
  if (!(await isServable(env, key))) return null;
  const stored = await env.MEDIA.get(variantKey(key, width), { onlyIf: request.headers, range: request.headers });
  if (stored) return respondWith(stored, request);
  const original = await env.MEDIA.get(key);
  if (!original) return null;
  const instead = () => new Response(null, { status: 302, headers: { location: `/i/${key}`, 'cache-control': 'public, max-age=300' } });
  if (!env.IMAGES || /\.gif$/i.test(key)) return instead();
  try {
    const bytes = await makeVariant(env.IMAGES, original.body, width);
    await env.MEDIA.put(variantKey(key, width), bytes, { httpMetadata: { contentType: 'image/webp', cacheControl: IMAGE_CACHE } });
    return new Response(bytes, { headers: { 'content-type': 'image/webp', 'cache-control': IMAGE_CACHE, 'x-content-type-options': 'nosniff' } });
  } catch (err) {
    console.error('resized copy failed', key, width, err?.message || err);
    return instead();
  }
}

const CARD_CACHE = 'public, max-age=86400';

/**
 * The 1200x630 picture shown when a meme's link is shared. Made from the original the first time it is asked for
 * (usually by a social network's crawler), stored in R2 under og/, and served from there afterwards.
 * Without the Images binding, or if making it fails, it sends people to the original instead.
 */
async function serveShareCard(env, slug) {
  const post = await data.getPostBySlug(env.DB, slug);
  if (!post) return null; // hidden and removed memes have no card
  const key = `og/${slug}.jpg`;
  const send = (body) =>
    new Response(body, { headers: { 'content-type': 'image/jpeg', 'cache-control': CARD_CACHE, 'x-content-type-options': 'nosniff' } });
  const stored = await env.MEDIA.get(key);
  if (stored) return send(stored.body);
  const original = env.IMAGES ? await env.MEDIA.get(post.image_key) : null;
  if (original) {
    try {
      const card = await makeShareCard(env.IMAGES, original.body);
      await env.MEDIA.put(key, card, { httpMetadata: { contentType: 'image/jpeg', cacheControl: CARD_CACHE } });
      return send(card);
    } catch (err) {
      console.error('share card failed', slug, err?.message || err);
    }
  }
  return new Response(null, { status: 302, headers: { location: `/i/${post.image_key}`, 'cache-control': 'public, max-age=300' } });
}

/**
 * @returns {Promise<Response|null>} null when the request is not a site route
 * (engine9 core's /api and static assets handle the rest).
 */
export async function handleSite(request, env, deps) {
  return withSecurityHeaders(await routeSite(request, env, deps), env, request);
}

async function routeSite(request, env, deps) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method.toUpperCase();

  if (path.startsWith('/api/site/')) return handleSiteApi(request, env, deps);
  if (method !== 'GET' && method !== 'HEAD') return null;
  // Whether The Listings is on the air decides its nav link and sitemap entry (cached a minute).
  if (!path.startsWith('/i/') && !path.startsWith('/v/') && !path.startsWith('/assets/')) {
    env = { ...env, LISTINGS_ON: await listingsOn(env.DB).catch(() => false) };
  }

  // Redirect www to the bare domain so search engines see one site.
  if (url.hostname.startsWith('www.')) {
    url.hostname = url.hostname.slice(4);
    return Response.redirect(url.toString(), 301);
  }

  const db = env.DB;

  if (path.startsWith('/i/')) {
    return (await serveImage(env, decodeURIComponent(path.slice(3)), request)) || html(notFoundPage(env), 404);
  }

  const variantMatch = path.match(/^\/v\/(\d+)\/(.+)$/);
  if (variantMatch) return (await serveVariant(env, Number(variantMatch[1]), decodeURIComponent(variantMatch[2]), request)) || html(notFoundPage(env), 404);

  const cardMatch = path.match(/^\/og\/([a-z0-9-]+)\.jpg$/);
  if (cardMatch) return (await serveShareCard(env, cardMatch[1])) || html(notFoundPage(env), 404);

  if (path === '/search' || path === '/search/') {
    const { words, text } = parseQuery(url.searchParams.get('q'));
    const [posts, allTags] = await Promise.all([searchPosts(db, words), tagsDb.usedTags(db, { limit: 5000 })]);
    // Only the page is counted, never the words searched for.
    if (method === 'GET') await recordServe(env, request, 'page', '/search');
    const res = html(searchPage(env, { text, typed: !!url.searchParams.get('q')?.trim(), words, posts, topics: matchingTopics(allTags, words), popular: allTags.slice(0, 16) }), 200, 'no-store');
    res.headers.set('x-robots-tag', 'noindex, nofollow');
    return res;
  }

  if (path === '/') {
    const before = url.searchParams.get('before');
    // Today's Listings grid for the strip above the topics (first page only, and only on the air).
    const todayGrid = env.LISTINGS_ON && !before ? listingByDate(db, gameDate()).catch(() => null) : null;
    const [{ posts, next }, tags, listing] = await Promise.all([data.listPosts(db, { before }), tagsDb.usedTags(db, { limit: 16 }), todayGrid]);
    if (method === 'GET' && !before) await recordServe(env, request, 'home', '/');
    return html(homePage(env, { posts, next, tags, before, listing }));
  }

  if (path === '/tags' || path === '/tags/') {
    if (method === 'GET') await recordServe(env, request, 'topics', '/tags');
    return html(tagsIndexPage(env, { tags: await tagsDb.usedTags(db) }));
  }

  const tagMatch = path.match(/^\/tag\/([^/]+)\/?$/);
  if (tagMatch) {
    const tag = decodeURIComponent(tagMatch[1]).toLowerCase();
    // A tag that was merged into another redirects there for good.
    const target = await tagsDb.resolveAlias(db, tag);
    if (target) {
      url.pathname = `/tag/${encodeURIComponent(target)}`;
      return Response.redirect(url.toString(), 301);
    }
    const before = url.searchParams.get('before');
    const [{ posts, next }, info, related] = await Promise.all([
      data.listPosts(db, { tag, before }),
      tagsDb.getTag(db, tag),
      tagsDb.relatedTags(db, tag)
    ]);
    if (!posts.length && !before) return html(notFoundPage(env), 404);
    if (method === 'GET' && !before) await recordServe(env, request, 'tag', `/tag/${tag}`);
    return html(tagPage(env, { tag, info, posts, next, related, before }));
  }

  const postMatch = path.match(/^\/p\/([a-z0-9-]+)\/?$/);
  if (postMatch) {
    const post = await data.getPostBySlug(db, postMatch[1]);
    if (!post) return html(notFoundPage(env), 404);
    const [comments, near, tags, related] = await Promise.all([
      data.listComments(db, post.id),
      data.neighbours(db, post.id),
      tagsDb.tagDetails(db, post.tags),
      tagsDb.relatedPosts(db, post.id)
    ]);
    if (method === 'GET') await recordServe(env, request, 'post', `/p/${post.slug}`);
    return html(postPage(env, { post, tags, comments, neighbours: near, related }));
  }

  if (path === '/privacy' || path === '/privacy/') return html(privacyPage(env));
  if (path === '/about' || path === '/about/') {
    const page = await getPage(db, 'about');
    if (method === 'GET') await recordServe(env, request, 'page', '/about');
    // Admins edit and save this page, so it must never be served from a stale cache.
    return html(aboutPage(env, { page }), 200, 'no-store');
  }
  if (path === '/listings' || path === '/listings/') {
    if (method === 'GET') await recordServe(env, request, 'page', '/listings');
    return html(listingsPage(env), 200, env.LISTINGS_ON ? PAGE_CACHE : 'no-store');
  }
  if (path === '/news' || path === '/news/') {
    if (method === 'GET') await recordServe(env, request, 'news', '/news');
    const bskyFetch = deps.fetchBluesky ? { fetchImpl: deps.fetchBluesky } : {};
    const [posts, bluesky] = await Promise.all([listNews(db), getBluesky(env, bskyFetch)]);
    return html(newsIndexPage(env, { posts, bluesky }));
  }
  const bskyImageMatch = path.match(/^\/news\/bluesky\/img\/([0-9a-f]{16})\.webp$/);
  if (bskyImageMatch && (method === 'GET' || method === 'HEAD')) {
    return serveBlueskyImage(env, bskyImageMatch[1], deps.fetchBluesky ? { fetchImpl: deps.fetchBluesky } : {});
  }
  const avatarMatch = path.match(/^\/news\/bluesky\/([0-9a-f]{16})\.webp$/);
  if (avatarMatch && (method === 'GET' || method === 'HEAD')) {
    return serveBlueskyAvatar(env, avatarMatch[1], deps.fetchBluesky ? { fetchImpl: deps.fetchBluesky } : {});
  }
  if (path === '/news/feed.xml') {
    return new Response(newsRssXml(env, await recentNews(db)), {
      headers: { 'content-type': 'application/rss+xml; charset=utf-8', 'cache-control': 'public, max-age=300' }
    });
  }
  const thumbMatch = path.match(/^\/news\/thumb\/(\d{4}-\d{2}-\d{2})\/([0-9a-f]{16})\.webp$/);
  if (thumbMatch && (method === 'GET' || method === 'HEAD')) {
    return serveNewsThumb(env, request, thumbMatch[1], thumbMatch[2], deps.fetchImage ? { fetchImpl: deps.fetchImage } : {});
  }
  const newsMatch = path.match(/^\/news\/(\d{4}-\d{2}-\d{2})\/?$/);
  if (newsMatch) {
    const found = isNewsSlug(newsMatch[1]) ? await getNews(db, newsMatch[1]) : null;
    if (!found) return html(notFoundPage(env), 404);
    if (method === 'GET') await recordServe(env, request, 'news', `/news/${newsMatch[1]}`);
    return html(newsPostPage(env, found));
  }

  if (path === '/contact' || path === '/contact/') {
    const about = url.searchParams.get('post') || '';
    const page = html(contactPage(env, { about: isSlug(about) ? about : '' }), 200, 'no-store');
    page.headers.set('x-robots-tag', 'noindex, nofollow');
    return page;
  }
  if (path === '/favorites') return html(favoritesPage(env), 200, 'no-store');
  // Admin pages go only to a browser holding a current admin session in its page cookie
  // (src/lib/adminCookie.js). Everyone else gets the same bare "Staff only" page at every /admin address.
  if (path === '/admin' || path.startsWith('/admin/')) {
    const session = deps.verifySession ? deps.verifySession(adminCookieToken(request) || '') : null;
    if (!adminStatus(session, env, deps).isAdmin) {
      const gate = html(adminGatePage(env), 403, 'no-store');
      gate.headers.set('x-robots-tag', 'noindex, nofollow');
      return gate;
    }
  }
  if (path === '/admin/rewrites') return html(rewritesPage(env), 200, 'no-store');
  if (path === '/admin/sources') return html(sourcesPage(env), 200, 'no-store');
  if (path === '/admin/stats') return html(statsPage(env), 200, 'no-store');
  if (path === '/admin/alerts') return html(alertsPage(env), 200, 'no-store');
  if (path === '/admin/duplicates') return html(duplicatesPage(env), 200, 'no-store');
  if (path === '/admin/listings') return html(listingsAdminPage(env), 200, 'no-store');

  if (path === '/sitemap.xml') {
    const [rows, tags, about, news] = await Promise.all([data.allSlugs(db), tagsDb.usedTags(db, { limit: 5000 }), getPage(db, 'about'), listNews(db, { limit: 5000 })]);
    return new Response(sitemapXml(env, rows, tags, { about: about?.html ? about : null, news }), {
      headers: { 'content-type': 'application/xml; charset=utf-8', 'cache-control': 'public, max-age=600' }
    });
  }

  if (path === '/robots.txt') {
    return new Response(robotsTxt(env), { headers: { 'content-type': 'text/plain; charset=utf-8' } });
  }

  if (path === '/feed.xml') {
    const { posts } = await data.listPosts(db, { limit: 30 });
    return new Response(rssXml(env, posts), {
      headers: { 'content-type': 'application/rss+xml; charset=utf-8', 'cache-control': 'public, max-age=300' }
    });
  }

  return null;
}

export function notFound(env) {
  return html(notFoundPage(env), 404);
}
