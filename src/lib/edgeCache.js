/**
 * Public pages from Cloudflare's cache.
 *
 * Cloudflare runs the Worker before its cache, so a page's "public, max-age=60" header alone only
 * helps browsers: every visitor still cost a render and its D1 reads. Here GET pages that are the
 * same for everyone (login happens in the browser, after the page loads) are kept in the cache of
 * the Cloudflare location that served them, for as long as their own cache-control header allows.
 *
 * Only 200 HTML/XML responses marked public, with no Set-Cookie, are stored. Admin, API, search,
 * contact, favorites and About (no-store) never are. Images keep their own path (R2 + browser cache).
 *
 * A page served from the cache still counts as a 'serve' in the stats, so the "never loaded in a
 * browser" estimate on /admin/stats keeps working.
 */
import { kindOfPath, recordServe } from './analytics.js';

const NEVER = /^\/(api|admin|i|v|og|assets|search|contact|favorites)(\/|$)/;
const STORABLE_TYPE = /^(text\/html|application\/(rss\+)?xml)/;

export function cacheablePath(pathname) {
  return !NEVER.test(pathname);
}

function storable(res) {
  if (!res || res.status !== 200 || res.headers.has('set-cookie')) return false;
  const cc = res.headers.get('cache-control') || '';
  return /\bpublic\b/.test(cc) && !/no-store|private/.test(cc) && STORABLE_TYPE.test(res.headers.get('content-type') || '');
}

/**
 * @param {() => Promise<Response>} render  builds the page when the cache doesn't have it
 * @param {{ cache?: Cache }} [opts]  defaults to caches.default (absent in tests and on workers.dev)
 */
export async function servePage(request, env, ctx, render, { cache = globalThis.caches?.default } = {}) {
  const url = new URL(request.url);
  if (!cache || request.method !== 'GET' || !cacheablePath(url.pathname)) return render();
  url.hash = '';
  // Keyed on the address alone: no cookies or other request headers go into the cache.
  const key = new Request(url.toString(), { method: 'GET' });
  const hit = await cache.match(key).catch(() => null);
  if (hit) {
    const path = url.pathname.replace(/(.)\/$/, '$1');
    const kind = kindOfPath(path);
    if (kind && kind !== 'page' && !url.searchParams.has('before')) await recordServe(env, request, kind, path);
    else if (path === '/listings') await recordServe(env, request, 'page', path);
    const res = new Response(hit.body, hit);
    res.headers.set('x-edge-cache', 'HIT');
    return res;
  }
  const res = await render();
  if (storable(res)) {
    const put = cache.put(key, res.clone()).catch(() => {});
    if (ctx?.waitUntil) ctx.waitUntil(put);
    res.headers.set('x-edge-cache', 'MISS');
  }
  return res;
}
