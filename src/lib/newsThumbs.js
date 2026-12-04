/**
 * Thumbnails for News posts: each article's lead image (from Reader), copied
 * once into R2 as a small WebP and served from this site. Visitors' browsers
 * never contact the publisher's servers, and the copy is only as big as a
 * link preview.
 *
 * Address: /news/thumb/<week>/<thumb id>.webp. The id is a hash of the image
 * URL, so the address changes whenever the image does and can be cached for
 * good. The first request fetches and resizes the image; after that R2 serves it.
 * If the publisher's image can't be fetched, a plain placeholder tile is sent
 * instead (cached for a day, so it is tried again later).
 */
import { getNews } from './news.js';

export const THUMB = { width: 480, height: 270 };
const MAX_BYTES = 15 * 1024 * 1024;
const FOREVER = 'public, max-age=31536000, immutable';
const key = (id) => `news-thumbs/${id}.webp`;

const PLACEHOLDER = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${THUMB.width} ${THUMB.height}"><rect width="100%" height="100%" fill="#d9d6cf"/><path d="M0 0H${THUMB.width}V${THUMB.height}H0Z" fill="none" stroke="#b9b5ac" stroke-width="8"/><g fill="#0b4fd6" opacity=".55"><rect x="200" y="105" width="80" height="60" rx="4"/></g><rect x="214" y="117" width="52" height="30" fill="#efede8"/></svg>`;

function placeholder() {
  return new Response(PLACEHOLDER, {
    headers: { 'content-type': 'image/svg+xml', 'cache-control': 'public, max-age=86400', 'x-content-type-options': 'nosniff' }
  });
}

function webp(body) {
  return new Response(body, { headers: { 'content-type': 'image/webp', 'cache-control': FOREVER, 'x-content-type-options': 'nosniff' } });
}

/** Fetch the publisher's image and make the thumbnail. Throws when it can't. */
async function makeThumb(env, url, fetchImpl) {
  const res = await fetchImpl(url, {
    headers: { 'user-agent': 'Mozilla/5.0 (compatible; XennialMemes/1.0; +https://xennialmemes.com/news)', accept: 'image/*' },
    redirect: 'follow',
    signal: AbortSignal.timeout(10000)
  });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
  if (!/^image\//i.test(res.headers.get('content-type') || '')) throw new Error('not an image');
  if (Number(res.headers.get('content-length')) > MAX_BYTES) throw new Error('too big');
  const out = await env.IMAGES.input(res.body)
    .transform({ width: THUMB.width, height: THUMB.height, fit: 'cover', gravity: 'auto' })
    .output({ format: 'image/webp', quality: 80 });
  return new Uint8Array(await out.response().arrayBuffer());
}

export async function serveNewsThumb(env, request, slug, id, { fetchImpl = fetch } = {}) {
  const stored = await env.MEDIA?.get(key(id));
  if (stored) return webp(stored.body);
  if (!env.IMAGES || !env.MEDIA) return placeholder();
  const found = await getNews(env.DB, slug);
  const item = found?.post.items.find((i) => i.thumb === id);
  if (!item?.image) return new Response('Not found', { status: 404 });
  try {
    const bytes = await makeThumb(env, item.image, fetchImpl);
    await env.MEDIA.put(key(id), bytes, { httpMetadata: { contentType: 'image/webp', cacheControl: FOREVER } });
    return webp(bytes);
  } catch {
    return placeholder();
  }
}
