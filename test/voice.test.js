import test from 'node:test';
import assert from 'node:assert/strict';
import { createD1, createR2, fakePng, request } from './helpers.js';
import { handleSite } from '../src/site/routes.js';
import { runIngest } from '../src/ingest/index.js';
import { normalizeCaption, captionImage } from '../src/ingest/caption.js';
import { rewriteText } from '../src/ingest/rewrite.js';
import { freshnessNote, samplePool, wornOutIn } from '../src/voice.js';
import { TEST_PROMPT_BODIES } from './fixtures/prompts.js';

const REFERENCE_POOL = JSON.parse(TEST_PROMPT_BODIES.voice_reference_pool);

test('wornOutIn spots the overused motifs and leaves ordinary text alone', () => {
  // The list itself comes from the database (test/fixtures/prompts.js here).
  assert.deepEqual(wornOutIn('If you can hum the dial-up song, your KNEES make the same noise'), ['aches']);
  assert.deepEqual(wornOutIn('Zack Morris froze time; we want to freeze our property taxes'), ['money']);
  assert.deepEqual(wornOutIn('Mortgages and bad backs'), ['aches', 'money']);
  assert.deepEqual(wornOutIn('Blowing on the NES cartridge was pure faith; back in the day'), []);
  assert.deepEqual(wornOutIn(''), []);
});

test('samplePool takes from every shelf and never repeats within a call', () => {
  let n = 0;
  const random = () => ((n = (n * 9301 + 49297) % 233280) / 233280);
  const picks = samplePool(random, 8);
  assert.equal(picks.length, 8);
  assert.equal(new Set(picks).size, 8);
  assert.equal(samplePool(Math.random, 50).length, 10, 'never more than the pool holds');
  for (const shelf of Object.values(REFERENCE_POOL)) assert.ok(picks.some((p) => shelf.includes(p)));
  assert.notDeepEqual(samplePool(() => 0.1, 4), samplePool(() => 0.9, 4));
});

test('samplePool reaches every shelf, not just the first few, and favors none for its position', () => {
  const pool = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`shelf ${i}`, Array.from({ length: i === 19 ? 30 : 3 }, (_, j) => `${i}-${j}`)]));
  const seen = new Map();
  for (let run = 0; run < 2000; run++) {
    const picks = samplePool(Math.random, 5, pool);
    assert.equal(new Set(picks.map((p) => p.split('-')[0])).size, 5, 'five different shelves');
    for (const p of picks) seen.set(p.split('-')[0], (seen.get(p.split('-')[0]) || 0) + 1);
  }
  assert.equal(seen.size, 20, 'every shelf comes up');
  assert.ok(seen.get('19') > seen.get('0') * 2, 'the last shelf, ten times bigger, comes up more often than the first');
});

test('freshnessNote lists the newest memes, flags their worn motifs, and keeps the pool optional', () => {
  const note = freshnessNote({
    recent: [
      { title: 'The modem song of our people', description: 'Your knees make the same noise now.' },
      { title: 'Pogs were currency', description: 'Recess had a stock market.' }
    ],
    random: () => 0
  });
  assert.match(note, /- The modem song of our people \/ Your knees make the same noise now\./);
  assert.match(note, /Don't echo their jokes/);
  assert.match(note, /lean on aches/);
  assert.match(note, /Only if an outside nod would fit this meme precisely/);
  assert.match(note, /Usually none will fit/);
  assert.doesNotMatch(freshnessNote({ recent: [{ title: 'Pogs', description: 'Slammers.' }] }), /lean on/);
  assert.ok(freshnessNote({ recent: Array.from({ length: 30 }, (_, i) => ({ title: `T${i}` })) }).split('\n').filter((l) => l.startsWith('- ')).length <= 10);
});

function claudeFake(seen) {
  return async (_url, init) => {
    const body = JSON.parse(init.body);
    seen.push(body);
    const isCaption = !!body.output_config.format.schema.properties.filename;
    const text = isCaption
      ? JSON.stringify({ title: `Fresh ${seen.length}`, alt_text: 'a', description: `Angle ${seen.length}`, filename: `f-${seen.length}`, tags: [] })
      : JSON.stringify({ title: 'New angle', description: 'A different take.' });
    return new Response(JSON.stringify({ content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200 });
  };
}
const textOf = (body) => body.messages[0].content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');

test('each new caption sees the memes before it, including ones made earlier in the same run', async () => {
  const seen = [];
  const fetchImpl = claudeFake(seen);
  const env = { DB: createD1(), MEDIA: createR2(), DRIVE_FOLDER_ID: 'f', INGEST_BATCH: '5' };
  const drive = { listImages: async () => ['a', 'b', 'c'].map((id) => ({ id, name: `${id}.png`, mimeType: 'image/png' })), download: async (id) => fakePng(800, 600, id) };
  const caption = (args) => captionImage({ ...args, apiKey: 'k', fetchImpl });
  await runIngest(env, { drive, caption, log: { error() {} } });
  assert.equal(seen.length, 3);
  assert.doesNotMatch(textOf(seen[0]), /newest memes/);
  assert.match(textOf(seen[1]), /- Fresh 1 \/ Angle 1/);
  assert.match(textOf(seen[2]), /- Fresh 2 \/ Angle 2\n- Fresh 1 \/ Angle 1/);
  assert.ok(seen.every((b) => /Only if an outside nod/.test(textOf(b))));
  // The note sits after the cached tag list, so it never breaks the cache.
  for (const b of seen) {
    const blocks = b.messages[0].content;
    const note = blocks.findIndex((c) => c.type === 'text' && /outside nod/.test(c.text));
    assert.ok(blocks.slice(note).every((c) => !c.cache_control));
  }
});

test('rewrites are told when the current text leans on a worn motif', async () => {
  const seen = [];
  await rewriteText({ post: { title: 'The modem song', description: 'Your knees make that noise now.', alt_text: 'a modem' }, fresh: 'NOTE', apiKey: 'k', fetchImpl: claudeFake(seen) });
  assert.match(textOf(seen[0]), /leans on aches, which the site has overused/);
  assert.match(textOf(seen[0]), /NOTE/);
  const plain = [];
  await rewriteText({ post: { title: 'Pogs', description: 'Recess currency.', alt_text: 'pogs' }, apiKey: 'k', fetchImpl: claudeFake(plain) });
  assert.doesNotMatch(textOf(plain[0]), /overused/);
});

test('"Freshen repetitive" re-proposes memes with worn motifs, even rewritten ones, but never hand-edited ones', async () => {
  const env = { DB: createD1(), MEDIA: createR2(), DRIVE_FOLDER_ID: 'f', ADMIN_EMAILS: 'boss@example.com', INGEST_BATCH: '10' };
  const texts = { a: ['Dial-up song', 'Your knees make that noise.'], b: ['Saved by the Bell', 'We wanted to freeze our property taxes.'], c: ['Pogs', 'Recess currency.'], d: ['Bedtime', 'Bedtime is a treat now.'] };
  const drive = { listImages: async () => Object.keys(texts).map((id) => ({ id, name: `${id}.png`, mimeType: 'image/png' })), download: async (id) => fakePng(800, 600, id) };
  await runIngest(env, { drive, caption: async ({ hint }) => normalizeCaption({ title: texts[hint][0], alt_text: 'alt', description: texts[hint][1], filename: `m-${hint}`, tags: [] }), log: { error() {} } });
  const id = (title) => env.DB.raw.prepare('SELECT id FROM xm_post WHERE title = ?').get(title).id;
  env.DB.raw.prepare("INSERT INTO xm_rewrite (post_id, status) VALUES (?, 'applied')").run(id('Saved by the Bell'));
  env.DB.raw.prepare("INSERT INTO xm_rewrite (post_id, status) VALUES (?, 'manual')").run(id('Bedtime'));

  const asked = [];
  const deps = {
    verifySession: (t) => (t === 'admin' ? { personId: 1, level: 3, email: 'boss@example.com' } : null),
    loginEnabled: true,
    rewrite: async ({ post, fresh }) => {
      asked.push({ title: post.title, fresh });
      return { title: `Fresh ${post.title}`, description: 'A different angle.' };
    }
  };
  const call = (path, opts = {}) => handleSite(request(path, { session: 'admin', ...opts }), env, deps);
  const before = await (await call('/api/site/admin/rewrites')).json();
  assert.equal(before.counts.repetitive, 2);
  const res = await (await call('/api/site/admin/rewrites/generate?limit=5&repeats=1', { method: 'POST' })).json();
  assert.equal(res.proposed, 2);
  assert.deepEqual(asked.map((a) => a.title).sort(), ['Dial-up song', 'Saved by the Bell']);
  assert.ok(asked.every((a) => /newest memes/.test(a.fresh)));
  assert.ok(asked.every((a) => !a.fresh.includes(`- ${a.title} /`)), 'a meme is not shown itself as a recent one');
  assert.equal(env.DB.raw.prepare('SELECT status FROM xm_rewrite WHERE post_id = ?').get(id('Saved by the Bell')).status, 'proposed');
  assert.equal(env.DB.raw.prepare('SELECT status FROM xm_rewrite WHERE post_id = ?').get(id('Bedtime')).status, 'manual');
  assert.equal(res.counts.repetitive, 0, 'waiting proposals are not offered again');
  const page = await (await handleSite(request('/admin/rewrites', { headers: { cookie: 'xm_admin=admin' } }), env, deps)).text();
  assert.match(page, /data-rewrites-repeats hidden/);
});
