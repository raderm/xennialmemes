import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createD1, createR2, request } from './helpers.js';
import { handleSite } from '../src/site/routes.js';
import { FRESH_MS, STALE_MS, bskyHandle, getBluesky, pickPosts, postUrl, textRuns } from '../src/lib/bluesky.js';
import { thumbId } from '../src/lib/news.js';
import { bskyWhen } from '../src/site/render.js';

const DID = 'did:plc:owner';
const AVATAR = 'https://cdn.bsky.app/img/avatar/plain/did:plc:owner/abc';
const NOW = Date.parse('2026-12-09T23:00:00Z');
const PIC = 'https://cdn.bsky.app/img/feed_thumbnail/plain/did:plc:owner/pic1';
const POSTER = 'https://video.bsky.app/watch/did:plc:owner/vid/thumbnail.jpg';

const profile = (over = {}) => ({
  did: DID,
  handle: 'theoryof.games',
  displayName: 'Michael Rader',
  description: 'chaotic good xennial <b>nerd</b>',
  followersCount: 1182,
  followsCount: 1202,
  postsCount: 5773,
  avatar: AVATAR,
  ...over
});

const own = (n, extra = {}) => ({
  post: {
    uri: `at://${DID}/app.bsky.feed.post/rk${n}`,
    author: { did: DID, handle: 'theoryof.games' },
    record: { text: `Post ${n}`, createdAt: new Date(NOW - n * 3600e3).toISOString() },
    replyCount: 1,
    repostCount: 2,
    quoteCount: 1,
    likeCount: n,
    ...extra
  }
});

const feed = () => ({
  feed: [
    own(1, {
      embed: {
        $type: 'app.bsky.embed.record#view',
        record: { $type: 'app.bsky.embed.record#viewRecord', uri: 'at://did:plc:jake/app.bsky.feed.post/q1', author: { handle: 'jake.bsky.social', displayName: 'Jake' }, value: { text: 'The Clean House Compact is rolling along.' } }
      }
    }),
    // a repost of someone else's post
    { reason: { $type: 'app.bsky.feed.defs#reasonRepost' }, post: { ...own(99).post, author: { did: 'did:plc:other', handle: 'other.bsky.social' } } },
    // a repost of the owner's own post
    { reason: { $type: 'app.bsky.feed.defs#reasonRepost' }, ...own(98) },
    // a reply in a thread
    own(97, { record: { text: 'reply', createdAt: new Date(NOW).toISOString(), reply: { root: {}, parent: {} } } }),
    own(2, { embed: { $type: 'app.bsky.embed.external#view', external: { uri: 'https://www.secureclimate.org/', title: 'SecureClimate', description: 'Climate knowledge' } } }),
    own(3, {
      embed: {
        $type: 'app.bsky.embed.images#view',
        images: [
          { alt: 'A sad <plate>', thumb: PIC, aspectRatio: { width: 1200, height: 900 } },
          { alt: '', thumb: 'https://evil.example/x.jpg' }
        ]
      }
    }),
    own(4, { embed: { $type: 'app.bsky.embed.video#view', thumbnail: POSTER, alt: 'A clip' } }),
    own(5),
    own(6)
  ]
});

function fakeBsky({ fail = false, prof = profile() } = {}) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    if (fail) throw new Error('offline');
    const body = String(url).includes('getProfile') ? prof : feed();
    return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
  };
  return { calls, fetchImpl };
}

test('the handle comes from BLUESKY_HANDLE and must look like one', () => {
  assert.equal(bskyHandle({ BLUESKY_HANDLE: '@TheoryOf.Games ' }), 'theoryof.games');
  assert.equal(bskyHandle({}), '');
  assert.equal(bskyHandle({ BLUESKY_HANDLE: 'x/../y' }), '');
});

test('only the owner’s own top-level posts are kept, five at most', () => {
  const posts = pickPosts(feed(), DID, 'theoryof.games');
  assert.deepEqual(
    posts.map((p) => p.url),
    [1, 2, 3, 4, 5].map((n) => `https://bsky.app/profile/theoryof.games/post/rk${n}`)
  );
  assert.equal(posts[0].quote.name, 'Jake');
  assert.equal(posts[0].quote.url, 'https://bsky.app/profile/jake.bsky.social/post/q1');
  assert.deepEqual(posts[1].media, { kind: 'link', url: 'https://www.secureclimate.org/', title: 'SecureClimate', description: 'Climate knowledge', domain: 'secureclimate.org' });
  // pictures from Bluesky's own hosts only; the other is dropped but still counted
  assert.deepEqual(posts[2].media, { kind: 'images', count: 2, images: [{ src: PIC, id: thumbId(PIC), alt: 'A sad <plate>', width: 1200, height: 900 }] });
  assert.equal(posts[3].media.kind, 'video');
  assert.equal(posts[3].media.images[0].src, POSTER);
  // reposts on the card count quotes too, as Bluesky's own counter does
  assert.equal(posts[0].reposts, 3);
});

test('links and mentions in a post come from its facets, counted in UTF-8 bytes', () => {
  const text = 'Café → secureclimate.org and @jake';
  const enc = new TextEncoder();
  const at = (s) => enc.encode(text.slice(0, text.indexOf(s))).length;
  const runs = textRuns(text, [
    { index: { byteStart: at('secure'), byteEnd: at(' and') }, features: [{ $type: 'app.bsky.richtext.facet#link', uri: 'https://secureclimate.org' }] },
    { index: { byteStart: at('@'), byteEnd: enc.encode(text).length }, features: [{ $type: 'app.bsky.richtext.facet#mention', did: 'did:plc:jake' }] },
    { index: { byteStart: 0, byteEnd: 4 }, features: [{ $type: 'app.bsky.richtext.facet#link', uri: 'javascript:alert(1)' }] }
  ]);
  assert.deepEqual(runs, [
    { text: 'Café → ' },
    { text: 'secureclimate.org', href: 'https://secureclimate.org' },
    { text: ' and ' },
    { text: '@jake', href: 'https://bsky.app/profile/did%3Aplc%3Ajake' }
  ]);
  assert.equal(postUrl('a.b', 'at://did:plc:x/app.bsky.feed.post/a?b=1'), 'https://bsky.app/profile/a.b');
});

test('times read like Bluesky’s, in Eastern time', () => {
  assert.equal(bskyWhen('2026-12-09T22:50:00Z', NOW), '10m');
  assert.equal(bskyWhen('2026-12-09T20:00:00Z', NOW), '3h');
  assert.equal(bskyWhen('2026-12-01T00:58:20Z', NOW), 'Nov 30');
  assert.equal(bskyWhen('2025-12-01T12:00:00Z', NOW), 'Dec 1, 2025');
});

test('the fetched copy is kept for 10 minutes, and an old one is shown while Bluesky is down', async () => {
  const env = { BLUESKY_HANDLE: 'theoryof.games', MEDIA: createR2() };
  const ok = fakeBsky();
  const first = await getBluesky(env, { fetchImpl: ok.fetchImpl, now: NOW });
  assert.equal(first.posts.length, 5);
  assert.equal(ok.calls.length, 2);
  assert.ok(ok.calls.every((u) => u.startsWith('https://public.api.bsky.app/xrpc/')));

  await getBluesky(env, { fetchImpl: ok.fetchImpl, now: NOW + FRESH_MS - 1 });
  assert.equal(ok.calls.length, 2, 'no refetch while fresh');

  const down = fakeBsky({ fail: true });
  const stale = await getBluesky(env, { fetchImpl: down.fetchImpl, now: NOW + FRESH_MS + 1 });
  assert.equal(stale.posts.length, 5);
  assert.equal(await getBluesky(env, { fetchImpl: down.fetchImpl, now: NOW + STALE_MS + 1 }), null);

  assert.equal(await getBluesky({ MEDIA: createR2() }, { fetchImpl: ok.fetchImpl }), null, 'off without a handle');
});

test('/news shows the profile, a follow link and the posts, escaped', async () => {
  const env = { DB: createD1(), MEDIA: createR2(), BLUESKY_HANDLE: 'theoryof.games' };
  const { fetchImpl } = fakeBsky();
  const page = await (await handleSite(request('/news'), env, { verifySession: () => null, fetchBluesky: fetchImpl })).text();
  assert.match(page, /class="news-page"/);
  assert.match(page, /<h2 id="bsky-title" class="bsky-bar">On Bluesky<\/h2>/);
  assert.match(page, /href="https:\/\/bsky.app\/profile\/theoryof.games" rel="noopener me">.*Follow on Bluesky<\/a>/);
  assert.match(page, /chaotic good xennial &lt;b&gt;nerd&lt;\/b&gt;/);
  assert.match(page, /<strong>1,182<\/strong> followers/);
  assert.equal((page.match(/class="bsky-post"/g) || []).length, 5);
  // pictures are served from this site, with their alt text escaped and the extra one counted
  assert.match(page, new RegExp(`<img src="/news/bluesky/img/${thumbId(PIC)}\\.webp" alt="A sad &lt;plate&gt;" width="1200" height="900"`));
  assert.match(page, /\+1 more on Bluesky/);
  assert.match(page, /class="bsky-pics bsky-pics-one bsky-pics-video"/);
  assert.doesNotMatch(page, /evil\.example|video\.bsky\.app/);
  // the picture is served from this site, never hotlinked
  assert.doesNotMatch(page, /cdn\.bsky\.app/);
  assert.match(page, /src="\/news\/bluesky\/[0-9a-f]{16}\.webp"/);
});

test('/news still works with Bluesky off or unreachable', async () => {
  const off = await (await handleSite(request('/news'), { DB: createD1() }, { verifySession: () => null })).text();
  assert.doesNotMatch(off, /bsky/);
  const { fetchImpl } = fakeBsky({ fail: true });
  const down = await handleSite(request('/news'), { DB: createD1(), MEDIA: createR2(), BLUESKY_HANDLE: 'theoryof.games' }, { verifySession: () => null, fetchBluesky: fetchImpl });
  assert.equal(down.status, 200);
  assert.doesNotMatch(await down.text(), /class="bsky"/);
});

test('the avatar address serves only the stored profile’s picture', async () => {
  const env = { DB: createD1(), MEDIA: createR2(), BLUESKY_HANDLE: 'theoryof.games' };
  const { fetchImpl } = fakeBsky();
  const data = await getBluesky(env, { fetchImpl, now: NOW });
  const deps = { verifySession: () => null, fetchBluesky: fetchImpl };
  assert.equal((await handleSite(request('/news/bluesky/0123456789abcdef.webp'), env, deps)).status, 404);
  // no Images binding in tests: a placeholder, never the remote file
  const res = await handleSite(request(`/news/bluesky/${data.profile.avatarId}.webp`), env, deps);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/svg+xml');
});

test('a profile picture from anywhere but Bluesky’s CDN is ignored', async () => {
  const env = { MEDIA: createR2(), BLUESKY_HANDLE: 'theoryof.games' };
  const { fetchImpl } = fakeBsky({ prof: profile({ avatar: 'http://169.254.169.254/latest' }) });
  const data = await getBluesky(env, { fetchImpl, now: NOW });
  assert.equal(data.profile.avatar, '');
  assert.equal(data.profile.avatarId, '');
});

test('the picture address serves only pictures in the stored posts', async () => {
  const env = { DB: createD1(), MEDIA: createR2(), BLUESKY_HANDLE: 'theoryof.games' };
  const { fetchImpl } = fakeBsky();
  await getBluesky(env, { fetchImpl, now: NOW });
  const deps = { verifySession: () => null, fetchBluesky: fetchImpl };
  assert.equal((await handleSite(request(`/news/bluesky/img/${thumbId('https://evil.example/x.jpg')}.webp`), env, deps)).status, 404);
  assert.equal((await handleSite(request('/news/bluesky/img/0123456789abcdef.webp'), env, deps)).status, 404);
  const res = await handleSite(request(`/news/bluesky/img/${thumbId(PIC)}.webp`), env, deps);
  assert.equal(res.status, 200);
  // no Images binding in tests: a placeholder, never the remote file
  assert.equal(res.headers.get('content-type'), 'image/svg+xml');
  // once copied to R2 it is served from there
  await env.MEDIA.put(`bluesky/images/${thumbId(POSTER)}.webp`, new Uint8Array([1, 2, 3]));
  const copied = await handleSite(request(`/news/bluesky/img/${thumbId(POSTER)}.webp`), env, deps);
  assert.equal(copied.headers.get('content-type'), 'image/webp');
});

test('a post’s own pictures come right after its text, before the post it quotes', async () => {
  const env = { DB: createD1(), MEDIA: createR2(), BLUESKY_HANDLE: 'theoryof.games' };
  const quoteWithPics = {
    feed: [
      own(1, {
        embed: {
          $type: 'app.bsky.embed.recordWithMedia#view',
          record: { record: { $type: 'app.bsky.embed.record#viewRecord', uri: 'at://did:plc:j/app.bsky.feed.post/q', author: { handle: 'j.bsky.social' }, value: { text: 'quoted' } } },
          media: { $type: 'app.bsky.embed.images#view', images: [{ alt: 'mine', thumb: PIC }] }
        }
      })
    ]
  };
  const fetchImpl = async (url) => new Response(JSON.stringify(String(url).includes('getProfile') ? profile() : quoteWithPics));
  const page = await (await handleSite(request('/news'), env, { verifySession: () => null, fetchBluesky: fetchImpl })).text();
  const post = page.slice(page.indexOf('class="bsky-post"'));
  assert.ok(post.indexOf('class="bsky-text"') < post.indexOf('class="bsky-pics'), 'text, then pictures');
  assert.ok(post.indexOf('class="bsky-pics') < post.indexOf('class="bsky-embed"'), 'pictures, then the quoted post');
});
