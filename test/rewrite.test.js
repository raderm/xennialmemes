import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createD1, createR2, fakePng, request } from './helpers.js';
import { handleSite } from '../src/site/routes.js';
import { runIngest } from '../src/ingest/index.js';
import { normalizeCaption, captionImage } from '../src/ingest/caption.js';
import { rewriteText } from '../src/ingest/rewrite.js';
import { TEST_PROMPT_BODIES } from './fixtures/prompts.js';

const verify = (t) => (t === 'admin' ? { personId: 1, level: 3, email: 'boss@example.com' } : t === 'member' ? { personId: 2, level: 1 } : null);
const seen = [];
const rewrite = async ({ post, tags, bytes, mimeType }) => {
  seen.push({ id: post.id, tags: tags.map((t) => t.label), hasImage: !!bytes, mimeType });
  if (post.title.includes('broken')) throw new Error('Claude declined');
  return { title: `Voiced ${post.title}`, description: `Wry take on ${post.title}` };
};
const deps = { verifySession: verify, loginEnabled: true, rewrite };
const caption = async ({ hint }) =>
  normalizeCaption({ title: hint, alt_text: `Alt ${hint}`, description: 'plain', filename: hint, tags: [{ tag: 'pogs', label: 'Pogs', category: 'toys' }] });

async function site(names = ['one', 'two', 'three']) {
  const env = { DB: createD1(), MEDIA: createR2(), DRIVE_FOLDER_ID: 'f', ADMIN_EMAILS: 'boss@example.com', INGEST_BATCH: '10' };
  const drive = {
    files: names.map((n) => ({ id: n, name: `${n} meme.png`, mimeType: 'image/png' })),
    async listImages() { return this.files; },
    download: async (id) => fakePng(800, 600, id)
  };
  await runIngest(env, { drive, caption });
  return env;
}
const call = (env, path, opts = {}) => handleSite(request(path, opts), env, deps);

test('the voice from the database reaches both the captioning and rewrite prompts', async () => {
  const systems = [];
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    // With caching on, the system prompt is a list of blocks rather than a string.
    systems.push(typeof body.system === 'string' ? body.system : body.system.map((b) => b.text).join(''));
    const text = body.output_config.format.schema.properties.filename
      ? JSON.stringify({ title: 't', alt_text: 'a', description: 'd', filename: 'f-g', tags: [] })
      : JSON.stringify({ title: 'Dysentery: still undefeated', description: 'd' });
    return new Response(JSON.stringify({ content: [{ type: 'text', text }], stop_reason: 'end_turn' }));
  };
  await captionImage({ bytes: fakePng(10, 10), mimeType: 'image/png', apiKey: 'k', fetchImpl });
  const out = await rewriteText({ post: { title: 'Old', description: '', alt_text: 'x' }, apiKey: 'k', fetchImpl });
  assert.equal(out.title, 'Dysentery: still undefeated');
  for (const system of systems) assert.ok(system.includes(TEST_PROMPT_BODIES.voice));
});

test('rewrites are proposed, reviewed, and only applied ones change the site', async () => {
  const env = await site();
  seen.length = 0;
  assert.equal((await call(env, '/api/site/admin/rewrites/generate', { method: 'POST', session: 'member' })).status, 403);

  const gen = await (await call(env, '/api/site/admin/rewrites/generate?limit=5', { method: 'POST', session: 'admin' })).json();
  assert.equal(gen.proposed, 3);
  assert.deepEqual(gen.counts, { proposed: 3, applied: 0, skipped: 0, manual: 0, failed: 0, remaining: 0, repetitive: 0 });
  assert.ok(seen.every((s) => s.hasImage && s.tags.includes('Pogs')), 'Claude sees the image and the tags');

  // Nothing has changed on the site yet.
  const before = await (await call(env, '/p/one-meme')).text();
  assert.ok(!before.includes('Voiced'));

  const list = await (await call(env, '/api/site/admin/rewrites', { session: 'admin' })).json();
  assert.equal(list.proposals.length, 3);
  const [first, second, third] = list.proposals;
  assert.equal(first.new_title, `Voiced ${first.title}`);

  const res = await (
    await call(env, '/api/site/admin/rewrites/decide', {
      method: 'POST',
      session: 'admin',
      body: { apply: [{ post_id: first.post_id }, { post_id: second.post_id, title: 'My own tweak' }], skip: [third.post_id] }
    })
  ).json();
  assert.equal(res.applied, 2);
  assert.equal(res.skipped, 1);
  assert.deepEqual(res.counts, { proposed: 0, applied: 2, skipped: 1, manual: 0, failed: 0, remaining: 0, repetitive: 0 });

  const page = await (await call(env, `/p/${first.slug}`)).text();
  assert.ok(page.includes(`Voiced ${first.title}`));
  assert.ok(page.includes(`Wry take on ${first.title}`));
  assert.ok((await (await call(env, `/p/${second.slug}`)).text()).includes('My own tweak'));
  const skippedPage = await (await call(env, `/p/${third.slug}`)).text();
  assert.match(skippedPage, new RegExp(`<title>${third.title}`), 'a skipped meme keeps its title');
  // The page address stays the same.
  assert.equal((await call(env, `/p/${first.slug}`)).status, 200);

  // Nothing more to propose: decided memes are never proposed again.
  const again = await (await call(env, '/api/site/admin/rewrites/generate', { method: 'POST', session: 'admin' })).json();
  assert.equal(again.proposed, 0);
});

test('memes edited by hand are left alone, and failures can be retried', async () => {
  const env = await site(['keep', 'broken', 'fine']);
  const posts = (await env.DB.prepare('SELECT id, title FROM xm_post').all()).results;
  const keep = posts.find((p) => p.title.startsWith('keep'));
  const edit = await call(env, `/api/site/admin/posts/${keep.id}/edit`, { method: 'POST', session: 'admin', body: { title: 'Hand written' } });
  assert.equal(edit.status, 200);

  seen.length = 0;
  const gen = await (await call(env, '/api/site/admin/rewrites/generate', { method: 'POST', session: 'admin' })).json();
  assert.ok(!seen.some((s) => s.id === keep.id), 'the hand-edited meme is never sent to Claude');
  assert.equal(gen.proposed, 1);
  assert.equal(gen.failed.length, 1);
  assert.match(gen.failed[0].error, /declined/);
  assert.equal(gen.counts.manual, 1);
  assert.equal(gen.counts.failed, 1);

  // A failure is not retried automatically, only when asked.
  seen.length = 0;
  await call(env, '/api/site/admin/rewrites/generate', { method: 'POST', session: 'admin' });
  assert.equal(seen.length, 0);
  await call(env, '/api/site/admin/rewrites/generate?retry_failed=1', { method: 'POST', session: 'admin' });
  assert.equal(seen.length, 1);
});

test('the review page is admin-only in the browser and kept out of search', async () => {
  const env = await site(['one']);
  assert.equal((await call(env, '/admin/rewrites')).status, 403, 'logged out: no admin page');
  assert.equal((await call(env, '/admin/rewrites', { headers: { cookie: 'xm_admin=member' } })).status, 403, 'members: no admin page');
  const res = await call(env, '/admin/rewrites', { headers: { cookie: 'xm_admin=admin' } });
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.ok(html.includes('data-rewrites'));
  assert.ok(html.includes('noindex'));
  assert.ok((await (await call(env, '/robots.txt')).text()).includes('Disallow: /admin/'));
});

test('Claude calls retry busy or slow responses and say plainly what went wrong', async () => {
  const { callTool } = await import('../src/ingest/claude.js');
  const tool = { name: 't', input_schema: { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] } };
  let calls = 0;
  const flaky = async () => {
    calls++;
    if (calls === 1) return new Response(JSON.stringify({ error: { message: 'Overloaded' } }), { status: 529 });
    return new Response(JSON.stringify({ content: [{ type: 'text', text: '{"a":"ok"}' }], stop_reason: 'end_turn' }));
  };
  assert.deepEqual(await callTool({ apiKey: 'k', system: 's', content: [], tool, fetchImpl: flaky, retryDelayMs: 1 }), { a: 'ok' });
  assert.equal(calls, 2);

  // AbortSignal.timeout doesn't hold the event loop open, so this stand-in does.
  const hangs = (_url, init) =>
    new Promise((_, reject) => {
      const keepAlive = setTimeout(() => {}, 5000);
      init.signal.addEventListener('abort', () => {
        clearTimeout(keepAlive);
        reject(init.signal.reason);
      });
    });
  await assert.rejects(
    callTool({ apiKey: 'k', system: 's', content: [], tool, fetchImpl: hangs, retryDelayMs: 1, timeoutMs: 20, attempts: 2 }),
    /timed out after 0s \(tried 2 times\)/
  );
});

test('the review page lists why rewrites failed', async () => {
  const env = await site(['broken one']);
  await call(env, '/api/site/admin/rewrites/generate', { method: 'POST', session: 'admin' });
  const body = await (await call(env, '/api/site/admin/rewrites', { session: 'admin' })).json();
  assert.equal(body.failures.length, 1);
  assert.match(body.failures[0].error, /declined/);
  assert.ok(body.failures[0].slug);
});

test('hand-edited memes can be re-reviewed without losing the edit until a proposal is applied', async () => {
  const env = await site(['keep', 'broken one']);
  const posts = (await env.DB.prepare('SELECT id, title FROM xm_post').all()).results;
  for (const p of posts) {
    const title = p.title.includes('broken') ? `Mine broken ${p.id}` : `Mine ${p.id}`;
    await call(env, `/api/site/admin/posts/${p.id}/edit`, { method: 'POST', session: 'admin', body: { title } });
  }
  const gen = (q) => call(env, `/api/site/admin/rewrites/generate?${q}`, { method: 'POST', session: 'admin' }).then((r) => r.json());

  const counts = (await (await call(env, '/api/site/admin/rewrites', { session: 'admin' })).json()).counts;
  assert.equal(counts.manual, 2);

  const out = await gen('manual=1');
  assert.equal(out.proposed, 1, 'the failure is not recorded and the other proposal is made');
  assert.equal(out.counts.manual, 1, 'the failed one stays hand-edited, still protected');
  assert.equal(out.counts.failed, 0);
  assert.equal(out.counts.proposed, 1);
  const keep = posts.find((p) => p.title.startsWith('keep'));
  assert.equal(env.DB.raw.prepare('SELECT title FROM xm_post WHERE id = ?').get(keep.id).title, `Mine ${keep.id}`, 'nothing changes until applied');

  const list = await (await call(env, '/api/site/admin/rewrites', { session: 'admin' })).json();
  assert.equal(list.proposals[0].title, `Mine ${keep.id}`);
  await call(env, '/api/site/admin/rewrites/decide', { method: 'POST', session: 'admin', body: { apply: [{ post_id: keep.id }], skip: [] } });
  assert.match(env.DB.raw.prepare('SELECT title FROM xm_post WHERE id = ?').get(keep.id).title, /^Voiced /);
});

test('a Claude answer that does not fit is retried with more room', async () => {
  const { callTool } = await import('../src/ingest/claude.js');
  const tool = { name: 't', input_schema: { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] } };
  const sizes = [];
  const fetchImpl = async (_u, init) => {
    const max = JSON.parse(init.body).max_tokens;
    sizes.push(max);
    return new Response(JSON.stringify(max < 2000 ? { content: [], stop_reason: 'max_tokens' } : { content: [{ type: 'text', text: '{"a":"ok"}' }], stop_reason: 'end_turn' }));
  };
  assert.deepEqual(await callTool({ apiKey: 'k', system: 's', content: [], tool, fetchImpl, maxTokens: 500 }), { a: 'ok' });
  assert.deepEqual(sizes, [500, 2000]);
  await assert.rejects(callTool({ apiKey: 'k', system: 's', content: [], tool, maxTokens: 8000, fetchImpl: async () => new Response(JSON.stringify({ content: [], stop_reason: 'max_tokens' })) }), /ran out of room/);
});
