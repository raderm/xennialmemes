/**
 * The owner's recent Bluesky posts, shown beside the News listing.
 *
 * The Worker reads Bluesky's public API (no login, no key) and keeps the
 * result in R2 for a few minutes. The page is plain server-rendered HTML:
 * no Bluesky embed script runs and visitors' browsers never contact Bluesky
 * unless they click through. The profile picture and the posts' pictures are
 * copied into R2 and served from this site, like the News thumbnails.
 *
 * Set BLUESKY_HANDLE (a wrangler var) to show it; unset, nothing is fetched.
 */
import { thumbId } from './news.js';

export const BSKY_API = 'https://public.api.bsky.app/xrpc';
export const POST_COUNT = 5;
/** How long a fetched copy is used before asking Bluesky again. */
export const FRESH_MS = 10 * 60 * 1000;
/** If Bluesky can't be reached, an older copy is shown for up to this long. */
export const STALE_MS = 7 * 24 * 60 * 60 * 1000;
const FEED_KEY = 'bluesky/feed.json';
const avatarKey = (id) => `bluesky/avatars/${id}.webp`;
const AVATAR_PX = 128;
const QUOTE_CHARS = 160;
const HANDLE = /^[a-z0-9][a-z0-9.-]{0,252}[a-z0-9]$/i;
const AVATAR_HOST = 'cdn.bsky.app';
/** Where Bluesky serves post pictures and video posters; nothing else is ever fetched. */
const IMAGE_HOSTS = new Set(['cdn.bsky.app', 'video.bsky.app']);
const imageKey = (id) => `bluesky/images/${id}.webp`;
const IMAGE_PX = 640;
const MAX_IMAGES = 4;

/** A Bluesky image address, or '' when it isn't one of Bluesky's own https hosts. */
export function bskyImage(url) {
  try {
    const u = new URL(String(url || ''));
    return u.protocol === 'https:' && IMAGE_HOSTS.has(u.hostname) ? u.href : '';
  } catch {
    return '';
  }
}

/** One picture: its source (kept server-side only), the id it is served under, alt text and shape. */
function pictureOf(src, alt, ratio) {
  const url = bskyImage(src);
  if (!url) return null;
  const w = Number(ratio?.width);
  const h = Number(ratio?.height);
  const ok = w > 0 && h > 0;
  return { src: url, id: thumbId(url), alt: clip(alt, 1000), width: ok ? w : 0, height: ok ? h : 0 };
}
const UA = 'Mozilla/5.0 (compatible; XennialMemes/1.0; +https://xennialmemes.com/news)';

export const bskyHandle = (env) => {
  const h = String(env.BLUESKY_HANDLE || '').trim().replace(/^@/, '');
  return HANDLE.test(h) ? h.toLowerCase() : '';
};

export const profileUrl = (handle) => `https://bsky.app/profile/${encodeURIComponent(handle)}`;

/** at://did/app.bsky.feed.post/<rkey> → the post's bsky.app address. */
export function postUrl(handle, uri) {
  const rkey = String(uri || '').split('/').pop();
  return /^[a-z0-9]+$/i.test(rkey) ? `${profileUrl(handle)}/post/${rkey}` : profileUrl(handle);
}

const isHttp = (u) => /^https?:\/\//i.test(String(u || ''));
const clip = (s, n) => {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t;
};

/**
 * Post text as runs of plain text and links, from Bluesky's facets (which
 * count UTF-8 bytes). Links and mentions become links; anything else is text.
 */
export function textRuns(text, facets = []) {
  const s = String(text || '');
  const bytes = new TextEncoder().encode(s);
  const dec = new TextDecoder();
  const marks = [];
  for (const f of Array.isArray(facets) ? facets : []) {
    const start = f?.index?.byteStart;
    const end = f?.index?.byteEnd;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end > bytes.length || start >= end) continue;
    const feat = (f.features || [])[0] || {};
    let href = '';
    if (feat.$type === 'app.bsky.richtext.facet#link' && isHttp(feat.uri)) href = feat.uri;
    else if (feat.$type === 'app.bsky.richtext.facet#mention' && /^did:[a-z]+:[\w.:-]+$/i.test(feat.did || '')) href = profileUrl(feat.did);
    if (href) marks.push({ start, end, href });
  }
  marks.sort((a, b) => a.start - b.start);
  const runs = [];
  let at = 0;
  for (const m of marks) {
    if (m.start < at) continue; // overlapping facets: keep the first
    if (m.start > at) runs.push({ text: dec.decode(bytes.slice(at, m.start)) });
    runs.push({ text: dec.decode(bytes.slice(m.start, m.end)), href: m.href });
    at = m.end;
  }
  if (at < bytes.length) runs.push({ text: dec.decode(bytes.slice(at)) });
  return runs;
}

function quoteOf(rec) {
  if (rec?.$type !== 'app.bsky.embed.record#viewRecord' || !rec.author?.handle) return null;
  return {
    name: rec.author.displayName || rec.author.handle,
    handle: rec.author.handle,
    text: clip(rec.value?.text, QUOTE_CHARS),
    url: postUrl(rec.author.handle, rec.uri)
  };
}

function mediaOf(m) {
  if (!m) return null;
  if (m.$type === 'app.bsky.embed.external#view' && isHttp(m.external?.uri)) {
    let domain = '';
    try {
      domain = new URL(m.external.uri).hostname.replace(/^www\./, '');
    } catch {}
    return { kind: 'link', url: m.external.uri, title: clip(m.external.title || domain, 120), description: clip(m.external.description, 160), domain };
  }
  if (m.$type === 'app.bsky.embed.images#view' && m.images?.length) {
    const images = m.images.slice(0, MAX_IMAGES).map((i) => pictureOf(i.thumb || i.fullsize, i.alt, i.aspectRatio)).filter(Boolean);
    return { kind: 'images', count: m.images.length, images };
  }
  if (m.$type === 'app.bsky.embed.video#view') {
    const poster = pictureOf(m.thumbnail, m.alt, m.aspectRatio);
    return { kind: 'video', count: 1, images: poster ? [poster] : [] };
  }
  return null;
}

/** What a post carries besides its text: a quoted post, a link card, or a note that it has pictures or a video. */
export function embedOf(embed) {
  if (!embed) return {};
  if (embed.$type === 'app.bsky.embed.record#view') return { quote: quoteOf(embed.record) };
  if (embed.$type === 'app.bsky.embed.recordWithMedia#view') return { quote: quoteOf(embed.record?.record), media: mediaOf(embed.media) };
  return { media: mediaOf(embed) };
}

/** The owner's own top-level posts, newest first: no reposts, no replies, no one else's posts. */
export function pickPosts(feed, did, handle, limit = POST_COUNT) {
  const out = [];
  for (const item of feed?.feed || []) {
    const p = item?.post;
    if (!p || item.reason || item.reply || p.record?.reply || p.author?.did !== did) continue;
    const { quote = null, media = null } = embedOf(p.embed);
    out.push({
      url: postUrl(handle, p.uri),
      createdAt: p.record?.createdAt || p.indexedAt,
      runs: textRuns(p.record?.text, p.record?.facets),
      quote,
      media,
      replies: Number(p.replyCount) || 0,
      reposts: (Number(p.repostCount) || 0) + (Number(p.quoteCount) || 0),
      likes: Number(p.likeCount) || 0
    });
    if (out.length >= limit) break;
  }
  return out;
}

export function normalizeProfile(json) {
  const avatar = String(json?.avatar || '');
  let okAvatar = false;
  try {
    const u = new URL(avatar);
    okAvatar = u.protocol === 'https:' && u.hostname === AVATAR_HOST;
  } catch {}
  return {
    did: json?.did || '',
    handle: json?.handle || '',
    name: json?.displayName || json?.handle || '',
    bio: String(json?.description || '').trim(),
    followers: Number(json?.followersCount) || 0,
    following: Number(json?.followsCount) || 0,
    posts: Number(json?.postsCount) || 0,
    avatar: okAvatar ? avatar : '',
    avatarId: okAvatar ? thumbId(avatar) : ''
  };
}

async function getJson(fetchImpl, method, params) {
  const res = await fetchImpl(`${BSKY_API}/${method}?${new URLSearchParams(params)}`, {
    headers: { accept: 'application/json', 'user-agent': UA },
    signal: AbortSignal.timeout(4000)
  });
  if (!res.ok) throw new Error(`${method}: HTTP ${res.status}`);
  return res.json();
}

/** Ask Bluesky for the profile and recent posts. Throws when it can't. */
export async function fetchBluesky(handle, { fetchImpl = fetch } = {}) {
  const [profileJson, feed] = await Promise.all([
    getJson(fetchImpl, 'app.bsky.actor.getProfile', { actor: handle }),
    // Extra room: reposts and self-thread replies are skipped.
    getJson(fetchImpl, 'app.bsky.feed.getAuthorFeed', { actor: handle, limit: '40', filter: 'posts_no_replies' })
  ]);
  const profile = normalizeProfile(profileJson);
  if (!profile.did) throw new Error('no profile');
  return { profile, posts: pickPosts(feed, profile.did, profile.handle || handle) };
}

async function readStored(env) {
  try {
    const o = await env.MEDIA?.get(FEED_KEY);
    return o ? JSON.parse(new TextDecoder().decode(await o.arrayBuffer())) : null;
  } catch {
    return null;
  }
}

/**
 * The sidebar's data, or null when it is turned off or Bluesky has been
 * unreachable for a week. Never throws: the News page renders without it.
 */
export async function getBluesky(env, { fetchImpl = fetch, now = Date.now() } = {}) {
  const handle = bskyHandle(env);
  if (!handle) return null;
  const stored = await readStored(env);
  const age = stored?.handle === handle ? now - Date.parse(stored.fetchedAt) : Infinity;
  if (age < FRESH_MS) return stored;
  try {
    const fresh = { handle, fetchedAt: new Date(now).toISOString(), ...(await fetchBluesky(handle, { fetchImpl })) };
    await env.MEDIA?.put(FEED_KEY, new TextEncoder().encode(JSON.stringify(fresh)), { httpMetadata: { contentType: 'application/json' } });
    return fresh;
  } catch (err) {
    console.log(JSON.stringify({ bluesky: 'fetch failed', error: String(err?.message || err) }));
    return age < STALE_MS ? stored : null;
  }
}

const AVATAR_FOREVER = 'public, max-age=31536000, immutable';
const PLACEHOLDER = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${AVATAR_PX} ${AVATAR_PX}"><rect width="100%" height="100%" fill="#0b2fd0"/><circle cx="64" cy="50" r="22" fill="#f2f1ec"/><path d="M24 116c6-24 22-36 40-36s34 12 40 36z" fill="#f2f1ec"/></svg>`;

function image(body, type, cache) {
  return new Response(body, { headers: { 'content-type': type, 'cache-control': cache, 'x-content-type-options': 'nosniff' } });
}

/** Fetch a Bluesky image, resize it to WebP, keep it in R2 and send it. Throws when it can't. */
async function copyImage(env, src, key, transform, fetchImpl) {
  const res = await fetchImpl(src, { headers: { 'user-agent': UA, accept: 'image/*' }, signal: AbortSignal.timeout(8000) });
  if (!res.ok || !res.body || !/^image\//i.test(res.headers.get('content-type') || '')) throw new Error(`HTTP ${res.status}`);
  const out = await env.IMAGES.input(res.body).transform(transform).output({ format: 'image/webp', quality: 82 });
  const bytes = new Uint8Array(await out.response().arrayBuffer());
  await env.MEDIA.put(key, bytes, { httpMetadata: { contentType: 'image/webp', cacheControl: AVATAR_FOREVER } });
  return image(bytes, 'image/webp', AVATAR_FOREVER);
}

/**
 * /news/bluesky/<id>.webp: the profile picture, copied once into R2 at a small
 * size. Only the picture the stored profile names is fetched, so the address
 * can't be used to pull anything else through the site.
 */
export async function serveBlueskyAvatar(env, id, { fetchImpl = fetch } = {}) {
  const have = await env.MEDIA?.get(avatarKey(id));
  if (have) return image(have.body, 'image/webp', AVATAR_FOREVER);
  const stored = await readStored(env);
  if (!stored?.profile?.avatar || stored.profile.avatarId !== id) return new Response('Not found', { status: 404 });
  const fallback = () => image(PLACEHOLDER, 'image/svg+xml', 'public, max-age=86400');
  if (!env.IMAGES || !env.MEDIA) return fallback();
  try {
    return await copyImage(env, stored.profile.avatar, avatarKey(id), { width: AVATAR_PX, height: AVATAR_PX, fit: 'cover' }, fetchImpl);
  } catch {
    return fallback();
  }
}

const PICTURE_PLACEHOLDER = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 90"><rect width="100%" height="100%" fill="#d9d6cf"/><rect x="62" y="30" width="36" height="28" rx="2" fill="#0b4fd6" opacity=".55"/></svg>';

/**
 * /news/bluesky/img/<id>.webp: a picture from one of the shown posts (or a
 * video's poster), copied once into R2 at up to 640 px wide. Only pictures the
 * stored posts name are fetched.
 */
export async function serveBlueskyImage(env, id, { fetchImpl = fetch } = {}) {
  const have = await env.MEDIA?.get(imageKey(id));
  if (have) return image(have.body, 'image/webp', AVATAR_FOREVER);
  const stored = await readStored(env);
  const pic = (stored?.posts || []).flatMap((p) => p.media?.images || []).find((i) => i.id === id);
  if (!pic || !bskyImage(pic.src)) return new Response('Not found', { status: 404 });
  const fallback = () => image(PICTURE_PLACEHOLDER, 'image/svg+xml', 'public, max-age=3600');
  if (!env.IMAGES || !env.MEDIA) return fallback();
  try {
    return await copyImage(env, pic.src, imageKey(id), { width: IMAGE_PX, fit: 'scale-down' }, fetchImpl);
  } catch {
    return fallback();
  }
}
