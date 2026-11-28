import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createD1, createR2, fakePng, request } from './helpers.js';
import { handleSite } from '../src/site/routes.js';
import { runIngest } from '../src/ingest/index.js';
import { captionImage } from '../src/ingest/caption.js';
import { rewriteText } from '../src/ingest/rewrite.js';
import { callTool, callWithFallback, modelFor } from '../src/ingest/claude.js';
import { planExamples } from '../src/ingest/examples.js';
import { runTagUpkeep } from '../src/ingest/tagUpkeep.js';
import { recordUsage, usageReport, usageRecorder } from '../src/lib/usage.js';

const TOOL = { name: 't', description: '', input_schema: { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] } };
const reply = (json, usage, stop = 'end_turn') => new Response(JSON.stringify({ stop_reason: stop, usage, content: [{ type: 'text', text: JSON.stringify(json) }] }), { status: 200 });
const rows = (db) => db.raw.prepare('SELECT * FROM xm_usage ORDER BY job, model').all();

test('every answer is counted, including one that was cut off and retried', async () => {
  const db = createD1();
  const answers = [
    reply({ a: '' }, { input_tokens: 100, output_tokens: 50 }, 'max_tokens'),
    reply({ a: 'ok' }, { input_tokens: 100, output_tokens: 80, cache_read_tokens: 0, cache_read_input_tokens: 70, cache_creation_input_tokens: 30 })
  ];
  const out = await callTool({ apiKey: 'k', system: 's', content: [{ type: 'text', text: 'x' }], tool: TOOL, fetchImpl: async () => answers.shift(), onUsage: usageRecorder(db, 'captions') });
  assert.equal(out.a, 'ok');
  const [row] = rows(db);
  assert.deepEqual([row.job, row.calls, row.input_tokens, row.output_tokens, row.cache_read_tokens, row.cache_write_tokens], ['captions', 2, 200, 130, 70, 30]);
});

test('a failing counter never breaks a call, and nothing is stored for a failed call', async () => {
  const out = await callTool({ apiKey: 'k', system: 's', content: [], tool: TOOL, fetchImpl: async () => reply({ a: 'x' }, { input_tokens: 1, output_tokens: 1 }), onUsage: () => { throw new Error('db down'); } });
  assert.equal(out.a, 'x');
  const db = createD1();
  await assert.rejects(callTool({ apiKey: 'k', system: 's', content: [], tool: TOOL, attempts: 1, fetchImpl: async () => new Response('{}', { status: 401 }), onUsage: usageRecorder(db, 'rewrites') }));
  assert.equal(rows(db).length, 0);
  await recordUsage(db, { job: 'x', model: 'm', usage: null });
  await recordUsage({ prepare() { throw new Error('no table'); } }, { job: 'x', model: 'm', usage: { input_tokens: 1 } });
  assert.equal(rows(db).length, 0);
});

test('captions cache the instructions and tag list, and send new tags separately', async () => {
  let body;
  const fetchImpl = async (_u, init) => ((body = JSON.parse(init.body)), reply({ title: 't', alt_text: 'a', description: 'd', filename: 'f', tags: [] }, { input_tokens: 5, output_tokens: 5 }));
  await captionImage({
    bytes: fakePng(10, 10),
    mimeType: 'image/png',
    apiKey: 'k',
    fetchImpl,
    hint: 'vhs',
    vocab: [{ tag: 'pogs', label: 'Pogs', category: 'toys', n: 4 }],
    added: [{ tag: 'vhs', label: 'VHS', category: 'tech' }]
  });
  assert.equal(body.system[0].cache_control.type, 'ephemeral');
  const content = body.messages[0].content;
  assert.deepEqual(content.map((c) => c.type), ['text', 'text', 'image', 'text']);
  assert.ok(content[0].cache_control, 'the shared tag list ends the cached part');
  assert.match(content[0].text, /pogs \| Pogs/);
  assert.equal(content[1].cache_control, undefined, 'tags added this run are not cached');
  assert.match(content[1].text, /vhs \| VHS \| tech/);
  assert.equal(content[2].cache_control, undefined);
  // The cached part is identical from one meme to the next, which is what lets the cache hit.
  const first = JSON.stringify([body.system, content[0]]);
  await captionImage({ bytes: fakePng(20, 20), mimeType: 'image/png', apiKey: 'k', fetchImpl, hint: 'other', vocab: [{ tag: 'pogs', label: 'Pogs', category: 'toys', n: 4 }], added: [] });
  assert.equal(JSON.stringify([body.system, body.messages[0].content[0]]), first);
});

test('rewrites cache their instructions; other jobs do not', async () => {
  let body;
  const fetchImpl = async (_u, init) => ((body = JSON.parse(init.body)), reply({ title: 'T', description: 'd' }, { input_tokens: 1, output_tokens: 1 }));
  await rewriteText({ post: { title: 'Old', description: '', alt_text: 'x' }, apiKey: 'k', fetchImpl });
  assert.ok(Array.isArray(body.system) && body.system[0].cache_control);
  await callTool({ apiKey: 'k', system: 's', content: [], tool: TOOL, fetchImpl: async (_u, init) => ((body = JSON.parse(init.body)), reply({ a: '' }, {})) });
  assert.equal(typeof body.system, 'string');
});

test('the light model is used for simple writing and falls back to the main model if rejected', async () => {
  assert.equal(modelFor({}), 'claude-sonnet-5-5');
  assert.equal(modelFor({ CLAUDE_MODEL: 'main' }, 'light'), 'main');
  assert.equal(modelFor({ CLAUDE_MODEL: 'main', CLAUDE_MODEL_LIGHT: 'small' }, 'light'), 'small');
  assert.equal(modelFor({ CLAUDE_MODEL: 'main', CLAUDE_MODEL_LIGHT: 'small' }), 'main');

  const tried = [];
  const fetchImpl = async (_u, init) => {
    const { model } = JSON.parse(init.body);
    tried.push(model);
    return model === 'small' ? new Response(JSON.stringify({ error: { message: 'model: small' } }), { status: 404 }) : reply({ a: 'ok' }, { input_tokens: 1, output_tokens: 1 });
  };
  const db = createD1();
  const out = await callWithFallback({ apiKey: 'k', model: 'small', fallbackModel: 'main', system: 's', content: [], tool: TOOL, fetchImpl, onUsage: usageRecorder(db, 'tag-examples') });
  assert.equal(out.a, 'ok');
  assert.deepEqual(tried, ['small', 'main']);
  assert.equal(rows(db)[0].model, 'main', 'usage is filed under the model that answered');
  // Real failures are not retried on another model.
  await assert.rejects(
    callWithFallback({ apiKey: 'k', model: 'small', fallbackModel: 'main', system: 's', content: [], tool: TOOL, attempts: 1, fetchImpl: async () => new Response(JSON.stringify({ error: { message: 'bad key' } }), { status: 401 }) }),
    /bad key/
  );
});

test('tag examples and tag intros ask the light model; tag review and consolidation ask the main one', async () => {
  const env = { DB: createD1(), MEDIA: createR2(), DRIVE_FOLDER_ID: 'f', INGEST_BATCH: '10', CLAUDE_MODEL: 'main-model', CLAUDE_MODEL_LIGHT: 'light-model', ANTHROPIC_API_KEY: 'k', TAG_DESCRIBE_MIN: '1' };
  const drive = { listImages: async () => ['a', 'b'].map((n) => ({ id: n, name: `${n}.png`, mimeType: 'image/png' })), download: async (id) => fakePng(10, 10, id) };
  const tags = [{ tag: 'vhs', label: 'VHS', category: 'tech' }];
  await runIngest(env, { drive, caption: async ({ hint }) => ({ title: hint, alt_text: 'a', description: 'd', filename: hint, tags }) });
  const asked = [];
  const call = async (args) => (asked.push([args.tool.name, args.model]), { merges: [], updates: [], descriptions: [], examples: [] });
  await runTagUpkeep(env, { call });
  const intros = asked.find(([name]) => /descri/i.test(name));
  assert.equal(intros?.[1], 'light-model');
  const review = asked.find(([name]) => /organi/i.test(name));
  assert.ok(!review || review[1] === 'main-model');
  asked.length = 0;
  await planExamples(env, { ask: async (args) => (asked.push([args.model, args.fallbackModel]), { examples: [] }) });
  assert.deepEqual(asked[0], ['light-model', 'main-model']);
});

test('usage report groups by job, compares with the prior period, and handles a missing table', async () => {
  const db = createD1();
  const now = new Date('2026-11-27T12:00:00Z');
  const at = (d) => new Date(`${d}T12:00:00Z`);
  await recordUsage(db, { job: 'captions', model: 'm', usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 500, cache_creation_input_tokens: 100 } }, at('2026-11-26'));
  await recordUsage(db, { job: 'captions', model: 'm', usage: { input_tokens: 1000, output_tokens: 200 } }, at('2026-11-27'));
  await recordUsage(db, { job: 'rewrites', model: 'm', usage: { input_tokens: 50, output_tokens: 10 } }, at('2026-11-27'));
  await recordUsage(db, { job: 'captions', model: 'm', usage: { input_tokens: 400, output_tokens: 40 } }, at('2026-10-20'));
  await recordUsage(db, { job: 'captions', model: 'm', usage: { input_tokens: 9, output_tokens: 9 } }, at('2026-08-01'));
  const r = await usageReport(db, { days: 30, now });
  assert.deepEqual(r.totals, { calls: 3, input: 2050, output: 410, cacheRead: 500, cacheWrite: 100 });
  assert.deepEqual(r.prior, { calls: 1, input: 400, output: 40, cacheRead: 0, cacheWrite: 0 });
  assert.deepEqual(r.jobs.map((j) => [j.job, j.name, j.calls]), [['captions', 'New meme captions', 2], ['rewrites', 'Voice rewrites', 1]]);
  assert.deepEqual(r.daily.map((d) => d.day), ['2026-11-26', '2026-11-27']);
  db.raw.exec('DROP TABLE xm_usage');
  assert.equal((await usageReport(db, { now })).configured, false);
});

test('usage endpoint is admin-only and ingest records caption tokens', async () => {
  const env = { DB: createD1(), MEDIA: createR2(), DRIVE_FOLDER_ID: 'f', INGEST_BATCH: '10', ADMIN_EMAILS: 'boss@example.com', ANTHROPIC_API_KEY: 'k' };
  const drive = { listImages: async () => [{ id: 'a', name: 'a.png', mimeType: 'image/png' }], download: async (id) => fakePng(10, 10, id) };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => reply({ title: 'T', alt_text: 'A', description: 'D', filename: 'a-thing', tags: [{ tag: 'vhs', label: 'VHS', category: 'tech' }] }, { input_tokens: 1234, output_tokens: 56 });
  try {
    await runIngest(env, { drive });
  } finally {
    globalThis.fetch = realFetch;
  }
  const deps = { verifySession: (t) => (t === 'admin' ? { personId: 1, level: 3, email: 'boss@example.com' } : null), loginEnabled: true };
  assert.equal((await handleSite(request('/api/site/admin/usage'), env, deps)).status, 403);
  const res = await handleSite(request('/api/site/admin/usage?days=7', { session: 'admin' }), env, deps);
  const report = await res.json();
  assert.equal(report.days, 7);
  assert.deepEqual([report.jobs[0].job, report.totals.calls, report.totals.input, report.totals.output], ['captions', 1, 1234, 56]);
});
