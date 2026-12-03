import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createD1, request } from './helpers.js';
import { handleSite } from '../src/site/routes.js';
import { normalizeNews, LIMITS } from '../src/lib/news.js';
import { newsRange } from '../src/site/render.js';

const sample = () => JSON.parse(readFileSync(new URL('../content/news/2026-11-27.json', import.meta.url), 'utf8'));
const KEY = 'news-key-123';
const env = () => ({ DB: createD1(), NEWS_PUBLISH_KEY: KEY, E9_ADMIN_API_KEY: 'admin-key-456' });
const deps = { verifySession: () => null };
const call = (e, path, opts) => handleSite(request(path, opts), e, deps);
const publish = (e, body, key = KEY) => call(e, '/api/site/admin/news', { method: 'POST', body, headers: { authorization: `Bearer ${key}` } });

test('the sample week passes the checks', () => {
  const { news, error } = normalizeNews(sample());
  assert.equal(error, undefined);
  assert.equal(news.items.length, 5);
  assert.equal(news.published_at, '2026-11-27T11:00:00.000Z');
  // gift-link tokens survive
  assert.match(news.items[2].url, /gifting_article=/);
});

test('bad posts are refused with a reason', () => {
  const bad = (change) => normalizeNews({ ...sample(), ...change }).error;
  assert.match(bad({ slug: 'latest' }), /slug/);
  assert.match(bad({ description: 'x'.repeat(LIMITS.description + 1) }), /description/);
  assert.match(bad({ summary: ['word '.repeat(301)] }), /301 words/);
  assert.match(bad({ items: [] }), /items/);
  assert.match(bad({ items: [{ ...sample().items[0], url: 'javascript:alert(1)' }] }), /http/);
  assert.match(bad({ items: [{ ...sample().items[0], published: 'March' }] }), /YYYY-MM-DD/);
  assert.match(bad({ week_start: '2026-11-28T00:00:00Z' }), /before/);
  // duplicates collapse to one
  const twice = normalizeNews({ ...sample(), items: [sample().items[0], sample().items[0]] });
  assert.equal(twice.news.items.length, 1);
});

test('week ranges read naturally across months', () => {
  assert.equal(newsRange({ week_start: '2026-11-20T11:00:00Z', week_end: '2026-11-27T11:00:00Z' }), 'Nov 20–27, 2026');
  assert.equal(newsRange({ week_start: '2026-11-27T11:00:00Z', week_end: '2026-12-04T11:00:00Z' }), 'Nov 27 – Dec 4, 2026');
});

test('publishing needs the News key or an admin', async () => {
  const e = env();
  assert.equal((await publish(e, sample(), 'wrong')).status, 403);
  assert.equal((await call(e, '/api/site/admin/news', { method: 'POST', body: sample() })).status, 403);
  assert.equal((await publish(e, sample(), 'admin-key-456')).status, 200);
  // the News key can't reach other admin endpoints
  const other = await call(e, '/api/site/admin/usage', { headers: { authorization: `Bearer ${KEY}` } });
  assert.equal(other.status, 403);
  assert.equal((await publish(e, { ...sample(), slug: 'nope' })).status, 400);
});

test('published weeks show on /news, their own page, the feed and the sitemap', async () => {
  const e = env();
  const empty = await (await call(e, '/news')).text();
  assert.match(empty, /first weekly roundup/);
  assert.match(empty, /<meta name="robots" content="noindex">/);

  const res = await publish(e, sample());
  assert.deepEqual(await res.json(), { slug: '2026-11-27', items: 5, url: '/news/2026-11-27' });
  // publishing again replaces the week
  await publish(e, { ...sample(), title: 'The week in saved tabs: Nov 20–27, 2026 (fixed)' });
  await publish(e, { ...sample(), slug: '2026-12-04', week_start: '2026-11-27T11:00:00Z', week_end: '2026-12-04T11:00:00Z', title: 'Next week' });

  const index = await (await call(e, '/news')).text();
  assert.equal((index.match(/class="news-meta"/g) || []).length, 2);
  assert.ok(index.indexOf('Next week') < index.indexOf('(fixed)'), 'newest first');
  assert.match(index, /href="\/news\/feed.xml"/);

  const page = await call(e, '/news/2026-11-27');
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /<link rel="canonical" href="https:\/\/xennialmemes.com\/news\/2026-11-27">/);
  assert.match(html, /<meta property="og:type" content="article">/);
  assert.match(html, /article:published_time/);
  assert.match(html, /"@type":"BlogPosting"/);
  assert.match(html, /gifting_article=/);
  assert.match(html, /Newer: Next week/);
  assert.match(html, /aria-current="page">News</);

  assert.equal((await call(e, '/news/2026-11-26')).status, 404);
  assert.equal((await call(e, '/news/2026-13-45')).status, 404);

  const feed = await (await call(e, '/news/feed.xml')).text();
  assert.match(feed, /<link>https:\/\/xennialmemes.com\/news\/2026-12-04<\/link>/);
  assert.match(feed, /Fri, 27 Nov 2026 11:00:00 GMT/);

  const sitemap = await (await call(e, '/sitemap.xml')).text();
  assert.match(sitemap, /\/news\/2026-11-27<\/loc>/);

  const del = await call(e, '/api/site/admin/news/2026-12-04', { method: 'DELETE', headers: { authorization: `Bearer ${KEY}` } });
  assert.equal(del.status, 200);
  assert.equal((await call(e, '/news/2026-12-04')).status, 404);
});

test('text from a post is escaped, never markup', async () => {
  const e = env();
  const evil = sample();
  evil.summary = ['<script>alert(1)</script> & friends'];
  evil.items[0].title = '<img src=x onerror=alert(1)>';
  await publish(e, evil);
  const html = await (await call(e, '/news/2026-11-27')).text();
  assert.doesNotMatch(html, /<script>alert/);
  assert.doesNotMatch(html, /<img src=x/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt; &amp; friends/);
});
