import test from 'node:test';
import assert from 'node:assert/strict';
import { createD1, createR2, request } from './helpers.js';
import { handleSite } from '../src/site/routes.js';
import { matchingTopics, parseQuery, searchPosts, SEARCH_LIMIT } from '../src/lib/search.js';

const deps = { loginEnabled: false, verifySession: () => null };
const UA = { 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) Chrome/130 Safari/537.36' };

async function site(extra = {}) {
  const env = { DB: createD1(), MEDIA: createR2(), SITE_URL: 'https://xennialmemes.com', ...extra };
  const add = async (slug, title, { description = '', alt = 'A picture', tags = [], status = 'published', width = 800, height = 600 } = {}) => {
    await env.DB.prepare(
      'INSERT INTO xm_post (slug, title, alt_text, description, tags, image_key, mime_type, width, height, drive_file_id, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
      .bind(slug, title, alt, description, JSON.stringify(tags), `${slug}.png`, 'image/png', width, height, `d-${slug}`, status)
      .run();
    for (const t of tags) {
      await env.DB.prepare('INSERT OR IGNORE INTO xm_tag (tag, label) VALUES (?, ?)').bind(t, t.replace(/-/g, ' ')).run();
      await env.DB.prepare('INSERT INTO xm_post_tag (post_id, tag) SELECT id, ? FROM xm_post WHERE slug = ?').bind(t, slug).run();
    }
    await env.MEDIA.put(`${slug}.png`, new Uint8Array([1, 2, 3]), { httpMetadata: { contentType: 'image/png' } });
  };
  await add('be-kind-rewind', 'Be kind, please rewind', { description: 'Blockbuster late fees.', tags: ['vhs', 'blockbuster'] });
  await add('dial-up-song', 'The sound of dial-up', { alt: 'A modem with a speech bubble', tags: ['dial-up-internet', 'aol'] });
  await add('pogs-slammer', 'Pogs and slammers', { description: 'Recess currency', tags: ['pogs'] });
  await add('secret', 'Hidden VHS meme', { tags: ['vhs'], status: 'hidden' });
  return env;
}
const get = (env, path, headers = {}) => handleSite(request(path, { headers }), env, deps);

test('parseQuery keeps searchable words, drops symbols, caps the count', () => {
  assert.deepEqual(parseQuery('  Dial-UP   Internet!! ').words, ['dial', 'up', 'internet']);
  assert.equal(parseQuery('Dial-UP Internet').text, 'dial up internet');
  assert.deepEqual(parseQuery('a b c').words, []);
  assert.deepEqual(parseQuery('90’s kids').words, ["90's", 'kids']);
  assert.deepEqual(parseQuery('<script>alert(1)</script>').words, ['script', 'alert', '1']);
  assert.equal(parseQuery('one two three four five six seven eight').words.length, 6);
  assert.deepEqual(parseQuery(null).words, []);
  assert.ok(parseQuery('x'.repeat(500)).text.length <= 80);
});

test('every word must match somewhere; title and tag matches rank first; hidden memes never appear', async () => {
  const env = await site();
  const slugs = async (q) => (await searchPosts(env.DB, parseQuery(q).words)).map((p) => p.slug);
  assert.deepEqual(await slugs('vhs'), ['be-kind-rewind']);
  assert.deepEqual(await slugs('REWIND blockbuster'), ['be-kind-rewind']);
  assert.deepEqual(await slugs('dial up'), ['dial-up-song']); // hyphenated tag and title
  assert.deepEqual(await slugs('modem'), ['dial-up-song']); // alt text
  assert.deepEqual(await slugs('recess'), ['pogs-slammer']); // description
  assert.deepEqual(await slugs('vhs pogs'), []);
  assert.deepEqual(await slugs('nothing like this'), []);
  assert.deepEqual(await slugs(''), []);
  assert.equal((await searchPosts(env.DB, ['vhs']))[0].tags[0], 'vhs');
});

test('percent signs, underscores and quotes are matched literally and cannot inject SQL', async () => {
  const env = await site();
  assert.deepEqual(await searchPosts(env.DB, ['%']), []);
  assert.deepEqual(await searchPosts(env.DB, ['_']), []);
  assert.deepEqual(await searchPosts(env.DB, ["' or 1=1 --"]), []);
  const ok = await get(env, `/search?q=${encodeURIComponent("'; DROP TABLE xm_post; --")}`);
  assert.equal(ok.status, 200);
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM xm_post').first()).n, 4);
});

test('results are capped and say so', async () => {
  const env = await site();
  for (let i = 0; i < SEARCH_LIMIT + 5; i++) {
    await env.DB.prepare("INSERT INTO xm_post (slug, title, alt_text, tags, image_key, mime_type, drive_file_id) VALUES (?, 'Same title', 'a', '[]', 'k', 'image/png', ?)").bind(`same-${i}`, `s${i}`).run();
  }
  const html = await (await get(env, '/search?q=same')).text();
  assert.match(html, new RegExp(`${SEARCH_LIMIT} or more memes for “same”`));
  assert.match(html, /Add a word to narrow it down/);
});

test('matchingTopics finds topics by label or slug', () => {
  const tags = [{ tag: 'dial-up-internet', label: 'Dial-up internet', n: 3 }, { tag: 'pogs', label: 'Pogs', n: 2 }];
  assert.deepEqual(matchingTopics(tags, ['dial', 'internet']).map((t) => t.tag), ['dial-up-internet']);
  assert.deepEqual(matchingTopics(tags, ['zzz']), []);
  assert.deepEqual(matchingTopics(tags, []), []);
});

test('/search shows matches and topics, is noindex and not cached', async () => {
  const env = await site();
  const res = await get(env, '/search?q=vhs');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-robots-tag'), 'noindex, nofollow');
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const html = await res.text();
  assert.match(html, /<meta name="robots" content="noindex">/);
  assert.match(html, /1 meme for “vhs”/);
  assert.match(html, /href="\/p\/be-kind-rewind"/);
  assert.match(html, /href="\/tag\/vhs"/); // matching topic
  assert.doesNotMatch(html, /hidden-vhs|secret/);
  assert.match(html, /<input id="site-search" type="search" name="q" value="vhs"/); // header box is prefilled
});

test('no results offers topics; no words explains what to type; markup in the query is escaped', async () => {
  const env = await site();
  const none = await (await get(env, '/search?q=zeppelin')).text();
  assert.match(none, /No memes found for “zeppelin”/);
  assert.match(none, /href="\/tag\/pogs"/);
  const blank = await (await get(env, '/search')).text();
  assert.match(blank, /Type a few words/);
  const short = await (await get(env, '/search?q=a')).text();
  assert.match(short, /two letters or more/);
  const xss = await (await get(env, `/search?q=${encodeURIComponent('<img src=x onerror=alert(1)>')}`)).text();
  assert.doesNotMatch(xss, /<img src=x/);
  assert.doesNotMatch(xss, /value="[^"]*<img/);
});

test('every page has a labelled search form; /search is kept out of robots.txt', async () => {
  const env = await site();
  const home = await (await get(env, '/')).text();
  assert.match(home, /<form class="search" role="search" action="\/search" method="get">/);
  assert.match(home, /<label class="visually-hidden" for="site-search">Search memes<\/label>/);
  assert.match(await (await get(env, '/robots.txt')).text(), /Disallow: \/search/);
  assert.doesNotMatch(await (await get(env, '/sitemap.xml')).text(), /\/search/);
});

test('a search counts as a page view without the words', async () => {
  const points = [];
  const env = await site({ ANALYTICS: { writeDataPoint: (p) => points.push(p) } });
  await get(env, '/search?q=dial%20up', UA);
  assert.equal(points.length, 1);
  assert.deepEqual(points[0].blobs.slice(0, 3), ['serve', 'page', '/search']);
  assert.ok(!JSON.stringify(points).includes('dial'));
});

test('the privacy page says searches are not kept', async () => {
  const env = await site();
  assert.match(await (await get(env, '/privacy')).text(), /<h2>Searching<\/h2>/);
});

/* ---- share image ---- */

function fakeImages(calls, { fail = false } = {}) {
  return {
    input(source) {
      const step = { source, options: null };
      calls.push(step);
      return {
        transform(options) {
          step.options = options;
          return this;
        },
        async output(format) {
          if (fail) throw new Error('images binding down');
          step.format = format;
          return { response: () => new Response(new Uint8Array([0xff, 0xd8, 0xff, 9, 9])) };
        }
      };
    }
  };
}

test('post pages point link previews at a 1200x630 card when the Images binding is on', async () => {
  const env = await site({ IMAGES: fakeImages([]) });
  const html = await (await get(env, '/p/be-kind-rewind')).text();
  assert.match(html, /property="og:image" content="https:\/\/xennialmemes.com\/og\/be-kind-rewind.jpg"/);
  assert.match(html, /property="og:image:width" content="1200"/);
  assert.match(html, /property="og:image:height" content="630"/);
  assert.match(html, /property="og:image:type" content="image\/jpeg"/);
  assert.match(html, /name="twitter:card" content="summary_large_image"/);
  assert.match(html, /property="og:image:alt"/);
});

test('without the Images binding, previews use the original and say its real size', async () => {
  const env = await site();
  const html = await (await get(env, '/p/be-kind-rewind')).text();
  assert.match(html, /property="og:image" content="https:\/\/xennialmemes.com\/i\/be-kind-rewind.png"/);
  assert.match(html, /property="og:image:width" content="800"/);
  assert.match(html, /property="og:image:type" content="image\/png"/);
});

test('the card is made once, padded not cropped, stored in R2 and then served from there', async () => {
  const calls = [];
  const env = await site({ IMAGES: fakeImages(calls) });
  const first = await get(env, '/og/be-kind-rewind.jpg');
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('content-type'), 'image/jpeg');
  assert.match(first.headers.get('cache-control'), /max-age=86400/);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].options, { width: 1200, height: 630, fit: 'pad', background: '#e6e5df' });
  assert.equal(calls[0].format.format, 'image/jpeg');
  assert.ok(env.MEDIA.objects.has('og/be-kind-rewind.jpg'));
  const second = await get(env, '/og/be-kind-rewind.jpg');
  assert.equal(second.status, 200);
  assert.equal(calls.length, 1); // no second transformation
});

test('cards exist only for published memes', async () => {
  const env = await site({ IMAGES: fakeImages([]) });
  assert.equal((await get(env, '/og/secret.jpg')).status, 404);
  assert.equal((await get(env, '/og/not-a-meme.jpg')).status, 404);
});

test('if the card cannot be made, the preview falls back to the original image', async () => {
  const quiet = console.error;
  console.error = () => {};
  try {
    const env = await site({ IMAGES: fakeImages([], { fail: true }) });
    const res = await get(env, '/og/pogs-slammer.jpg');
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/i/pogs-slammer.png');
    assert.ok(!env.MEDIA.objects.has('og/pogs-slammer.jpg'));
    const plain = await site();
    assert.equal((await get(plain, '/og/pogs-slammer.jpg')).headers.get('location'), '/i/pogs-slammer.png');
  } finally {
    console.error = quiet;
  }
});
