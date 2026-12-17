import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rateLimited } from '../src/lib/rateLimit.js';
import { cacheablePath, servePage } from '../src/lib/edgeCache.js';

const req = (path, { method = 'GET', ip = '198.51.100.7' } = {}) =>
  new Request(`https://xennialmemes.com${path}`, { method, headers: ip ? { 'cf-connecting-ip': ip } : {} });

/** A limiter that allows `max` calls per key. */
function limiter(max) {
  const seen = new Map();
  return { keys: seen, async limit({ key }) { seen.set(key, (seen.get(key) || 0) + 1); return { success: seen.get(key) <= max }; } };
}

test('stats pings over the limit are dropped quietly; contact and login get 429', async () => {
  const env = { TRACK_LIMITER: limiter(2), FORM_LIMITER: limiter(1), LOGIN_LIMITER: limiter(1) };
  const ping = () => rateLimited(req('/api/site/track/view', { method: 'POST' }), env);
  assert.equal(await ping(), null);
  assert.equal(await ping(), null);
  const dropped = await ping();
  assert.equal(dropped.status, 204);
  assert.ok(env.TRACK_LIMITER.keys.has('198.51.100.7'), 'keyed by IP');

  assert.equal(await rateLimited(req('/api/site/contact', { method: 'POST' }), env), null);
  const form = await rateLimited(req('/api/site/contact', { method: 'POST' }), env);
  assert.equal(form.status, 429);
  assert.equal(form.headers.get('retry-after'), '60');

  assert.equal(await rateLimited(req('/api/auth/login', { method: 'POST' }), env), null);
  assert.equal((await rateLimited(req('/api/auth/login', { method: 'POST' }), env)).status, 429);
});

test('rate limits leave everything else alone, and never fail the request', async () => {
  const env = { TRACK_LIMITER: limiter(0), FORM_LIMITER: limiter(0), LOGIN_LIMITER: limiter(0) };
  for (const [path, method] of [['/', 'GET'], ['/api/site/me', 'GET'], ['/api/site/comments', 'POST'], ['/api/site/track/view', 'GET']]) {
    assert.equal(await rateLimited(req(path, { method }), env), null, `${method} ${path}`);
  }
  assert.equal(await rateLimited(req('/api/site/contact', { method: 'POST', ip: null }), env), null, 'no IP, no limit');
  assert.equal(await rateLimited(req('/api/site/contact', { method: 'POST' }), {}), null, 'no binding, no limit');
  const broken = { FORM_LIMITER: { limit: async () => { throw new Error('down'); } } };
  assert.equal(await rateLimited(req('/api/site/contact', { method: 'POST' }), broken), null);
});

function memoryCache() {
  const store = new Map();
  return {
    store,
    async match(r) { const hit = store.get(r.url); return hit ? hit.clone() : undefined; },
    async put(r, res) { store.set(r.url, res); }
  };
}
const page = (body, headers = {}) =>
  new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=60', ...headers } });

test('public pages are cached by address; repeat visits skip the render and still count as served', async () => {
  const cache = memoryCache();
  const points = [];
  const env = { ANALYTICS: { writeDataPoint: (p) => points.push(p) } };
  const waits = [];
  const ctx = { waitUntil: (p) => waits.push(p) };
  let renders = 0;
  const render = async () => (renders++, page('<p>memes</p>'));
  const visit = (path, headers = {}) =>
    servePage(new Request(`https://xennialmemes.com${path}`, { headers: { 'user-agent': 'Mozilla/5.0 Chrome/130', ...headers } }), env, ctx, render, { cache });

  const first = await visit('/p/dysentery');
  await Promise.all(waits);
  assert.equal(first.headers.get('x-edge-cache'), 'MISS');
  const second = await visit('/p/dysentery', { cookie: 'anything=1' });
  assert.equal(second.headers.get('x-edge-cache'), 'HIT');
  assert.equal(await second.text(), '<p>memes</p>');
  assert.equal(renders, 1);
  assert.deepEqual(points.map((p) => p.blobs.slice(0, 3)), [['serve', 'post', '/p/dysentery']]);
});

test('admin, API, search, private and no-store responses never go in the cache', async () => {
  for (const path of ['/admin/stats', '/api/site/me', '/search', '/contact', '/favorites', '/i/x.png', '/assets/site.js']) {
    assert.equal(cacheablePath(path), false, path);
  }
  for (const path of ['/', '/p/x', '/tag/vhs', '/news', '/feed.xml', '/sitemap.xml']) assert.equal(cacheablePath(path), true, path);

  const cache = memoryCache();
  const ctx = { waitUntil: () => {} };
  const tries = [
    page('a', { 'cache-control': 'no-store' }),
    page('b', { 'set-cookie': 'x=1' }),
    new Response('c', { status: 404, headers: { 'content-type': 'text/html', 'cache-control': 'public, max-age=60' } }),
    new Response('{}', { headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=60' } })
  ];
  for (const [i, res] of tries.entries()) await servePage(new Request(`https://xennialmemes.com/p/n${i}`), {}, ctx, async () => res, { cache });
  assert.equal(cache.store.size, 0);
  await servePage(new Request('https://xennialmemes.com/', { method: 'HEAD' }), {}, ctx, async () => page(null), { cache });
  assert.equal(cache.store.size, 0, 'HEAD is not cached');
});
