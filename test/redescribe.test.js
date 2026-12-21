import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createD1, createR2, fakePng, request } from './helpers.js';
import { handleSite } from '../src/site/routes.js';
import { describeImage } from '../src/ingest/redescribe.js';

const verify = (t) => (t === 'admin' ? { personId: 1, level: 3, email: 'boss@example.com' } : t === 'member' ? { personId: 2, level: 1 } : null);
const CUT = `${'word '.repeat(82)}end…`; // 414 characters, as the old trim left it
const FULL = `A sign. It reads: ${'all of it '.repeat(80)}the end.`;

async function site(posts) {
  const env = { DB: createD1(), MEDIA: createR2(), ADMIN_EMAILS: 'boss@example.com' };
  for (const [slug, alt, status = 'published'] of posts) {
    await env.MEDIA.put(`${slug}.png`, fakePng(800, 600, slug), { httpMetadata: { contentType: 'image/png' } });
    env.DB.raw
      .prepare("INSERT INTO xm_post (slug, title, alt_text, description, image_key, mime_type, width, height, drive_file_id, status) VALUES (?, ?, ?, 'd', ?, 'image/png', 800, 600, ?, ?)")
      .run(slug, `Title ${slug}`, alt, `${slug}.png`, slug, status);
  }
  return env;
}
const altOf = (env, slug) => env.DB.raw.prepare('SELECT alt_text FROM xm_post WHERE slug = ?').get(slug).alt_text;
const caller = (env, redescribe) => async (method, query = '', session = 'admin') => {
  const res = await handleSite(request(`/api/site/admin/redescribe${query}`, { method, session }), env, { verifySession: verify, loginEnabled: true, redescribe });
  return { status: res.status, body: await res.json() };
};

test('only cut-off descriptions of published memes are redone, and only that field changes', async () => {
  const env = await site([['cut', CUT], ['fine', 'Short and whole.'], ['trailing', 'He said wait…'], ['long', 'x '.repeat(300)], ['gone', CUT, 'hidden']]);
  const call = caller(env, async ({ bytes, mimeType }) => (assert.ok(bytes.length && mimeType === 'image/png'), FULL));
  assert.equal((await call('POST', '', 'member')).status, 403);
  assert.equal((await call('GET', '', 'member')).status, 403);
  const plan = (await call('GET')).body;
  assert.equal(plan.remaining, 1);
  assert.ok(plan.input_tokens > 0 && plan.output_tokens > 0);
  assert.equal(altOf(env, 'cut'), CUT, 'asking for the estimate changes nothing');

  const { body } = await call('POST');
  assert.deepEqual(body.updated.map((p) => p.slug), ['cut']);
  assert.equal(body.remaining, 0);
  assert.equal(altOf(env, 'cut'), FULL);
  assert.equal(altOf(env, 'gone'), CUT);
  assert.equal(altOf(env, 'trailing'), 'He said wait…');
  assert.equal(env.DB.raw.prepare("SELECT title || description AS t FROM xm_post WHERE slug = 'cut'").get().t, 'Title cutd');
});

test('a failure keeps the old text and does not hold up the rest', async () => {
  const env = await site([['a', CUT], ['b', CUT], ['c', CUT]]);
  let n = 0;
  const call = caller(env, async () => {
    if (++n === 1) throw new Error('Claude declined to describe this image');
    return FULL;
  });
  let before = '';
  let failed = 0;
  let updated = 0;
  for (let i = 0; i < 6; i++) {
    const { body } = await call('POST', `?limit=1${before}`);
    failed += body.failed.length;
    updated += body.updated.length;
    if (!body.next) break;
    before = `&before=${body.next}`;
  }
  assert.deepEqual([updated, failed], [2, 1]);
  assert.equal(altOf(env, 'c'), CUT);
});

test('an edit made while Claude is working wins', async () => {
  const env = await site([['a', CUT]]);
  const call = caller(env, async () => (env.DB.raw.exec("UPDATE xm_post SET alt_text = 'Mine.'"), FULL));
  const { body } = await call('POST');
  assert.equal(body.updated.length, 0);
  assert.equal(body.skipped.length, 1);
  assert.equal(altOf(env, 'a'), 'Mine.');
});

test('the meme page shows the whole description; tiles and link previews a short one', async () => {
  const env = await site([['a', FULL]]);
  const get = async (path) => (await handleSite(request(path), env, { verifySession: verify, loginEnabled: true })).text();
  const page = await get('/p/a');
  assert.ok(page.includes(`<p>${FULL}</p>`));
  assert.ok(page.match(/og:image:alt" content="([^"]*)"/)[1].length <= 420);
  const tile = (await get('/')).match(/class="tile-img"[^>]*><img [^>]*alt="([^"]*)"/)[1];
  assert.ok(tile.length <= 420 && tile.endsWith('…'));
});

test('describeImage asks for the whole transcription and rejects an empty answer', async () => {
  let body;
  const reply = (alt_text) => async (_u, init) => ((body = JSON.parse(init.body)), new Response(JSON.stringify({ content: [{ type: 'text', text: JSON.stringify({ alt_text }) }], stop_reason: 'end_turn' })));
  const args = { bytes: fakePng(10, 10), mimeType: 'image/png', apiKey: 'k' };
  assert.equal(await describeImage({ ...args, fetchImpl: reply(FULL) }), FULL);
  assert.deepEqual(Object.keys(body.output_config.format.schema.properties), ['alt_text']);
  await assert.rejects(describeImage({ ...args, fetchImpl: reply(' ') }), /empty/);
});
