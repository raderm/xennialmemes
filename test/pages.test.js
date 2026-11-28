import test from 'node:test';
import assert from 'node:assert/strict';
import { createD1, request } from './helpers.js';
import { handleSite } from '../src/site/routes.js';
import { sanitizeHtml, safeHref, textOf, getPage } from '../src/lib/pages.js';

test('sanitizer keeps simple formatting and drops everything dangerous', () => {
  assert.equal(sanitizeHtml('<p>Hi <b>there</b> and <i>you</i></p>'), '<p>Hi <strong>there</strong> and <em>you</em></p>');
  assert.equal(sanitizeHtml('<div>One</div><div>Two</div>'), '<p>One</p><p>Two</p>');
  assert.equal(sanitizeHtml('<h1>Big</h1><ul><li>a</li><li>b</li></ul>'), '<h2>Big</h2><ul><li>a</li><li>b</li></ul>');
  // scripts, handlers, styles, odd tags
  assert.equal(sanitizeHtml('<p onclick="x()" style="color:red">ok</p><script>alert(1)</script>'), '<p>ok</p>');
  assert.equal(sanitizeHtml('<img src=x onerror=alert(1)>text<iframe src="//evil"></iframe>'), '<p>text</p>');
  assert.equal(sanitizeHtml('<svg><script>1</script></svg><p>after</p>'), '<p>after</p>');
  assert.equal(sanitizeHtml('<p>unclosed <script>alert(1)'), '<p>unclosed </p>');
  assert.equal(sanitizeHtml('a < b <p>c</p>'), '<p>a &lt; b</p><p>c</p>');
  assert.equal(sanitizeHtml('<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>'), '<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>');
  assert.doesNotMatch(sanitizeHtml('<p<script>>x</p>'), /<script/i);
  // balanced output, no empty blocks
  assert.equal(sanitizeHtml('<p><strong>open'), '<p><strong>open</strong></p>');
  assert.equal(sanitizeHtml('</p></strong><p></p><p><br></p>'), '');
  assert.equal(sanitizeHtml('<p>a</p><p></p><p>b</p>'), '<p>a</p><p>b</p>');
});

test('a bare first line becomes a paragraph', () => {
  assert.equal(sanitizeHtml('Hello<p>Second</p>'), '<p>Hello</p><p>Second</p>');
  assert.equal(sanitizeHtml('Just one line'), '<p>Just one line</p>');
  assert.equal(sanitizeHtml('Some <b>bold</b> start<p>x</p>'), '<p>Some <strong>bold</strong> start</p><p>x</p>');
});

test('links: only http(s) and site paths survive, with noopener', () => {
  assert.equal(sanitizeHtml('<a href="https://example.org/x?a=1&amp;b=2" target="_blank" onclick="x">go</a>'), '<p><a href="https://example.org/x?a=1&amp;b=2" rel="noopener">go</a></p>');
  assert.equal(sanitizeHtml('<a href="/privacy">p</a>'), '<p><a href="/privacy" rel="noopener">p</a></p>');
  for (const bad of ['javascript:alert(1)', 'JaVa\nScRiPt:alert(1)', 'data:text/html,hi', '//evil.example', 'mailto:me@example.org', 'vbscript:x', '']) {
    assert.equal(sanitizeHtml(`<a href="${bad}">t</a>`), '<p>t</p>', bad);
  }
  assert.equal(safeHref('  https://example.org '), 'https://example.org');
  assert.equal(sanitizeHtml('<a href="https://a.example"><a href="https://b.example">x</a></a>'), '<p><a href="https://a.example" rel="noopener">x</a></p>');
  assert.equal(textOf('<p>One</p><p>Two &amp; three</p>'), 'One Two & three');
});

const deps = { verifySession: (t) => (t === 'admin' ? { personId: 1, level: 3, email: 'boss@example.com' } : t === 'member' ? { personId: 2, level: 1 } : null), loginEnabled: true };
const env = () => ({ DB: createD1(), ADMIN_EMAILS: 'boss@example.com', SITE_URL: 'https://xennialmemes.com' });
const save = (e, session, html) =>
  handleSite(request('/api/site/admin/pages/about', { method: 'POST', session, body: { html } }), e, deps);
const get = (e, path) => handleSite(request(path), e, deps);

test('empty About page: no sample text, noindex, not in the sitemap, prompts only in the hidden editor', async () => {
  const e = env();
  const res = await get(e, '/about');
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /<meta name="robots" content="noindex">/);
  assert.match(html, /not been written yet/);
  assert.match(html, /<p class="about-source"><a href="https:\/\/github\.com\/raderm\/xennialmemes"[^>]*><svg[\s\S]*Source code on GitHub/);
  assert.match(html, /<div class="prose" data-about-body><\/div>/);
  assert.match(html, /data-about-editor hidden/);
  assert.match(html, /Who is behind Xennial Memes/);
  assert.doesNotMatch(await (await get(e, '/sitemap.xml')).text(), /\/about/);
});

test('only admins can save; saved text is cleaned, shown, indexed and in the sitemap', async () => {
  const e = env();
  assert.equal((await save(e, undefined, '<p>x</p>')).status, 403);
  assert.equal((await save(e, 'member', '<p>x</p>')).status, 403);
  const ok = await save(e, 'admin', '<p onclick="x">Hello <b>world</b></p><script>alert(1)</script>');
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).html, '<p>Hello <strong>world</strong></p>');
  assert.equal((await getPage(e.DB, 'about')).html, '<p>Hello <strong>world</strong></p>');
  const page = await (await get(e, '/about')).text();
  assert.match(page, /<div class="prose" data-about-body><p>Hello <strong>world<\/strong><\/p><\/div>/);
  assert.doesNotMatch(page, /noindex|alert\(1\)/);
  assert.match(page, /"@type":"AboutPage"/);
  assert.match(page, /<meta name="description" content="Hello world">/);
  assert.match(await (await get(e, '/sitemap.xml')).text(), /<loc>https:\/\/xennialmemes.com\/about<\/loc>/);
  assert.match(await (await get(e, '/')).text(), /<footer[\s\S]*href="\/about"/);
  assert.equal((await save(e, 'admin', 'x'.repeat(60001))).status, 413);
  assert.equal((await save(e, 'admin', '')).status, 200, 'saving empty clears the page');
  assert.match(await (await get(e, '/about')).text(), /noindex/);
});

test('a database without the pages table still serves an empty page', async () => {
  const e = env();
  e.DB.raw.exec('DROP TABLE xm_page');
  assert.equal((await get(e, '/about')).status, 200);
  const res = await save(e, 'admin', '<p>x</p>');
  assert.equal(res.status, 500);
  assert.match((await res.json()).error, /db:migrate:remote/);
});
