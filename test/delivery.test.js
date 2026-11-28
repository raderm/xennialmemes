import test from 'node:test';
import assert from 'node:assert/strict';
import { createD1, createR2, request } from './helpers.js';
import { handleSite } from '../src/site/routes.js';
import { contentSecurityPolicy, withSecurityHeaders } from '../src/lib/security.js';
import { HIDDEN_PREFIX, imageKeys, setImagesVisible, variantKey } from '../src/lib/media.js';

const deps = { loginEnabled: false, verifySession: () => null };
const get = (env, path, headers = {}) => handleSite(request(path, { headers }), env, deps);

function fakeImages(calls, { fail = false } = {}) {
  return {
    input(source) {
      const step = { source };
      calls.push(step);
      return {
        transform(options) {
          step.options = options;
          return this;
        },
        async output(format) {
          if (fail) throw new Error('images down');
          step.format = format;
          return { response: () => new Response(new Uint8Array([0x52, 0x49, 0x46, 0x46, 7, 7])) };
        }
      };
    }
  };
}

async function site(extra = {}) {
  const env = { DB: createD1(), MEDIA: createR2(), SITE_URL: 'https://xennialmemes.com', ...extra };
  const add = async (slug, { width = 3000, height = 2000, mime = 'image/png', ext = 'png', status = 'published' } = {}) => {
    await env.DB.prepare('INSERT INTO xm_post (slug, title, alt_text, tags, image_key, mime_type, width, height, drive_file_id, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(slug, slug, 'alt', '[]', `${slug}.${ext}`, mime, width, height, `d-${slug}`, status)
      .run();
    await env.MEDIA.put(`${slug}.${ext}`, new Uint8Array([1, 2, 3]), { httpMetadata: { contentType: mime } });
  };
  await add('big');
  await add('medium', { width: 1200, height: 900 });
  await add('small', { width: 600, height: 400 });
  await add('wiggle', { mime: 'image/gif', ext: 'gif' });
  return Object.assign(env, { add });
}

/* ---- headers ---- */

test('pages get a policy that allows scripts only from the site, and Turnstile only on /contact', () => {
  const home = contentSecurityPolicy({}, { path: '/' });
  assert.match(home, /default-src 'self'/);
  assert.match(home, /script-src 'self'(;|$)/);
  assert.doesNotMatch(home, /script-src[^;]*unsafe-inline/);
  assert.doesNotMatch(home, /challenges\.cloudflare\.com/);
  assert.match(home, /frame-src 'none'/);
  assert.match(home, /connect-src 'self' https:\/\/delegate\.engine9\.ai/);
  assert.match(home, /object-src 'none'/);
  assert.match(home, /frame-ancestors 'none'/);
  assert.match(home, /form-action 'self'/);
  assert.match(home, /base-uri 'self'/);
  const contact = contentSecurityPolicy({}, { path: '/contact' });
  assert.match(contact, /script-src 'self' https:\/\/challenges\.cloudflare\.com/);
  assert.match(contact, /frame-src https:\/\/challenges\.cloudflare\.com/);
  assert.match(contentSecurityPolicy({ DELEGATE_URL: 'https://login.example.org/x' }, {}), /connect-src 'self' https:\/\/login\.example\.org(;|$)/);
  assert.doesNotMatch(contentSecurityPolicy({}, { secure: false }), /upgrade-insecure-requests/);
});

test('every page is sent with the policy and the other security headers', async () => {
  const env = await site();
  for (const path of ['/', '/tags', '/p/big', '/about', '/privacy', '/contact', '/search?q=big', '/admin/stats']) {
    const res = await get(env, path);
    assert.ok(res.headers.get('content-security-policy'), path);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff', path);
    assert.equal(res.headers.get('x-frame-options'), 'DENY', path);
    assert.equal(res.headers.get('referrer-policy'), 'strict-origin-when-cross-origin', path);
    assert.match(res.headers.get('permissions-policy'), /camera=\(\)/, path);
    assert.match(res.headers.get('strict-transport-security'), /max-age=31536000/, path);
  }
  assert.match((await get(env, '/contact')).headers.get('content-security-policy'), /challenges\.cloudflare\.com/);
  assert.doesNotMatch((await get(env, '/about')).headers.get('content-security-policy'), /challenges\.cloudflare\.com/);
});

test('CSP_MODE can switch the policy to report-only or off', async () => {
  const report = await get(await site({ CSP_MODE: 'report-only' }), '/');
  assert.equal(report.headers.get('content-security-policy'), null);
  assert.ok(report.headers.get('content-security-policy-report-only'));
  const off = await get(await site({ CSP_MODE: 'off' }), '/');
  assert.equal(off.headers.get('content-security-policy'), null);
  assert.equal(off.headers.get('content-security-policy-report-only'), null);
  assert.equal(off.headers.get('x-content-type-options'), 'nosniff');
});

test('no page has an inline script or inline event handler for the policy to block', async () => {
  const env = await site();
  for (const path of ['/', '/p/big', '/tags', '/about', '/privacy', '/contact', '/search?q=big', '/admin/alerts', '/admin/duplicates']) {
    const html = await (await get(env, path)).text();
    const scripts = [...html.matchAll(/<script\b([^>]*)>/g)].map((m) => m[1]);
    for (const attrs of scripts) assert.match(attrs, /src=|type="application\/(json|ld\+json)"/, `${path}: <script${attrs}>`);
    assert.doesNotMatch(html, /\son[a-z]+\s*=\s*["']/i, `${path} has an inline handler`);
    assert.doesNotMatch(html, /href="javascript:/i, path);
  }
});

test('the page settings are a JSON block that cannot break out of its tag', async () => {
  const env = await site({ SITE_NAME: '</script><b>' });
  const html = await (await get(env, '/')).text();
  const block = /<script type="application\/json" id="xm-config">(.*?)<\/script>/.exec(html);
  assert.ok(block);
  assert.ok(JSON.parse(block[1]));
  assert.doesNotMatch(block[1], /</);
});

test('images are sent locked down, and keep their own content type', async () => {
  const env = await site();
  const res = await get(env, '/i/big.png');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/png');
  assert.match(res.headers.get('content-security-policy'), /default-src 'none'.*sandbox/);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('cross-origin-resource-policy'), 'cross-origin');
});

test('withSecurityHeaders leaves non-responses and redirects working', () => {
  assert.equal(withSecurityHeaders(null, {}, request('/')), null);
  const res = withSecurityHeaders(Response.redirect('https://xennialmemes.com/', 301), {}, request('/'));
  assert.equal(res.status, 301);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
});

/* ---- resized copies ---- */

test('a big meme page offers resized copies, keeps the original as the link, and says what each is', async () => {
  const env = await site({ IMAGES: fakeImages([]) });
  const html = await (await get(env, '/p/big')).text();
  assert.match(html, /<a href="\/i\/big\.png"><img src="\/v\/1600\/big\.png" srcset="\/v\/800\/big\.png 800w, \/v\/1600\/big\.png 1600w"/);
  assert.match(html, /sizes="\(max-width: 900px\) 100vw, 60vw"/);
  assert.match(html, /width="3000" height="2000" fetchpriority="high" decoding="async"/);
  assert.match(html, /data-src="\/i\/big\.png"/, 'download still uses the original');
});

test('a meme a little wider than the copies offers the original too; small and animated ones stay as they are', async () => {
  const env = await site({ IMAGES: fakeImages([]) });
  assert.match(await (await get(env, '/p/medium')).text(), /srcset="\/v\/800\/medium\.png 800w, \/i\/medium\.png 1200w"/);
  const small = await (await get(env, '/p/small')).text();
  assert.match(small, /<img src="\/i\/small\.png"/);
  assert.doesNotMatch(small, /srcset=/);
  assert.match(await (await get(env, '/p/wiggle')).text(), /<img src="\/i\/wiggle\.gif"/);
});

test('without the Images binding the page uses the original', async () => {
  const html = await (await get(await site(), '/p/big')).text();
  assert.match(html, /<img src="\/i\/big\.png"/);
  assert.doesNotMatch(html, /srcset=/);
});

test('a resized copy is made once, never enlarged, stored, and then served from R2', async () => {
  const calls = [];
  const env = await site({ IMAGES: fakeImages(calls) });
  const first = await get(env, '/v/800/big.png');
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('content-type'), 'image/webp');
  assert.match(first.headers.get('cache-control'), /max-age=86400/);
  assert.deepEqual(calls[0].options, { width: 800, fit: 'scale-down' });
  assert.equal(calls[0].format.format, 'image/webp');
  assert.ok(env.MEDIA.objects.has('v/800/big.png.webp'));
  const second = await get(env, '/v/800/big.png');
  assert.equal(second.status, 200);
  assert.equal(second.headers.get('content-type'), 'image/webp');
  assert.equal(calls.length, 1);
});

test('only the listed widths, only published memes, and failures fall back to the original', async () => {
  const quiet = console.error;
  console.error = () => {};
  try {
    const env = await site({ IMAGES: fakeImages([]) });
    assert.equal((await get(env, '/v/999/big.png')).status, 404);
    assert.equal((await get(env, '/v/800/nope.png')).status, 404);
    assert.equal((await get(env, '/v/800/hidden/big.png')).status, 404);
    assert.equal((await get(env, '/v/800/..%2Fbig.png')).status, 404);
    const gif = await get(env, '/v/800/wiggle.gif');
    assert.equal(gif.status, 302);
    assert.equal(gif.headers.get('location'), '/i/wiggle.gif');
    const broken = await site({ IMAGES: fakeImages([], { fail: true }) });
    assert.equal((await get(broken, '/v/800/big.png')).headers.get('location'), '/i/big.png');
    assert.ok(!broken.MEDIA.objects.has('v/800/big.png.webp'));
    assert.equal((await get(await site(), '/v/800/big.png')).headers.get('location'), '/i/big.png');
  } finally {
    console.error = quiet;
  }
});

test('hiding a meme takes its resized copies down with it, and unhiding brings them back', async () => {
  const env = await site({ IMAGES: fakeImages([]) });
  env.DB.raw.prepare("INSERT INTO xm_state (key, value) VALUES ('images_split', '1')").run();
  await get(env, '/v/800/big.png');
  await get(env, '/v/1600/big.png');
  assert.equal((await get(env, '/v/800/big.png')).status, 200);
  const post = { image_key: 'big.png', thumb_key: null };
  assert.deepEqual(imageKeys(post), ['big.png', variantKey('big.png', 800), variantKey('big.png', 1600)]);
  await setImagesVisible(env.MEDIA, post, false);
  assert.ok(env.MEDIA.objects.has(`${HIDDEN_PREFIX}v/800/big.png.webp`));
  assert.ok(!env.MEDIA.objects.has('v/800/big.png.webp'));
  assert.equal((await get(env, '/v/800/big.png')).status, 404, 'a hidden meme has no copies to serve or make');
  assert.equal((await get(env, '/i/big.png')).status, 404);
  await setImagesVisible(env.MEDIA, post, true);
  assert.equal((await get(env, '/v/800/big.png')).status, 200);
});

/* ---- loading the first row ---- */

test('the first tiles load at once (the first two with priority); later ones are lazy', async () => {
  const env = await site();
  for (let i = 0; i < 8; i++) await env.add(`m${i}`, { width: 600, height: 400 });
  const html = await (await get(env, '/')).text();
  const imgs = [...html.matchAll(/<img src="\/i\/[^"]+" alt="alt"[^>]*>/g)].map((m) => m[0]);
  assert.equal(imgs.length, 12);
  assert.equal(imgs.filter((i) => i.includes('loading="lazy"')).length, 6);
  assert.equal(imgs.filter((i) => i.includes('fetchpriority="high"')).length, 2);
  assert.ok(imgs.slice(0, 6).every((i) => !i.includes('loading="lazy"')));
  assert.ok(imgs.slice(6).every((i) => i.includes('loading="lazy"')));
});
