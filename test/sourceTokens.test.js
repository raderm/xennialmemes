import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createD1, createR2, fakePng, request } from './helpers.js';
import { handleSite } from '../src/site/routes.js';
import { runIngest } from '../src/ingest/index.js';
import { normalizeCaption } from '../src/ingest/caption.js';
import { listRuledOut, lookUp, lookupModel, normalizeLookup, resolvePending, resolveSource } from '../src/ingest/sources.js';

const verify = (t) => (t === 'admin' ? { personId: 1, level: 3, email: 'boss@example.com' } : null);

/* Memes by Drive file name: the part before the dash is the name the image shows. */
const HINTS = {
  memepage: { name: 'Daily Meme Dump', kind: 'other', evidence: 'caption at the bottom reads Daily Meme Dump' },
  nobody: { name: 'J. Smithers', kind: 'author', evidence: "signature 'J. Smithers'" },
  sarah: { name: 'Sarah Andersen', kind: 'artist', evidence: "signature 'Sarah Andersen'" }
};
function drive(names) {
  return {
    files: names.map((n) => ({ id: n, name: `${n}.png`, mimeType: 'image/png' })),
    async listImages() {
      return this.files;
    },
    download: async (id) => fakePng(800, 600, id)
  };
}
const caption = async ({ hint }) =>
  normalizeCaption({
    title: `Title ${hint}`,
    alt_text: `Alt ${hint}`,
    description: 'desc',
    filename: hint,
    tags: [{ tag: 'pogs', label: 'Pogs', category: 'toys' }],
    source_hint: HINTS[hint.split(/[ -]/)[0]] || { name: '', kind: 'none', evidence: '' }
  });
async function site(names, extra = {}) {
  const env = { DB: createD1(), MEDIA: createR2(), DRIVE_FOLDER_ID: 'f', ADMIN_EMAILS: 'boss@example.com', INGEST_BATCH: '20', ANTHROPIC_API_KEY: 'k', ...extra };
  const d = drive(names);
  await runIngest(env, { drive: d, caption });
  return { env, d };
}
const lookups = [];
const ANSWERS = {
  'daily meme dump': { found: false, reason: 'An anonymous page that reposts memes.' },
  'j. smithers': { found: true, name: 'J. Smithers', kind: 'author', url: null, notable: false, reason: 'No site found.' },
  'sarah andersen': { found: true, name: 'Sarah Andersen', kind: 'artist', url: 'https://sarahcandersen.com', notable: true, confidence: 'high', reason: 'Her site.' }
};
const resolve = async ({ hint, model }) => {
  lookups.push({ name: hint.name, model });
  return normalizeLookup(ANSWERS[hint.name.toLowerCase()], hint);
};
const check = async (url) => ({ ok: true, url });
const status = async (env) =>
  Object.fromEntries((await env.DB.prepare('SELECT p.slug, r.status, r.reason FROM xm_source_proposal r JOIN xm_post p ON p.id = r.post_id').all()).results.map((r) => [r.slug, r.status]));

test('a name ruled out once is ruled out again for later memes, with no new lookup', async () => {
  const { env, d } = await site(['memepage-1', 'nobody-1']);
  lookups.length = 0;
  const first = await resolvePending(env, { resolve, check });
  assert.deepEqual(lookups.map((l) => l.name).sort(), ['Daily Meme Dump', 'J. Smithers']);
  assert.equal(first.dropped, 2);

  // New memes with the same names arrive later.
  d.files.push({ id: 'memepage-2', name: 'memepage-2.png', mimeType: 'image/png' }, { id: 'nobody-2', name: 'nobody-2.png', mimeType: 'image/png' }, { id: 'sarah-1', name: 'sarah-1.png', mimeType: 'image/png' });
  await runIngest(env, { drive: d, caption });
  lookups.length = 0;
  const second = await resolvePending(env, { resolve, check });
  assert.deepEqual(lookups.map((l) => l.name), ['Sarah Andersen'], 'only the new name costs a lookup');
  assert.equal(second.reused, 2);
  const s = await status(env);
  assert.equal(s['memepage-2'], 'none');
  assert.equal(s['nobody-2'], 'none');
  assert.equal(s['sarah-1'], 'proposed');
  const reason = (await env.DB.prepare("SELECT r.reason FROM xm_source_proposal r JOIN xm_post p ON p.id = r.post_id WHERE p.slug = 'memepage-2'").first()).reason;
  assert.equal(reason, 'Ruled out before: An anonymous page that reposts memes.');

  const listed = await listRuledOut(env.DB);
  const dump = listed.find((r) => r.name === 'Daily Meme Dump');
  assert.equal(dump.memes, 2);
  assert.equal(dump.reason, 'An anonymous page that reposts memes.', 'no "Ruled out before:" in the list');
});

test('"Look up again" sends a ruled-out name back for one fresh lookup', async () => {
  const { env } = await site(['nobody-1', 'nobody-2']);
  await resolvePending(env, { resolve, check });
  const call = (path, opts = {}) => handleSite(request(path, opts), env, { verifySession: verify, loginEnabled: true, resolveSource: resolve, checkUrl: check });

  const page = await (await call('/api/site/admin/sources', { session: 'admin' })).json();
  assert.deepEqual(page.ruled_out.map((r) => [r.name, r.memes]), [['J. Smithers', 2]]);
  assert.equal((await call('/api/site/admin/sources/relookup', { method: 'POST', body: { name_key: page.ruled_out[0].name_key } })).status, 403, 'admins only');
  const res = await (await call('/api/site/admin/sources/relookup', { method: 'POST', session: 'admin', body: { name_key: page.ruled_out[0].name_key } })).json();
  assert.equal(res.relookup, 2);
  assert.equal(res.counts.pending, 2);
  assert.equal((await call('/api/site/admin/sources/relookup', { method: 'POST', session: 'admin', body: { name_key: 'nope' } })).status, 404);

  lookups.length = 0;
  await resolvePending(env, { resolve, check });
  assert.deepEqual(lookups.map((l) => l.name), ['J. Smithers'], 'one lookup for the name, not one per meme');
});

test('lookups use SOURCE_LOOKUP_MODEL, and CLAUDE_MODEL when the API rejects it', async () => {
  assert.equal(lookupModel({ CLAUDE_MODEL: 'claude-sonnet-5-5' }), 'claude-sonnet-5-5');
  const env = { CLAUDE_MODEL: 'claude-sonnet-5-5', SOURCE_LOOKUP_MODEL: 'claude-haiku-5-5' };
  assert.equal(lookupModel(env), 'claude-haiku-5-5');

  const models = [];
  const ok = async ({ model }) => (models.push(model), { found: false });
  await lookUp(env, ok, { hint: {} });
  assert.deepEqual(models, ['claude-haiku-5-5']);

  models.length = 0;
  const rejectsHaiku = async ({ model }) => {
    models.push(model);
    if (model === 'claude-haiku-5-5') throw new Error('Claude API error (400): web search is not supported for this model');
    return { found: false };
  };
  const warn = console.warn;
  console.warn = () => {};
  try {
    await lookUp(env, rejectsHaiku, { hint: {} });
  } finally {
    console.warn = warn;
  }
  assert.deepEqual(models, ['claude-haiku-5-5', 'claude-sonnet-5-5']);

  // Out of credit, or a temporary failure: no second try on the pricier model.
  for (const message of ['Claude API error (400): Your credit balance is too low', 'Claude API timed out (tried 2 times)']) {
    models.length = 0;
    await assert.rejects(lookUp(env, async ({ model }) => (models.push(model), Promise.reject(new Error(message))), { hint: {} }));
    assert.deepEqual(models, ['claude-haiku-5-5']);
  }
});

test('a lookup that keeps pausing is sent back at most twice', async () => {
  let calls = 0;
  const fetchImpl = async () => (calls++, new Response(JSON.stringify({ stop_reason: 'pause_turn', content: [{ type: 'server_tool_use', id: `s${calls}`, name: 'web_search', input: {} }], usage: { input_tokens: 5, output_tokens: 1 } })));
  await assert.rejects(resolveSource({ hint: HINTS.sarah, apiKey: 'k', fetchImpl }), /no answer/);
  assert.equal(calls, 3, 'the first request and two resends');
});
