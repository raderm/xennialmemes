import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createD1, createR2, fakePng, request } from './helpers.js';
import { handleSite } from '../src/site/routes.js';
import { runIngest } from '../src/ingest/index.js';
import { normalizeCaption } from '../src/ingest/caption.js';
import { deviceClass, isDataCenter, kindOfPath, networkOf, referrerHost, sourceName, visitorHash } from '../src/lib/analytics.js';

const caption = async ({ hint }) =>
  normalizeCaption({ title: hint, alt_text: 'Alt', description: 'plain', filename: hint, tags: [{ tag: 'vhs', label: 'VHS', category: 'tv-movies' }] });
const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36';
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605 Mobile/15E148 Safari/604';

async function site() {
  const points = [];
  const env = {
    DB: createD1(),
    MEDIA: createR2(),
    DRIVE_FOLDER_ID: 'f',
    ADMIN_EMAILS: 'boss@example.com',
    INGEST_BATCH: '10',
    SESSION_SECRET: 's3cret',
    ANALYTICS: { writeDataPoint: (p) => points.push(p) }
  };
  const drive = { listImages: async () => [{ id: 'a', name: 'dysentery.png', mimeType: 'image/png' }], download: async (id) => fakePng(10, 10, id) };
  await runIngest(env, { drive, caption });
  return { env, points };
}
const deps = { verifySession: (t) => (t === 'admin' ? { personId: 1, level: 3, email: 'boss@example.com' } : null), loginEnabled: true };
const get = (env, path, headers = {}, method = 'GET') =>
  handleSite(request(path, { method, headers: { 'user-agent': CHROME, 'cf-connecting-ip': '203.0.113.9', ...headers } }), env, deps);

test('page views are counted without cookies, IPs or bots', async () => {
  const { env, points } = await site();
  const res = await get(env, '/p/dysentery', { referer: 'https://www.google.com/search?q=oregon+trail+meme', 'user-agent': IPHONE });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('set-cookie'), null);
  assert.equal(points.length, 1);
  const [point] = points;
  const [event, kind, path, ref, country, device, visitor] = point.blobs;
  assert.deepEqual([event, kind, path, ref, device], ['serve', 'post', '/p/dysentery', 'google.com', 'phone']);
  assert.equal(point.indexes[0], visitor);
  assert.match(visitor, /^[0-9a-f]{16}$/);
  assert.ok(!JSON.stringify(point).includes('203.0.113.9') && !JSON.stringify(point).includes('iPhone'), 'no IP or user agent is stored');

  await get(env, '/');
  await get(env, '/tag/vhs');
  await get(env, '/tags');
  assert.deepEqual(points.slice(1).map((p) => p.blobs[1]), ['home', 'tag', 'topics']);
  assert.equal(points[1].blobs[3], '', 'no referrer means direct');

  const before = points.length;
  await get(env, '/', { 'user-agent': 'Googlebot/2.1 (+http://www.google.com/bot.html)' });
  await get(env, '/p/dysentery', {}, 'HEAD');
  await get(env, '/p/missing');
  await get(env, '/admin/stats');
  await get(env, '/feed.xml');
  assert.equal(points.length, before, 'bots, HEAD, 404s, admin pages and feeds are not counted');
});

/** A request with Cloudflare's network details attached, as the Worker sees it. */
const withCf = (req, cf) => (Object.defineProperty(req, 'cf', { value: cf }), req);
const viewPing = (env, body, { cf, ua = CHROME } = {}) =>
  handleSite(withCf(request('/api/site/track/view', { method: 'POST', body, headers: { 'user-agent': ua, 'cf-connecting-ip': '203.0.113.9' } }), cf), env, deps);

test('a page becomes a view only when the browser pings that it loaded', async () => {
  const { env, points } = await site();
  const res = await viewPing(env, { path: '/p/dysentery', referrer: 'https://bsky.app/profile/x/post/1' }, { cf: { asn: 7922, asOrganization: 'Comcast Cable', country: 'US' } });
  assert.equal(res.status, 204);
  assert.equal(points.length, 1);
  const b = points[0].blobs;
  assert.deepEqual([b[0], b[1], b[2], b[3], b[4], b[8], b[9]], ['view', 'post', '/p/dysentery', 'bsky.app', 'US', 'AS7922', '']);

  await viewPing(env, { path: '/', referrer: 'https://xennialmemes.com/tags' });
  await viewPing(env, { path: '/news/2026-11-27/' });
  assert.deepEqual(points.slice(1).map((p) => [p.blobs[1], p.blobs[2], p.blobs[3]]), [['home', '/', 'internal'], ['news', '/news/2026-11-27', '']]);

  const before = points.length;
  for (const path of ['/admin/stats', '/feed.xml', '/p/../admin', 'https://evil.example/', '', '/p/UPPER']) await viewPing(env, { path });
  await viewPing(env, { path: '/' }, { ua: 'python-requests/2.31' });
  assert.equal(points.length, before, 'unknown pages and bots are not counted');
});

test('visits from hosting networks are flagged; Private Relay and home ISPs are not', () => {
  const req = (cf) => withCf(new Request('https://xennialmemes.com/'), cf);
  assert.equal(isDataCenter(req({ asn: 16509, asOrganization: 'Amazon.com, Inc.' })), true);
  assert.equal(isDataCenter(req({ asn: 45102, asOrganization: 'Alibaba US Technology Co., Ltd.' })), true);
  assert.equal(isDataCenter(req({ asn: 999999, asOrganization: 'Example Hosting Ltd' })), true, 'caught by name');
  assert.equal(isDataCenter(req({ asn: 36183, asOrganization: 'Akamai Technologies' })), false, 'iCloud Private Relay');
  assert.equal(isDataCenter(req({ asn: 13335, asOrganization: 'Cloudflare, Inc.' })), false, 'WARP');
  assert.equal(isDataCenter(req({ asn: 7922, asOrganization: 'Comcast Cable Communications' })), false);
  assert.equal(isDataCenter(req(undefined)), false, 'no network details: assume a person');
  assert.equal(networkOf(req({ asn: 16509 })), 'AS16509');
  assert.equal(networkOf(req(undefined)), '');
  assert.deepEqual(['/', '/tags', '/about', '/search', '/admin/stats', '/news/feed.xml'].map(kindOfPath), ['home', 'topics', 'page', 'page', null, null]);
});

test('a data-center view is recorded with its flag so the stats can drop it', async () => {
  const { env, points } = await site();
  await viewPing(env, { path: '/p/dysentery' }, { cf: { asn: 14061, asOrganization: 'DigitalOcean, LLC', country: 'SG' } });
  assert.deepEqual([points[0].blobs[8], points[0].blobs[9]], ['AS14061', 'dc']);
});

test('the visitor hash changes every day and with the visitor', async () => {
  const env = { SESSION_SECRET: 'x' };
  const req = (ip) => ({ headers: new Headers({ 'cf-connecting-ip': ip, 'user-agent': CHROME }) });
  const a = await visitorHash(env, req('1.1.1.1'), new Date('2026-11-01T10:00:00Z'));
  assert.equal(a, await visitorHash(env, req('1.1.1.1'), new Date('2026-11-01T23:00:00Z')), 'same person, same day');
  assert.notEqual(a, await visitorHash(env, req('1.1.1.1'), new Date('2026-11-02T10:00:00Z')), 'next day');
  assert.notEqual(a, await visitorHash(env, req('2.2.2.2'), new Date('2026-11-01T10:00:00Z')), 'someone else');
});

test('devices and referrers are reduced to the coarse bits', () => {
  assert.equal(deviceClass(CHROME), 'desktop');
  assert.equal(deviceClass(IPHONE), 'phone');
  assert.equal(deviceClass('Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605 Mobile/15E148'), 'tablet');
  assert.equal(referrerHost('https://xennialmemes.com/tags', 'xennialmemes.com'), 'internal');
  assert.equal(referrerHost('https://l.facebook.com/l.php?u=secret', 'xennialmemes.com'), 'l.facebook.com');
  assert.equal(referrerHost('', 'xennialmemes.com'), '');
  assert.deepEqual(['', 'l.facebook.com', 'out.reddit.com', 'www.google.co.uk', 'bsky.app', 'blog.example'].map(sourceName), ['Direct', 'Facebook', 'Reddit', 'Google', 'Bluesky', 'blog.example']);
});

test('share pings are counted only for real channels and meme pages', async () => {
  const { env, points } = await site();
  const ping = (body) => handleSite(request('/api/site/track/share', { method: 'POST', body, headers: { 'user-agent': CHROME } }), env, deps);
  assert.equal((await ping({ channel: 'reddit', path: '/p/dysentery' })).status, 204);
  assert.deepEqual([points[0].blobs[0], points[0].blobs[7], points[0].blobs[2]], ['share', 'reddit', '/p/dysentery']);
  await ping({ channel: 'carrier-pigeon', path: '/p/dysentery' });
  await ping({ channel: 'copy', path: 'https://evil.example/' });
  assert.equal(points.length, 1);
});

test('the stats API is admin-only, explains missing setup, and shapes the numbers', async () => {
  const { env } = await site();
  const api = (path, session, extra = {}) => handleSite(request(path, { session }), env, { ...deps, ...extra });
  assert.equal((await api('/api/site/admin/stats')).status, 403);
  const unset = await (await api('/api/site/admin/stats', 'admin')).json();
  assert.equal(unset.configured, false);
  assert.deepEqual(unset.missing, ['CF_ACCOUNT_ID', 'CF_ANALYTICS_TOKEN']);

  const slug = env.DB.raw.prepare('SELECT slug, id FROM xm_post').get();
  env.DB.raw.prepare('INSERT INTO xm_favorite (person_id, post_id) VALUES (1, ?)').run(slug.id);
  const queries = [];
  const runAnalytics = async (sql) => {
    queries.push(sql);
    if (sql.includes('AS net')) return [{ event: 'serve', net: 'ok', n: '900' }, { event: 'view', net: 'ok', n: '200' }, { event: 'serve', net: 'dc', n: '400' }, { event: 'view', net: 'dc', n: '30' }];
    if (sql.includes('toStartOfInterval')) return [{ day: '2026-11-26 00:00:00', views: '120', visitors: '50' }, { day: '2026-11-27 00:00:00', views: '80', visitors: '40' }];
    if (sql.includes("IF(")) return [{ period: 'cur', event: 'view', n: '200', visitors: '90' }, { period: 'prev', event: 'view', n: '100', visitors: '60' }, { period: 'cur', event: 'share', n: '7' }];
    if (sql.includes("blob2 = 'post'")) return [{ path: `/p/${slug.slug}`, n: '150' }, { path: '/p/deleted-meme', n: '3' }];
    if (sql.includes("blob2 = 'tag'")) return [{ path: '/tag/vhs', n: '60' }];
    if (sql.includes('blob4')) return [{ name: 'www.google.com', n: '100' }, { name: 'google.co.uk', n: '20' }, { name: '', n: '50' }, { name: 'l.facebook.com', n: '30' }];
    if (sql.includes('blob5')) return [{ name: 'US', n: '180' }, { name: 'CA', n: '20' }];
    if (sql.includes('blob6')) return [{ name: 'phone', n: '150' }, { name: 'desktop', n: '50' }];
    if (sql.includes("blob1 = 'share' AND timestamp") && sql.includes('blob8')) return [{ name: 'reddit', n: '5' }, { name: 'copy', n: '2' }];
    if (sql.includes("blob1 = 'share'")) return [{ path: `/p/${slug.slug}`, n: '7' }];
    return [];
  };
  const stats = await (await api('/api/site/admin/stats?days=7', 'admin', { runAnalytics })).json();
  assert.equal(stats.days, 7);
  assert.ok(queries.every((q) => q.includes('xennialmemes_views')));
  assert.ok(queries.some((q) => q.includes("INTERVAL '7' DAY")) && queries.some((q) => q.includes("INTERVAL '14' DAY")));
  assert.deepEqual(stats.totals, { views: 200, visitors: 90, pagesPerVisit: 2.2, shares: 7, favorites: 1, comments: 0 });
  assert.equal(stats.prior.views, 100);
  assert.deepEqual(stats.automated, { neverLoaded: 700, dataCenter: 400 });
  assert.ok(queries.filter((q) => !q.includes('AS net')).every((q) => q.includes("blob10 != 'dc'")), 'hosting networks are left out of every number');
  assert.deepEqual(stats.daily[0], { day: '2026-11-26', views: 120, visitors: 50 });
  assert.deepEqual(stats.memes, [{ slug: slug.slug, title: 'dysentery', views: 150, shares: 7, favorites: 1 }]);
  assert.deepEqual(stats.topics, [{ slug: 'vhs', label: 'VHS', views: 60 }]);
  assert.deepEqual(stats.sources, [{ name: 'Google', n: 120 }, { name: 'Direct', n: 50 }, { name: 'Facebook', n: 30 }]);
  assert.deepEqual(stats.shares, [{ name: 'Reddit', n: 5 }, { name: 'Copy link', n: 2 }]);
  assert.deepEqual(stats.devices, [{ name: 'Phone', pct: 75 }, { name: 'Desktop', pct: 25 }]);
  assert.deepEqual(stats.countries.map((c) => c.name), ['United States', 'Canada']);

  assert.equal((await get(env, '/admin/stats')).status, 403, 'logged out: no admin page');
  const page = await (await get(env, '/admin/stats', { cookie: 'xm_admin=admin' })).text();
  assert.ok(page.includes('data-stats') && page.includes('noindex'));
  assert.ok((await (await get(env, '/robots.txt')).text()).includes('Disallow: /admin/'));
});

test("an admin's own visits are left out of the stats, including ones counted before login", async () => {
  const { env, points } = await site();
  const me = { 'user-agent': CHROME, 'cf-connecting-ip': '198.51.100.7' };
  // The admin browses first (counted, since nothing says who they are yet)...
  await get(env, '/p/dysentery', me);
  const adminCode = points[0].indexes[0];
  // ...then the page's script calls /me with their session.
  const meRes = await handleSite(request('/api/site/me', { session: 'admin', headers: me }), env, deps);
  assert.equal(meRes.status, 200);
  // Calling /me again stores nothing new, and a non-admin never gets marked.
  await handleSite(request('/api/site/me', { session: 'admin', headers: me }), env, deps);
  await handleSite(request('/api/site/me', { session: 'p5:L1', headers: { ...me, 'cf-connecting-ip': '192.0.2.50' } }), env, { ...deps, verifySession: () => ({ personId: 5, level: 1 }) });
  const rows = env.DB.raw.prepare("SELECT key, value FROM xm_state WHERE key LIKE 'admin_hash:%'").all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].key, `admin_hash:${adminCode}`);
  assert.doesNotMatch(JSON.stringify(rows), /198\.51|boss@/, 'only the anonymous code is kept');

  const queries = [];
  const runAnalytics = async (sql) => (queries.push(sql), []);
  await handleSite(request('/api/site/admin/stats', { session: 'admin' }), env, { ...deps, runAnalytics });
  assert.ok(queries.length >= 9);
  assert.ok(queries.every((q) => q.includes(`blob7 NOT IN ('${adminCode}')`)), 'every query drops the admin code');
});

test('stale admin codes are cleaned up and junk codes never reach the SQL', async () => {
  const { env } = await site();
  const old = new Date(Date.now() - 200 * 86400000).toISOString().slice(0, 10);
  env.DB.raw.prepare("INSERT INTO xm_state (key, value) VALUES ('admin_hash:0123456789abcdef', ?)").run(old);
  env.DB.raw.prepare("INSERT INTO xm_state (key, value) VALUES ('admin_hash:x'' OR 1=1 --', ?)").run(new Date().toISOString().slice(0, 10));
  const { markAdminVisitor, adminHashes } = await import('../src/lib/analytics.js');
  await markAdminVisitor(env, request('/', { headers: { 'user-agent': CHROME, 'cf-connecting-ip': '203.0.113.99' } }));
  const hashes = await adminHashes(env.DB);
  assert.equal(hashes.length, 1, 'the old code is deleted and the malformed one is ignored');
  assert.match(hashes[0], /^[0-9a-f]{16}$/);
});

/* ---- News ------------------------------------------------------------- */

import { readFileSync } from 'node:fs';
import { cleanLink } from '../src/lib/analytics.js';

const newsWeek = () => JSON.parse(readFileSync(new URL('../content/news/2026-11-27.json', import.meta.url), 'utf8'));
async function newsSite() {
  const s = await site();
  s.env.NEWS_PUBLISH_KEY = 'nk';
  await handleSite(request('/api/site/admin/news', { method: 'POST', body: newsWeek(), headers: { authorization: 'Bearer nk' } }), s.env, deps);
  return s;
}

test('News pages count as their own kind; the News feed is not counted', async () => {
  const { env, points } = await newsSite();
  await get(env, '/news');
  await get(env, '/news/2026-11-27');
  await get(env, '/news/feed.xml');
  assert.deepEqual(points.map((p) => [p.blobs[0], p.blobs[1], p.blobs[2]]), [['serve', 'news', '/news'], ['serve', 'news', '/news/2026-11-27']]);
});

test('article clicks keep the address but never the gift-link code', async () => {
  const { env, points } = await newsSite();
  const ping = (body) => handleSite(request('/api/site/track/news', { method: 'POST', body, headers: { 'user-agent': CHROME } }), env, deps);
  const gift = newsWeek().items[2].url;
  assert.equal((await ping({ path: '/news/2026-11-27', link: gift })).status, 204);
  assert.deepEqual(points[0].blobs.slice(0, 3), ['click', 'news', '/news/2026-11-27']);
  assert.equal(points[0].blobs[7], 'https://foreignpolicy.com/2026/11/23/jensen-huang-nvidia-return-ceo-national-security-scandal');
  assert.ok(!JSON.stringify(points).includes('gifting'));
  await ping({ path: '/p/dysentery', link: gift });
  await ping({ path: '/news/2026-11-27', link: 'javascript:alert(1)' });
  assert.equal(points.length, 1);
  assert.equal(cleanLink('https://www.Example.com/a/?x=1#y'), 'https://example.com/a');
});

test('the stats include News: weeks, article clicks and where readers came from', async () => {
  const { env } = await newsSite();
  const fp = cleanLink(newsWeek().items[2].url);
  const runAnalytics = async (sql) => {
    if (!sql.includes("blob2 = 'news'")) return [];
    if (sql.includes('blob4')) return [{ name: 'bsky.app', n: '30' }, { name: '', n: '10' }];
    if (sql.includes('blob8')) return [{ path: '/news/2026-11-27', link: fp, n: '6' }, { path: '/news/2026-11-27', link: 'https://gone.example/x', n: '2' }];
    if (sql.includes('blob3 AS path')) return [{ path: '/news/2026-11-27', n: '40', visitors: '25' }, { path: '/news', n: '12', visitors: '9' }];
    if (sql.includes('<= NOW()')) return [{ event: 'view', n: '20', visitors: '15' }];
    return [{ event: 'view', n: '52', visitors: '30' }, { event: 'click', n: '8', visitors: '5' }];
  };
  env.CF_ACCOUNT_ID = 'a';
  env.CF_ANALYTICS_TOKEN = 't';
  const stats = await (await handleSite(request('/api/site/admin/stats?days=30', { session: 'admin' }), env, { ...deps, runAnalytics })).json();
  const { news } = stats;
  assert.deepEqual(news.totals, { views: 52, visitors: 30, clicks: 8, clicksPerView: 0.15 });
  assert.equal(news.prior.views, 20);
  assert.deepEqual(news.listing, { views: 12, visitors: 9 });
  assert.deepEqual(news.weeks, [{ slug: '2026-11-27', title: newsWeek().title, views: 40, visitors: 25, clicks: 8 }]);
  assert.deepEqual(news.articles, [{ title: newsWeek().items[2].title, source: 'Foreign Policy', week: '2026-11-27', clicks: 6 }]);
  assert.deepEqual(news.sources, [{ name: 'Bluesky', n: 30 }, { name: 'Direct', n: 10 }]);
});
