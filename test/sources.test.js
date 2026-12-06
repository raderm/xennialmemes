import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createD1, createR2, fakePng, request } from './helpers.js';
import { handleSite } from '../src/site/routes.js';
import { runIngest } from '../src/ingest/index.js';
import { captionImage, normalizeCaption } from '../src/ingest/caption.js';
import { checkSourceLinks, normalizeLookup, resolvePending, resolveSource, scanSources, textHint } from '../src/ingest/sources.js';
import { checkUrl, cleanUrl, creditFor, hintKeys, listSources, matchSource, normalizeHint, saveSource } from '../src/lib/sources.js';
import { getPostBySlug } from '../src/lib/db.js';
import { sourceCredit } from '../src/site/render.js';

const verify = (t) => (t === 'admin' ? { personId: 1, level: 3, email: 'boss@example.com' } : t === 'member' ? { personId: 2, level: 1 } : null);

/** Captions by Drive file name: "xkcd-…" memes carry an xkcd title panel (no web address, so a lookup is needed), "plain-…" ones name no one. */
const HINTS = {
  xkcd: { name: 'xkcd', kind: 'webcomic', evidence: 'title panel reads xkcd' },
  sarah: { name: 'Sarah Andersen', kind: 'artist', evidence: "signature 'Sarah Andersen' bottom right" },
  twain: { name: 'Mark Twain', kind: 'historical', evidence: 'quote ends — Mark Twain' },
  evil: { name: '<script>alert(1)</script>', kind: 'author', evidence: 'caption' }
};
const caption = async ({ hint }) => {
  const key = hint.split(' ')[0];
  return normalizeCaption({
    title: `Title ${hint}`,
    alt_text: `Alt ${hint}`,
    description: 'desc',
    filename: hint,
    tags: [{ tag: 'pogs', label: 'Pogs', category: 'toys' }],
    source_hint: HINTS[key] || { name: '', kind: 'none', evidence: '' }
  });
};

function drive(names) {
  return {
    files: names.map((n) => ({ id: n, name: `${n} meme.png`, mimeType: 'image/png' })),
    async listImages() {
      return this.files;
    },
    download: async (id) => fakePng(800, 600, id)
  };
}

async function site(names) {
  const env = { DB: createD1(), MEDIA: createR2(), DRIVE_FOLDER_ID: 'f', ADMIN_EMAILS: 'boss@example.com', INGEST_BATCH: '20', ANTHROPIC_API_KEY: 'k' };
  const d = drive(names);
  await runIngest(env, { drive: d, caption });
  return { env, d };
}

const lookups = [];
const LOOKUP = {
  xkcd: { found: true, name: 'xkcd', person_name: 'Randall Munroe', kind: 'webcomic', url: 'https://xkcd.com/', notable: true, confidence: 'high', reason: 'Official site.' },
  'sarah andersen': { found: true, name: 'Sarah Andersen', person_name: null, kind: 'artist', url: 'https://sarahcandersen.com', notable: true, confidence: 'high', reason: 'Her site.' },
  'mark twain': { found: true, name: 'Mark Twain', kind: 'historical', url: 'https://en.wikipedia.org/wiki/Mark_Twain', confidence: 'high', reason: 'Wikipedia.' }
};
const resolve = async ({ hint }) => {
  lookups.push(hint.name);
  if (hint.name === 'boom') throw new Error('web search is not enabled');
  return normalizeLookup(LOOKUP[hint.name.toLowerCase()] || { found: true, name: hint.name, kind: hint.kind, url: null, notable: true, reason: 'No site found.' }, hint);
};
const checks = [];
const check = async (url, { kind } = {}) => {
  checks.push(url);
  if (/broken/.test(url)) return { ok: false, reason: 'the site answered 404' };
  return { ok: true, url };
};
const deps = { verifySession: verify, loginEnabled: true, resolveSource: resolve, checkUrl: check };
const call = (env, path, opts = {}) => handleSite(request(path, opts), env, deps);
const page = async (env, slug) => (await call(env, `/p/${slug}`)).text();
const status = async (env) =>
  Object.fromEntries((await env.DB.prepare('SELECT p.slug, r.status FROM xm_source_proposal r JOIN xm_post p ON p.id = r.post_id').all()).results.map((r) => [r.slug, r.status]));

test('a new meme naming a new maker waits for lookup and review; nothing shows until applied', async () => {
  const { env } = await site(['xkcd-1', 'xkcd-2', 'plain-1']);
  assert.deepEqual(await status(env), { 'xkcd-1-meme': 'pending', 'xkcd-2-meme': 'pending', 'plain-1-meme': 'none' });
  assert.doesNotMatch(await page(env, 'xkcd-1-meme'), /post-credit/);

  lookups.length = 0;
  checks.length = 0;
  const run = await resolvePending(env, { resolve, check });
  assert.deepEqual(lookups, ['xkcd'], 'two memes with one maker cost one lookup');
  assert.deepEqual(checks, ['https://xkcd.com/'], 'the link is checked before it is proposed');
  assert.equal(run.proposed, 2);
  assert.deepEqual(await status(env), { 'xkcd-1-meme': 'proposed', 'xkcd-2-meme': 'proposed', 'plain-1-meme': 'none' });
  assert.doesNotMatch(await page(env, 'xkcd-1-meme'), /post-credit/, 'still nothing on the page before review');

  // Members can't see or decide proposals.
  assert.equal((await call(env, '/api/site/admin/sources', { session: 'member' })).status, 403);
  const listing = await (await call(env, '/api/site/admin/sources', { session: 'admin' })).json();
  assert.equal(listing.proposals.length, 2);
  assert.equal(listing.proposals[0].hint.evidence, 'title panel reads xkcd');

  // One approval credits every meme waiting with that name.
  const id = listing.proposals[0].post_id;
  const decided = await (await call(env, '/api/site/admin/sources/decide', { method: 'POST', session: 'admin', body: { apply: [{ post_id: id }] } })).json();
  assert.equal(decided.applied, 2);
  for (const slug of ['xkcd-1-meme', 'xkcd-2-meme']) {
    const html = await page(env, slug);
    assert.match(html, /<span class="credit-verb">Comic by<\/span> Randall Munroe <span aria-hidden="true">·<\/span> <a href="https:\/\/xkcd.com\/" rel="noopener" target="_blank">xkcd/);
    const ld = JSON.parse(html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1]);
    const image = ld['@graph'].find((n) => n['@type'] === 'ImageObject');
    assert.deepEqual(image.creator, { '@type': 'Person', name: 'Randall Munroe', url: 'https://xkcd.com/' });
    assert.equal(image.creditText, 'Randall Munroe (xkcd)');
  }
  assert.doesNotMatch(await page(env, 'plain-1-meme'), /post-credit/);
  const plainLd = (await page(env, 'plain-1-meme')).match(/"creditText":"([^"]+)"/)[1];
  assert.equal(plainLd, 'Xennial Memes', 'memes with no source keep the site as the credit');
});

test('a maker already in the registry is credited on arrival, with no lookup', async () => {
  const { env, d } = await site(['xkcd-1']);
  await resolvePending(env, { resolve, check });
  const [{ post_id }] = (await (await call(env, '/api/site/admin/sources', { session: 'admin' })).json()).proposals;
  await call(env, '/api/site/admin/sources/decide', { method: 'POST', session: 'admin', body: { apply: [{ post_id }] } });

  d.files.push({ id: 'xkcd-9', name: 'xkcd-9 meme.png', mimeType: 'image/png' });
  lookups.length = 0;
  await runIngest(env, { drive: d, caption });
  assert.equal((await status(env))['xkcd-9-meme'], 'applied');
  assert.match(await page(env, 'xkcd-9-meme'), /Comic by<\/span> Randall Munroe/);
  await resolvePending(env, { resolve, check });
  assert.deepEqual(lookups, [], 'nothing left to look up');
});

test('the caption prompt asks for evidence from the image, never a guess', async () => {
  let body;
  const fetchImpl = async (_url, init) => {
    body = JSON.parse(init.body);
    const text = JSON.stringify({ title: 't', alt_text: 'a', description: 'd', filename: 'f-g', tags: [], source_hint: { name: '', kind: 'none', evidence: '' } });
    return new Response(JSON.stringify({ content: [{ type: 'text', text }], stop_reason: 'end_turn' }));
  };
  const out = await captionImage({ bytes: fakePng(10, 10), mimeType: 'image/png', apiKey: 'k', sources: ['xkcd'], fetchImpl });
  assert.equal(out.source_hint, null, 'kind "none" means no source');
  const system = body.system.map((b) => b.text).join('');
  assert.match(system, /Never guess a maker from drawing style/);
  assert.ok(body.output_config.format.schema.required.includes('source_hint'));
  assert.match(body.messages[0].content[0].text, /Sources the site already credits.*xkcd/);
});

test('hints and matching: handles, domains and spellings find the same source; shared hosts never match', async () => {
  assert.equal(normalizeHint({ name: 'unknown', kind: 'artist' }), null);
  assert.equal(normalizeHint({ name: 'X', kind: 'none' }), null);
  assert.deepEqual(hintKeys({ name: '@PoorlyDrawnLines', evidence: 'handle @poorlydrawnlines and poorlydrawnlines.com' }), ['poorlydrawnlines', 'poorlydrawnlines.com']);
  const db = createD1();
  await saveSource(db, { name: 'Poorly Drawn Lines', kind: 'webcomic', url: 'https://poorlydrawnlines.com' });
  await saveSource(db, { name: 'Some Artist', kind: 'artist', url: 'https://www.instagram.com/someartist' });
  const sources = await listSources(db);
  assert.equal(matchSource(sources, { name: 'poorlydrawnlines.com', evidence: '' })?.name, 'Poorly Drawn Lines');
  assert.equal(matchSource(sources, { name: 'POORLY DRAWN LINES', evidence: '' })?.name, 'Poorly Drawn Lines');
  assert.equal(matchSource(sources, { name: 'Someone Else', evidence: 'watermark instagram.com' }), null, 'instagram.com says nothing about whose');
});

test('links: https only, no reposting sites, Wikipedia for historical figures, dead and parked links refused', async () => {
  assert.equal(cleanUrl('xkcd.com'), 'https://xkcd.com/');
  assert.equal(cleanUrl('http://xkcd.com/#top'), 'https://xkcd.com/');
  assert.equal(cleanUrl('javascript:alert(1)'), null);
  assert.equal(cleanUrl('https://www.pinterest.com/pin/1'), null);
  assert.equal(cleanUrl('https://knowyourmeme.com/memes/x'), null);

  const html = (text, status = 200, url) => {
    const res = new Response(text, { status, headers: { 'content-type': 'text/html' } });
    if (url) Object.defineProperty(res, 'url', { value: url });
    return res;
  };
  assert.equal((await checkUrl('https://xkcd.com', { fetchImpl: async () => html('<h1>xkcd</h1>') })).ok, true);
  assert.equal((await checkUrl('https://gone.example', { fetchImpl: async () => html('nope', 404) })).ok, false);
  assert.equal((await checkUrl('https://parked.example', { fetchImpl: async () => html('This domain is for sale!') })).ok, false);
  assert.equal((await checkUrl('https://shy.example', { fetchImpl: async () => html('denied', 403) })).ok, true, 'robot-shy sites still count');
  assert.equal((await checkUrl('https://short.example', { fetchImpl: async () => html('x', 200, 'https://www.redbubble.com/shop') })).ok, false, 'a redirect to a store is refused');
  assert.equal((await checkUrl('https://marktwain.example', { kind: 'historical', fetchImpl: async () => html('x') })).ok, false);
  assert.equal((await checkUrl('https://en.wikipedia.org/wiki/Mark_Twain', { kind: 'historical', fetchImpl: async () => html('x') })).ok, true);
  assert.equal((await checkUrl('https://x.example', { fetchImpl: async () => Promise.reject(new Error('dns')) })).ok, false);

  // A lookup whose link fails the check is proposed by name only, saying why.
  const { env } = await site(['sarah-1']);
  await resolvePending(env, { resolve: async ({ hint }) => normalizeLookup({ ...LOOKUP['sarah andersen'], url: 'https://broken.example' }, hint), check });
  const row = await env.DB.prepare('SELECT status, url, reason FROM xm_source_proposal').first();
  assert.equal(row.status, 'proposed');
  assert.equal(row.url, null);
  assert.match(row.reason, /broken\.example.*404/);
});

test('authors with no site of their own are credited by name only; historical quotes link Wikipedia', async () => {
  assert.deepEqual(creditFor({ name: 'Jane Doe', kind: 'author', url: null }), { verb: 'Words by', who: 'Jane Doe', url: null, linkText: '', historical: false });
  assert.equal(sourceCredit({ name: 'Jane Doe', kind: 'author', url: null }), '<p class="post-credit"><span class="credit-verb">Words by</span> Jane Doe</p>');
  assert.equal(sourceCredit({ name: 'Sarah Andersen', kind: 'artist', url: 'https://www.instagram.com/sarahandersen/' }), '<p class="post-credit"><span class="credit-verb">Art by</span> Sarah Andersen</p>', 'a stored social link is never shown');
  assert.match(sourceCredit({ name: 'Sarah Andersen', kind: 'artist', url: 'https://sarahcandersen.com/' }), /Art by<\/span> Sarah Andersen <span aria-hidden="true">·<\/span> <a href="https:\/\/sarahcandersen.com\/"[^>]*>sarahcandersen.com</);
  const twain = sourceCredit({ name: 'Mark Twain', kind: 'historical', url: 'https://en.wikipedia.org/wiki/Mark_Twain' });
  assert.match(twain, /Quote attributed to<\/span> <a href="https:\/\/en.wikipedia.org\/wiki\/Mark_Twain"[^>]*>Mark Twain.*<\/a> on Wikipedia/);
  // A lookup that offers a non-Wikipedia link for a historical figure keeps the name and drops the link.
  assert.equal(normalizeLookup({ found: true, name: 'Mark Twain', kind: 'historical', url: 'https://twainquotes.com' }, { name: 'Mark Twain', kind: 'historical' }).url, null);

  const { env } = await site(['twain-1']);
  await resolvePending(env, { resolve, check });
  const [{ post_id }] = (await (await call(env, '/api/site/admin/sources', { session: 'admin' })).json()).proposals;
  await call(env, '/api/site/admin/sources/decide', { method: 'POST', session: 'admin', body: { apply: [{ post_id }] } });
  const html = await page(env, 'twain-1-meme');
  assert.match(html, /Quote attributed to/);
  assert.doesNotMatch(html, /"creator"/, 'a quoted figure is not the image’s creator');
});

test('review: edits are applied, bad links refused, skipped memes never come back', async () => {
  const { env } = await site(['sarah-1', 'evil-1']);
  await resolvePending(env, { resolve, check });
  const { proposals } = await (await call(env, '/api/site/admin/sources', { session: 'admin' })).json();
  const sarah = proposals.find((p) => p.name === 'Sarah Andersen');
  const evil = proposals.find((p) => p.name.includes('script'));

  const bad = await (await call(env, '/api/site/admin/sources/decide', { method: 'POST', session: 'admin', body: { apply: [{ post_id: sarah.post_id, url: 'https://pinterest.com/sarah' }] } })).json();
  assert.equal(bad.applied, 0);
  assert.match(bad.errors[0].error, /isn't a link that can be shown/);

  const ok = await (
    await call(env, '/api/site/admin/sources/decide', {
      method: 'POST',
      session: 'admin',
      body: { apply: [{ post_id: sarah.post_id, url: 'https://sarahandersen.example/comics' }], skip: [evil.post_id] }
    })
  ).json();
  assert.equal(ok.applied, 1);
  assert.equal(ok.skipped, 1);
  assert.match(await page(env, 'sarah-1-meme'), /sarahandersen.example\/comics/);
  assert.equal((await status(env))['evil-1-meme'], 'skipped');
  assert.equal((await scanSources(env, { detect: async () => assert.fail('nothing left to scan') })).scanned, 0);
});

test('names are escaped in the credit line and the review data', async () => {
  const html = sourceCredit({ name: '<script>alert(1)</script>', kind: 'author', url: 'https://ok.example/"onmouseover="x' });
  assert.doesNotMatch(html, /<script>|"onmouseover/);
  assert.match(html, /&lt;script&gt;/);
});

test('the Edit button sets, changes and clears a source by hand, and the finder leaves it alone', async () => {
  const { env } = await site(['plain-1', 'xkcd-1']);
  const id = (await env.DB.prepare("SELECT id FROM xm_post WHERE slug = 'plain-1-meme'").first()).id;
  const edit = (source) => call(env, `/api/site/admin/posts/${id}/edit`, { method: 'POST', session: 'admin', body: { source } });

  assert.equal((await edit({ name: 'Jane Doe', kind: 'author', url: 'not a url at all' })).status, 400);
  assert.equal((await edit({ name: 'Mark Twain', kind: 'historical', url: 'https://twain.example' })).status, 400);
  const saved = await (await edit({ name: 'Jane Doe', kind: 'author', url: '' })).json();
  assert.equal(saved.source.name, 'Jane Doe');
  assert.match(await page(env, 'plain-1-meme'), /Words by<\/span> Jane Doe<\/p>/);
  assert.equal((await status(env))['plain-1-meme'], 'manual');

  const got = await (await call(env, `/api/site/admin/posts/${id}`, { session: 'admin' })).json();
  assert.equal(got.source.name, 'Jane Doe');
  assert.ok(got.known_sources.some((s) => s.name === 'Jane Doe'));

  // Saving the dialog without touching the source changes nothing.
  await call(env, `/api/site/admin/posts/${id}/edit`, { method: 'POST', session: 'admin', body: { title: 'New', source: { name: 'Jane Doe', kind: 'author', url: '', person_name: '' } } });
  assert.match(await page(env, 'plain-1-meme'), /Jane Doe/);

  await edit({ name: '' });
  assert.doesNotMatch(await page(env, 'plain-1-meme'), /post-credit/);
  assert.equal((await status(env))['plain-1-meme'], 'manual');
});

test('lookups that fail are kept with the reason and can be retried', async () => {
  const { env } = await site(['xkcd-1']);
  await env.DB.prepare("UPDATE xm_source_proposal SET hint = ?, name_key = 'boom'").bind(JSON.stringify({ name: 'boom', kind: 'author', evidence: 'x' })).run();
  const first = await resolvePending(env, { resolve, check });
  assert.equal(first.failed.length, 1);
  const { failures, counts } = await (await call(env, '/api/site/admin/sources', { session: 'admin' })).json();
  assert.equal(counts.failed, 1);
  assert.match(failures[0].error, /web search is not enabled/);
  await env.DB.prepare("UPDATE xm_source_proposal SET hint = ?, name_key = 'xkcd'").bind(JSON.stringify(HINTS.xkcd)).run();
  const retried = await (await call(env, '/api/site/admin/sources/resolve?retry_failed=1', { method: 'POST', session: 'admin' })).json();
  assert.equal(retried.proposed, 1);
});

test('backfill: alt text first, the image only when the text names no one', async () => {
  // Older memes: ingested before the finder existed, so they have no proposal row.
  const env = { DB: createD1(), MEDIA: createR2(), DRIVE_FOLDER_ID: 'f', INGEST_BATCH: '20', ANTHROPIC_API_KEY: 'k' };
  const older = async ({ hint }) => normalizeCaption({ title: hint, alt_text: hint.startsWith('web') ? 'A comic. Watermark: poorlydrawnlines.com' : hint.startsWith('quote') ? '"Be yourself." — Oscar Wilde' : 'A cat.', description: '', filename: hint, tags: [] });
  await runIngest(env, { drive: drive(['web-1', 'quote-1', 'cat-1']), caption: older });
  await env.DB.prepare('DELETE FROM xm_source_proposal').run();

  assert.deepEqual(textHint('A comic. Watermark: poorlydrawnlines.com'), { name: 'poorlydrawnlines.com', kind: 'other', evidence: 'the image shows the address poorlydrawnlines.com' });
  assert.equal(textHint('"Be yourself." — Oscar Wilde').name, 'Oscar Wilde');
  assert.equal(textHint('Screenshot of reddit.com and xennialmemes.com'), null);

  const looked = [];
  const detect = async ({ altText, bytes }) => {
    looked.push(altText);
    assert.ok(bytes?.length, 'the image is sent');
    return normalizeHint({ name: '', kind: 'none', evidence: '' });
  };
  const out = await scanSources(env, { detect });
  assert.deepEqual(looked, ['A cat.'], 'only the meme whose text names no one costs an image look');
  assert.equal(out.scanned, 3);
  assert.equal(out.found, 2);
  assert.deepEqual(await status(env), { 'web-1-meme': 'pending', 'quote-1-meme': 'pending', 'cat-1-meme': 'none' });
});

test('the web-search lookup: tool settings, a paused turn, and a JSON answer', async () => {
  const bodies = [];
  const replies = [
    { stop_reason: 'pause_turn', content: [{ type: 'server_tool_use', id: 's1', name: 'web_search', input: { query: 'xkcd' } }], usage: { input_tokens: 10, output_tokens: 5 } },
    { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Here: {"found": true, "name": "xkcd", "person_name": "Randall Munroe", "kind": "webcomic", "url": "http://xkcd.com", "confidence": "high", "reason": "Its own site."}' }], usage: { input_tokens: 20, output_tokens: 9 } }
  ];
  const usage = [];
  const fetchImpl = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return new Response(JSON.stringify(replies.shift()));
  };
  const out = await resolveSource({ hint: HINTS.xkcd, apiKey: 'k', fetchImpl, onUsage: (u) => usage.push(u) });
  assert.deepEqual(out, { found: true, name: 'xkcd', person_name: 'Randall Munroe', kind: 'webcomic', url: 'https://xkcd.com/', notable: false, confidence: 'high', reason: 'Its own site.' });
  assert.equal(bodies.length, 2);
  const tool = bodies[0].tools[0];
  assert.equal(tool.type, 'web_search_20250305');
  assert.equal(tool.max_uses, 2, "two searches per lookup");
  assert.ok(tool.blocked_domains.includes('pinterest.com'));
  assert.equal(bodies[1].messages[1].role, 'assistant', 'the paused turn is sent back to finish');
  assert.equal(usage.length, 2);

  const err = async () => new Response(JSON.stringify({ error: { message: 'web search is disabled for this organization' } }), { status: 400 });
  await assert.rejects(resolveSource({ hint: HINTS.xkcd, apiKey: 'k', fetchImpl: err }), /disabled/);
});

test('daily link check: two failures hide the link, the name stays', async () => {
  const { env } = await site(['sarah-1']);
  await resolvePending(env, { resolve, check });
  const [{ post_id }] = (await (await call(env, '/api/site/admin/sources', { session: 'admin' })).json()).proposals;
  await call(env, '/api/site/admin/sources/decide', { method: 'POST', session: 'admin', body: { apply: [{ post_id }] } });
  const failing = async () => ({ ok: false, reason: 'the site answered 500' });
  await checkSourceLinks(env, { check: failing });
  assert.match(await page(env, 'sarah-1-meme'), /sarahcandersen\.com/, 'one failure is forgiven');
  const second = await checkSourceLinks(env, { check: failing });
  assert.equal(second.broken, 1);
  const html = await page(env, 'sarah-1-meme');
  assert.match(html, /Art by<\/span> Sarah Andersen<\/p>/);
  assert.doesNotMatch(html, /sarahcandersen\.com/);
  // Fixing it on the registry list brings the link back.
  const [source] = (await (await call(env, '/api/site/admin/sources', { session: 'admin' })).json()).registry;
  assert.equal(source.link_status, 'broken');
  await call(env, `/api/site/admin/sources/registry/${source.id}`, { method: 'POST', session: 'admin', body: { url: 'https://sarahcandersen.com/new' } });
  assert.match(await page(env, 'sarah-1-meme'), /sarahcandersen\.com\/new/);
});

test('removing a source from the registry removes its credits', async () => {
  const { env } = await site(['xkcd-1']);
  await resolvePending(env, { resolve, check });
  const [{ post_id }] = (await (await call(env, '/api/site/admin/sources', { session: 'admin' })).json()).proposals;
  await call(env, '/api/site/admin/sources/decide', { method: 'POST', session: 'admin', body: { apply: [{ post_id }] } });
  const [source] = (await (await call(env, '/api/site/admin/sources', { session: 'admin' })).json()).registry;
  assert.equal(source.posts, 1);
  assert.equal((await call(env, `/api/site/admin/sources/registry/${source.id}`, { method: 'DELETE', session: 'admin' })).status, 200);
  assert.doesNotMatch(await page(env, 'xkcd-1-meme'), /post-credit/);
});

test('a meme page reads its source in the same single query, by primary key', async () => {
  const { env } = await site(['xkcd-1']);
  const seen = [];
  const spy = { ...env.DB, prepare: (sql) => (seen.push(sql), env.DB.prepare(sql)) };
  await getPostBySlug(spy, 'xkcd-1-meme');
  assert.equal(seen.length, 1);
  const plan = env.DB.raw.prepare(`EXPLAIN QUERY PLAN ${seen[0]}`).all().map((r) => r.detail).join(' | ');
  assert.doesNotMatch(plan, /SCAN (xm_source|xm_post_source)\b/);
});

test('pages still work if the code is deployed before the migration', async () => {
  const { env } = await site(['xkcd-1']);
  env.DB.raw.exec('DROP TABLE xm_post_source; DROP TABLE xm_source_proposal; DROP TABLE xm_source;');
  const res = await call(env, '/p/xkcd-1-meme');
  assert.equal(res.status, 200);
  assert.doesNotMatch(await res.text(), /post-credit/);
  assert.equal((await resolvePending(env, { resolve, check })).looked_up, 0);
  assert.deepEqual(await checkSourceLinks(env, { check }), { checked: 0, broken: 0 });
  // A new meme still ingests.
  const d = drive(['xkcd-2']);
  const out = await runIngest(env, { drive: d, caption });
  assert.equal(out.created.length, 1);
});

test('X is never linked: refused everywhere, in lookups, review and the Edit dialog', async () => {
  for (const url of ['https://x.com/someartist', 'https://twitter.com/someartist', 'https://www.x.com/a', 'https://mobile.twitter.com/a', 'x.com/a']) {
    assert.equal(cleanUrl(url), null, url);
  }
  assert.equal(cleanUrl('https://xkcd.com'), 'https://xkcd.com/', 'look-alike names are fine');
  assert.equal((await checkUrl('https://t.example', { fetchImpl: async () => Object.defineProperty(new Response('x'), 'url', { value: 'https://x.com/a' }) })).ok, false, 'a redirect to X is refused');
  assert.equal(sourceCredit({ name: 'Some Artist', kind: 'artist', url: 'https://x.com/someartist' }), '<p class="post-credit"><span class="credit-verb">Art by</span> Some Artist</p>');

  // The lookup is told to skip X, and an X link it returns anyway becomes name-only.
  const bodies = [];
  const fetchImpl = async (_u, init) => {
    bodies.push(JSON.parse(init.body));
    const text = '{"found": true, "name": "Some Artist", "kind": "artist", "url": "https://x.com/someartist", "confidence": "high", "reason": "Their X account."}';
    return new Response(JSON.stringify({ stop_reason: 'end_turn', content: [{ type: 'text', text }] }));
  };
  const out = await resolveSource({ hint: { name: 'Some Artist', kind: 'artist', evidence: 'signature' }, apiKey: 'k', fetchImpl });
  assert.equal(out.url, null);
  assert.ok(bodies[0].tools[0].blocked_domains.includes('x.com'));
  assert.ok(bodies[0].tools[0].blocked_domains.includes('twitter.com'));
  assert.match(bodies[0].system, /never X/);

  // Admins can't set an X link by hand or in review.
  const { env } = await site(['plain-1']);
  const id = (await env.DB.prepare("SELECT id FROM xm_post WHERE slug = 'plain-1-meme'").first()).id;
  const res = await call(env, `/api/site/admin/posts/${id}/edit`, { method: 'POST', session: 'admin', body: { source: { name: 'Some Artist', kind: 'artist', url: 'https://x.com/someartist' } } });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /or X\./);
});

test('meme generators, sharing sites and anonymous meme pages are never a source', async () => {
  const { isUgcName, SOURCE_RULES } = await import('../src/lib/sources.js');
  for (const name of ['imgflip.com', 'Imgflip', 'made with Mematic', 'iFunny', '9GAG', 'makeameme.org', 'Kapwing', 'via Reddit', 'tumblr']) {
    assert.equal(isUgcName(name), true, name);
    assert.equal(normalizeHint({ name, kind: 'other', evidence: 'watermark' }), null, name);
  }
  for (const name of ['xkcd', 'Sarah Andersen', 'The Oatmeal', 'imgflipper fan art']) assert.equal(isUgcName(name), false, name);
  assert.equal(textHint('A comic. imgflip.com in the corner'), null);
  assert.equal(textHint('makeameme.org watermark, signed theoatmeal.com').name, 'theoatmeal.com', 'a generator watermark does not hide the real one');
  assert.match(SOURCE_RULES, /anonymous accounts that collect or repost memes/);

  // The lookup says an anonymous meme page isn't a maker: nothing is proposed or credited.
  const { env } = await site(['sarah-1']);
  await env.DB.prepare("UPDATE xm_source_proposal SET hint = ?, name_key = 'sarcastic moms club'").bind(JSON.stringify({ name: 'Sarcastic Moms Club', kind: 'author', evidence: 'page name in the bottom corner' })).run();
  const out = await resolvePending(env, {
    resolve: async ({ hint }) => normalizeLookup({ found: false, reason: 'An anonymous Instagram meme page that reposts memes.' }, hint),
    check
  });
  assert.equal(out.dropped, 1);
  assert.equal(out.proposed, 0);
  const row = await env.DB.prepare('SELECT status, reason FROM xm_source_proposal').first();
  assert.deepEqual({ ...row }, { status: 'none', reason: 'An anonymous Instagram meme page that reposts memes.' });
  assert.equal((await (await call(env, '/api/site/admin/sources', { session: 'admin' })).json()).proposals.length, 0);
  assert.doesNotMatch(await page(env, 'sarah-1-meme'), /post-credit/);
});

test('social media profiles and meme makers are never linked', async () => {
  for (const url of [
    'https://www.instagram.com/someartist',
    'https://bsky.app/profile/someartist.bsky.social',
    'https://www.facebook.com/someartist',
    'https://www.threads.net/@someartist',
    'https://mastodon.art/@someartist',
    'https://www.tiktok.com/@someartist',
    'https://www.youtube.com/@someartist',
    'https://www.patreon.com/someartist',
    'https://ko-fi.com/someartist',
    'https://linktr.ee/someartist',
    'https://makeameme.org/meme/x',
    'https://imgflip.com/i/abc',
    'https://www.kapwing.com/x'
  ]) {
    assert.equal(cleanUrl(url), null, url);
  }
  for (const url of ['https://sarahcandersen.com/', 'https://www.gocomics.com/calvinandhobbes', 'https://medium.com/@writer', 'https://en.wikipedia.org/wiki/Mark_Twain']) {
    assert.ok(cleanUrl(url), url);
  }
  // A lookup that returns a social link keeps a notable maker by name, and the prompt rules them out.
  const out = normalizeLookup({ found: true, name: 'Some Artist', kind: 'artist', url: 'https://instagram.com/someartist', notable: true }, { name: 'Some Artist', kind: 'artist' });
  assert.equal(out.url, null);
  assert.equal(out.notable, true);
  let system;
  await resolveSource({
    hint: HINTS.sarah,
    apiKey: 'k',
    fetchImpl: async (_u, init) => {
      system = JSON.parse(init.body).system;
      return new Response(JSON.stringify({ stop_reason: 'end_turn', content: [{ type: 'text', text: '{"found": false}' }] }));
    }
  });
  assert.match(system, /Never give a social media or profile link/);
  assert.match(system, /Never give a meme maker/);
});

test('a name with no link is credited only when the person is notable', async () => {
  const lookup = (notable) => async ({ hint }) => normalizeLookup({ found: true, name: 'Jane Doe', kind: 'author', url: 'https://instagram.com/janedoe', notable, reason: 'Only has Instagram.' }, hint);

  const quiet = await site(['sarah-1']);
  const dropped = await resolvePending(quiet.env, { resolve: lookup(false), check });
  assert.equal(dropped.dropped, 1);
  const row = await quiet.env.DB.prepare('SELECT status, reason FROM xm_source_proposal').first();
  assert.equal(row.status, 'none');
  assert.match(row.reason, /not notable enough/);
  assert.doesNotMatch(await page(quiet.env, 'sarah-1-meme'), /post-credit/);

  const known = await site(['sarah-1']);
  const kept = await resolvePending(known.env, { resolve: lookup(true), check });
  assert.equal(kept.proposed, 1);
  const proposal = await known.env.DB.prepare('SELECT status, url FROM xm_source_proposal').first();
  assert.equal(proposal.status, 'proposed');
  assert.equal(proposal.url, null, 'credited by name, never the Instagram link');

  // A link that fails its check counts as no link: dropped unless notable.
  const broken = await site(['sarah-1']);
  await resolvePending(broken.env, { resolve: async ({ hint }) => normalizeLookup({ found: true, name: 'Jane Doe', kind: 'author', url: 'https://broken.example', notable: false }, hint), check });
  assert.equal((await broken.env.DB.prepare('SELECT status FROM xm_source_proposal').first()).status, 'none');
});

test('stock photo watermarks are never a source or a link', async () => {
  const { isUgcName, SOURCE_RULES } = await import('../src/lib/sources.js');
  for (const name of ['shutterstock', 'Shutterstock.com', 'Getty Images', 'iStock', 'iStock by Getty Images', 'Adobe Stock', 'alamy', 'Alamy Stock Photo', 'Dreamstime', '123RF', 'depositphotos.com', 'Unsplash', 'Pexels', 'Pixabay', 'Freepik', 'via Getty Images']) {
    assert.equal(isUgcName(name), true, name);
    assert.equal(normalizeHint({ name, kind: 'other', evidence: 'watermark across the photo' }), null, name);
  }
  for (const url of ['https://www.shutterstock.com/image-photo/x', 'https://www.gettyimages.com/detail/x', 'https://www.istockphoto.com/photo/x', 'https://stock.adobe.com/images/x', 'https://unsplash.com/@photographer', 'https://www.pexels.com/photo/x', 'https://www.alamy.com/x']) {
    assert.equal(cleanUrl(url), null, url);
  }
  assert.equal(textHint('A man shrugging. Watermark: shutterstock.com'), null);
  assert.equal(textHint('Watermark dreamstime.com; comic signed theoatmeal.com').name, 'theoatmeal.com');
  assert.match(SOURCE_RULES, /stock photo sites/);
  let system;
  await resolveSource({
    hint: HINTS.sarah,
    apiKey: 'k',
    fetchImpl: async (_u, init) => {
      const body = JSON.parse(init.body);
      system = body.system;
      assert.ok(body.tools[0].blocked_domains.includes('shutterstock.com'));
      return new Response(JSON.stringify({ stop_reason: 'end_turn', content: [{ type: 'text', text: '{"found": false}' }] }));
    }
  });
  assert.match(system, /stock photo site or agency/);
});

test('social media usernames are never credited, Tumblr included', async () => {
  const { isSocialUsername } = await import('../src/lib/sources.js');
  const social = [
    { name: 'sadcatdance', evidence: 'Tumblr post by sadcatdance' },
    { name: 'goth-mom-1979', evidence: 'username at the top of a tumblr screenshot' },
    { name: 'thatsthejoke', evidence: 'reblogged from thatsthejoke' },
    { name: '@someone', evidence: 'tweet screenshot' },
    { name: 'u/throwaway123', evidence: 'Reddit comment' },
    { name: 'pizzalover88', evidence: 'posted by pizzalover88' },
    { name: '@jane.doe', evidence: 'Instagram post' }
  ];
  for (const h of social) assert.equal(isSocialUsername(h), true, h.name);
  const fine = [
    { name: '@poorlydrawnlines', evidence: 'watermark @poorlydrawnlines bottom right' },
    { name: 'xkcd', evidence: 'watermark xkcd.com' },
    { name: 'Sarah Andersen', evidence: 'Instagram post signed Sarah Andersen' },
    { name: 'theoatmeal.com', evidence: 'tumblr screenshot showing theoatmeal.com' }
  ];
  for (const h of fine) assert.equal(isSocialUsername(h), false, h.name);

  // New memes: dropped at once, no lookup, no review.
  const env = { DB: createD1(), MEDIA: createR2(), DRIVE_FOLDER_ID: 'f', INGEST_BATCH: '20', ANTHROPIC_API_KEY: 'k' };
  const tumblr = async ({ hint }) =>
    normalizeCaption({ title: hint, alt_text: 'a', description: '', filename: hint, tags: [], source_hint: { name: 'sadcatdance', kind: 'author', evidence: 'Tumblr post by sadcatdance' } });
  await runIngest(env, { drive: drive(['t-1']), caption: tumblr });
  const row = await env.DB.prepare('SELECT status, reason FROM xm_source_proposal').first();
  assert.equal(row.status, 'none');
  assert.match(row.reason, /social media username/);
  lookups.length = 0;
  await resolvePending(env, { resolve, check });
  assert.deepEqual(lookups, []);
  assert.doesNotMatch(await page(env, 't-1-meme'), /post-credit/);

  const { SOURCE_RULES } = await import('../src/lib/sources.js');
  assert.match(SOURCE_RULES, /Usernames on a screenshot of a Tumblr/);
});

test('credits made under earlier rules are cleaned up', async () => {
  const { auditSources } = await import('../src/ingest/sources.js');
  const env = { DB: createD1(), MEDIA: createR2(), DRIVE_FOLDER_ID: 'f', INGEST_BATCH: '20', ANTHROPIC_API_KEY: 'k', ADMIN_EMAILS: 'boss@example.com' };
  await runIngest(env, { drive: drive(['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel']), caption });
  const db = env.DB;
  const ids = Object.fromEntries((await db.prepare('SELECT id, slug FROM xm_post').all()).results.map((r) => [r.slug[0], r.id]));
  // What the old rules could have left behind, all credited:
  const credit = async (letter, source, evidence) => {
    const id = await saveSource(db, source);
    await db.prepare("INSERT OR REPLACE INTO xm_source_proposal (post_id, status, hint, name_key, name) VALUES (?, 'applied', ?, ?, ?)")
      .bind(ids[letter], JSON.stringify({ name: source.name, kind: source.kind, evidence }), source.name.toLowerCase(), source.name).run();
    await db.prepare('INSERT OR REPLACE INTO xm_post_source (post_id, source_id) VALUES (?, ?)').bind(ids[letter], id).run();
  };
  await credit('a', { name: 'sadcatdance', kind: 'author', url: null }, 'Tumblr post by sadcatdance');
  await credit('b', { name: 'Imgflip', kind: 'other', url: null }, 'watermark imgflip.com');
  await credit('c', { name: 'Some Artist', kind: 'artist', url: null }, 'signature');
  await db.prepare("UPDATE xm_source SET url = 'https://www.instagram.com/someartist' WHERE name = 'Some Artist'").run(); // stored before the rule
  await credit('d', { name: 'Famous Author', kind: 'author', url: null }, 'signature');
  await credit('e', { name: 'xkcd', kind: 'webcomic', url: 'https://xkcd.com' }, 'watermark xkcd.com');
  await credit('f', { name: 'Mark Twain', kind: 'historical', url: 'https://en.wikipedia.org/wiki/Mark_Twain' }, 'quote ends — Mark Twain');
  await credit('g', { name: 'hand-set-user', kind: 'author', url: null }, 'Tumblr post');
  await db.prepare("UPDATE xm_source_proposal SET status = 'manual' WHERE post_id = ?").bind(ids.g).run();
  // A name-only proposal from before, waiting for review:
  await db.prepare("INSERT OR REPLACE INTO xm_source_proposal (post_id, status, hint, name_key, name, url) VALUES (?, 'proposed', ?, 'nobody special', 'Nobody Special', NULL)")
    .bind(ids.h, JSON.stringify({ name: 'Nobody Special', kind: 'author', evidence: 'signature' })).run();

  const asked = [];
  const relookup = async ({ hint }) => {
    asked.push(hint.name);
    return normalizeLookup({ found: true, name: hint.name, kind: hint.kind, url: null, notable: hint.name === 'Famous Author' }, hint);
  };
  const first = await auditSources(env, { limit: 5, resolve: relookup, check });
  assert.equal(first.removed, 3, 'sadcatdance, Imgflip, and Some Artist (only an Instagram link, not notable)');
  assert.equal(first.delinked, 1);
  assert.deepEqual(asked.sort(), ['Famous Author', 'Some Artist']);

  const names = (await listSources(db)).map((s) => s.name).sort();
  assert.deepEqual(names, ['Famous Author', 'Mark Twain', 'hand-set-user', 'xkcd']);
  assert.doesNotMatch(await page(env, 'alpha-meme'), /post-credit/);
  assert.doesNotMatch(await page(env, 'charlie-meme'), /post-credit|instagram/);
  assert.match(await page(env, 'delta-meme'), /Words by<\/span> Famous Author<\/p>/);
  assert.match(await page(env, 'echo-meme'), /xkcd/);
  assert.match(await page(env, 'golf-meme'), /hand-set-user/, 'hand-set credits are left alone');
  assert.equal((await status(env))['hotel-meme'], 'pending', 'an old name-only proposal goes back for a lookup under the notable rule');

  // Second run: nothing left to re-check, no lookups.
  asked.length = 0;
  const second = await auditSources(env, { limit: 5, resolve: relookup, check });
  assert.deepEqual(asked, []);
  assert.equal(second.removed, 0);
  assert.equal((await status(env))['hotel-meme'], 'pending');

  // From the Sources page too.
  const res = await call(env, '/api/site/admin/sources/recheck', { method: 'POST', session: 'admin' });
  assert.equal(res.status, 200);
  assert.equal((await call(env, '/api/site/admin/sources/recheck', { method: 'POST', session: 'member' })).status, 403);
});
