import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createD1, createR2, fakePng } from './helpers.js';
import { runIngest } from '../src/ingest/index.js';
import { normalizeCaption } from '../src/ingest/caption.js';
import { runTagUpkeep } from '../src/ingest/tagUpkeep.js';
import { planExamples } from '../src/ingest/examples.js';
import { planConsolidation } from '../src/ingest/consolidate.js';
import { lightCaller } from '../src/ingest/claude.js';
import { callWorkersAi, embedTexts, isWorkersModel, textToVector, vectorToText } from '../src/lib/workersAi.js';
import { nearest, reviewShortlist, tagVectors } from '../src/lib/tagEmbeddings.js';
import { collectAlerts } from '../src/lib/alerts.js';

const TEXT_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
const EMBED_MODEL = '@cf/baai/bge-base-en-v1.5';
const TOOL = { name: 't', description: 'JSON.', input_schema: { type: 'object', properties: { items: { type: 'array' } }, required: ['items'] } };

/* Fake embeddings: tags about the same thing share a direction, everything else is its own. */
const GROUPS = [
  ['pogs', 'milk caps', 'slammers', 'tazos'],
  ['aim', 'away message', 'buddy list', 'screen names'],
  ['floppy disk', 'zip disk']
];
const DIMS = 32;
function fakeVector(text) {
  const v = new Array(DIMS).fill(0);
  const g = GROUPS.findIndex((group) => group.includes(text.toLowerCase()));
  if (g >= 0) v[g] = 1;
  else v[3 + ([...text].reduce((h, c) => h * 31 + c.charCodeAt(0), 7) % (DIMS - 3))] = 1;
  return v;
}

/** A stand-in for the AI binding: embeddings for the embed model, `answer(input)` for text models. */
function fakeAi(answer = () => ({ response: { items: [] } })) {
  const calls = [];
  return {
    calls,
    async run(model, input) {
      calls.push({ model, input });
      if (model === EMBED_MODEL) return { shape: [input.text.length, DIMS], data: input.text.map(fakeVector) };
      return answer(input, model);
    }
  };
}

async function site(names, extra = {}) {
  const env = { DB: createD1(), MEDIA: createR2(), DRIVE_FOLDER_ID: 'f', INGEST_BATCH: '50', E9_ADMIN_API_KEY: 'k', ...extra };
  await addMemes(env, names);
  return env;
}
let fileCounter = 0;
const filesByEnv = new WeakMap();
/** Each name is "tag+tag": one meme carrying those tags. */
async function addMemes(env, names) {
  // Ingest removes memes whose Drive file is gone, so the fake folder keeps every file added so far.
  const files = (filesByEnv.get(env) || filesByEnv.set(env, []).get(env));
  files.push(...names.map((n) => ({ id: `w${fileCounter++}`, name: `${n}.png`, mimeType: 'image/png' })));
  const caption = async ({ hint }) =>
    normalizeCaption({ title: hint, alt_text: `Alt ${hint}`, description: 'plain', filename: hint, tags: hint.split('+').map((t) => ({ tag: t, label: t, category: 'toys' })) });
  await runIngest(env, { drive: { listImages: async () => files, download: async (id) => fakePng(10, 10, id) }, caption });
}
const usageRows = (env) => env.DB.raw.prepare('SELECT job, model, calls, input_tokens, output_tokens FROM xm_usage ORDER BY job, model').all().map((r) => ({ ...r }));

/* ---- callWorkersAi ---------------------------------------------------------- */

test('callWorkersAi asks for JSON, reads either answer shape, and records usage', async () => {
  const db = createD1();
  const ai = fakeAi(() => ({ response: { items: [1] }, usage: { prompt_tokens: 120, completion_tokens: 30 } }));
  const onUsage = (info) => db.prepare('INSERT INTO xm_usage (day, job, model, calls, input_tokens, output_tokens) VALUES (?, ?, ?, 1, ?, ?)').bind('2026-12-05', 'tag-intros', info.model, info.usage.input_tokens, info.usage.output_tokens).run();
  const out = await callWorkersAi({ ai, model: TEXT_MODEL, system: 'sys', content: [{ type: 'text', text: 'one' }, { type: 'image' }, { type: 'text', text: 'two' }], tool: TOOL, onUsage });
  assert.deepEqual(out, { items: [1] });
  const sent = ai.calls[0].input;
  assert.deepEqual(sent.response_format, { type: 'json_schema', json_schema: TOOL.input_schema });
  assert.equal(sent.messages[1].content, 'one\n\ntwo', 'text blocks only, joined');
  assert.match(sent.messages[0].content, /^sys\n\nYour reply: JSON\. Reply with JSON only\.$/);
  assert.deepEqual({ ...db.raw.prepare('SELECT model, input_tokens, output_tokens FROM xm_usage').get() }, { model: TEXT_MODEL, input_tokens: 120, output_tokens: 30 });

  const chat = fakeAi(() => ({ choices: [{ message: { content: 'Sure: {"items": [2]}' } }] }));
  assert.deepEqual(await callWorkersAi({ ai: chat, system: 's', content: 'x', tool: TOOL }), { items: [2] });
  const str = fakeAi(() => ({ response: '{"items": []}' }));
  assert.deepEqual(await callWorkersAi({ ai: str, system: 's', content: 'x', tool: TOOL }), { items: [] });

  await assert.rejects(callWorkersAi({ ai: fakeAi(() => ({ response: { other: 1 } })), system: 's', content: 'x', tool: TOOL }), /missing "items"/);
  await assert.rejects(callWorkersAi({ ai: fakeAi(() => ({ response: 'no json here' })), system: 's', content: 'x', tool: TOOL }), /not JSON/);
  await assert.rejects(callWorkersAi({ ai: undefined, system: 's', content: 'x', tool: TOOL }), /not bound/);
  assert.ok(isWorkersModel(TEXT_MODEL) && !isWorkersModel('claude-haiku-5-5'));
});

test('vectors survive the trip through text, and embeddings come back unit length', async () => {
  const v = Float32Array.from([0.5, -0.25, 3]);
  assert.deepEqual([...textToVector(vectorToText(v))], [...v]);
  const [a] = await embedTexts(fakeAi(), ['pogs'], { model: EMBED_MODEL });
  assert.equal(Math.round(a.reduce((s, x) => s + x * x, 0) * 1000), 1000);
  const many = await embedTexts(fakeAi(), Array.from({ length: 250 }, (_, i) => `t${i}`), { model: EMBED_MODEL });
  assert.equal(many.length, 250, 'batched past 100');
});

/* ---- lightCaller ---------------------------------------------------------------- */

test('light jobs run on Workers AI when configured, and on Claude when not or when it fails', async () => {
  const args = { apiKey: 'k', model: 'claude-haiku-5-5', fallbackModel: 'claude-sonnet-5-5', system: 's', content: [{ type: 'text', text: 'x' }], tool: TOOL };
  const claudeCalls = [];
  const claude = async (a) => (claudeCalls.push(a.model), { items: ['claude'] });

  assert.equal(lightCaller({}, { claude }), claude, 'no binding: Claude');
  assert.equal(lightCaller({ AI: fakeAi(), WORKERS_AI_MODEL: '' }, { claude }), claude, 'empty model name: Claude');

  const ai = fakeAi(() => ({ response: { items: ['cf'] } }));
  assert.deepEqual(await lightCaller({ AI: ai, WORKERS_AI_MODEL: TEXT_MODEL }, { claude })(args), { items: ['cf'] });
  assert.equal(ai.calls[0].model, TEXT_MODEL);
  assert.deepEqual(claudeCalls, []);

  const warnings = [];
  const broken = fakeAi(() => {
    throw new Error('5007: model not found');
  });
  const out = await lightCaller({ AI: broken, WORKERS_AI_MODEL: TEXT_MODEL }, { claude, log: { warn: (m) => warnings.push(m) } })(args);
  assert.deepEqual(out, { items: ['claude'] });
  assert.deepEqual(claudeCalls, ['claude-haiku-5-5']);
  assert.match(warnings[0], /Workers AI .* failed for t, using Claude: 5007/);
});

test('tag examples are written by Workers AI by default when it is bound', async () => {
  const env = await site(['pogs+aim']);
  env.AI = fakeAi(() => ({ response: { examples: [{ tag: 'pogs', example: 'Slammer' }, { tag: 'aim', example: 'Brb' }] }, usage: { prompt_tokens: 400, completion_tokens: 20 } }));
  env.WORKERS_AI_MODEL = TEXT_MODEL;
  env.ANTHROPIC_API_KEY = ''; // Claude would throw: proves it isn't called
  const plan = await planExamples(env);
  assert.deepEqual(Object.fromEntries(plan.proposals.map((p) => [p.tag, p.example])), { aim: 'Brb', pogs: 'Slammer' });
  assert.deepEqual(usageRows(env), [{ job: 'tag-examples', model: TEXT_MODEL, calls: 1, input_tokens: 400, output_tokens: 20 }]);
});

/* ---- tag embeddings -------------------------------------------------------------- */

test('tag vectors are stored once, remade when a label changes, and pruned with their tag', async () => {
  const env = await site(['pogs+aim', 'slammers+floppy disk']);
  env.AI = fakeAi();
  const vocab = () => env.DB.prepare('SELECT tag, label FROM xm_tag').all().then((r) => r.results);

  const v1 = await tagVectors(env, await vocab());
  assert.equal(v1.size, 4);
  assert.equal(env.AI.calls.length, 1);
  assert.equal(env.DB.raw.prepare('SELECT COUNT(*) AS n FROM xm_tag_embedding').get().n, 4);
  assert.equal(usageRows(env)[0].job, 'tag-embeddings');

  await tagVectors(env, await vocab());
  assert.equal(env.AI.calls.length, 1, 'nothing new: no embedding call');

  env.DB.raw.prepare("UPDATE xm_tag SET label = 'Milk caps' WHERE tag = 'pogs'").run();
  await tagVectors(env, await vocab());
  assert.deepEqual(env.AI.calls[1].input.text, ['Milk caps'], 'only the relabelled tag');

  env.DB.raw.prepare("DELETE FROM xm_post_tag WHERE tag = 'aim'").run();
  env.DB.raw.prepare("DELETE FROM xm_tag WHERE tag = 'aim'").run();
  await tagVectors(env, await vocab());
  assert.equal(env.DB.raw.prepare("SELECT COUNT(*) AS n FROM xm_tag_embedding WHERE tag = 'aim'").get().n, 0);

  assert.equal(await tagVectors({ DB: env.DB }, await vocab()), null, 'no binding: null');
  const broken = { run: async () => ({ data: [] }) };
  env.DB.raw.prepare('DELETE FROM xm_tag_embedding').run();
  assert.equal(await tagVectors({ ...env, AI: broken }, await vocab(), { log: { warn() {} } }), null, 'a failure: null, not an error');
});

test('nearest and the review shortlist keep new tags with their close relatives only', async () => {
  const tags = ['pogs', 'milk caps', 'slammers', 'aim', 'buddy list', 'floppy disk', 'vhs', 'walkman', 'tamagotchi', 'furby'];
  const vectors = new Map(tags.map((t) => [t, Float32Array.from(fakeVector(t))]));
  assert.deepEqual(nearest(vectors, 'milk caps').map((n) => n.tag).sort(), ['pogs', 'slammers']);
  const vocab = tags.map((tag) => ({ tag }));
  assert.deepEqual(reviewShortlist(vocab, vectors, [{ tag: 'milk caps' }]).map((t) => t.tag), ['pogs', 'milk caps', 'slammers']);
  assert.equal(reviewShortlist(vocab, null, [{ tag: 'milk caps' }]), null);
  assert.equal(reviewShortlist(vocab, vectors, vocab), null, 'most of the list anyway: send it all');
});

test('daily review shows Claude the new tag and its neighbours, not the whole vocabulary', async () => {
  const env = await site(['pogs+slammers', 'aim+buddy list', 'floppy disk+zip disk', 'vhs+walkman', 'tamagotchi+furby', 'tazos+screen names']);
  env.AI = fakeAi();
  const quiet = { info() {}, warn() {}, error() {} };
  // First run: every tag is new, so the shortlist would be everything and the full list is sent.
  const first = [];
  const firstSummary = await runTagUpkeep(env, { call: async (a) => (first.push(a), { merges: [], updates: [], descriptions: [] }), log: quiet });
  assert.equal(firstSummary.shortlisted, false);
  assert.match(first[0].content[0].text, /^Here is the full tag list/);

  await addMemes(env, ['milk caps+vhs']);
  const calls = [];
  const summary = await runTagUpkeep(env, {
    call: async (a) => (calls.push(a), a.tool.name === 'organize_tags' ? { merges: [{ from: 'milk-caps', to: 'pogs' }], updates: [] } : { descriptions: [] }),
    log: quiet
  });
  const text = calls[0].content[0].text;
  assert.equal(summary.shortlisted, true);
  assert.match(text, /^Here are the tags added since the last review/);
  assert.match(text, /milk-caps \| milk caps \| toys \| 1 \| NEW/);
  for (const t of ['pogs', 'slammers', 'tazos']) assert.match(text, new RegExp(`^${t} \\|`, 'm'), `${t} is a neighbour`);
  for (const t of ['aim', 'floppy-disk', 'tamagotchi', 'furby']) assert.doesNotMatch(text, new RegExp(`^${t} \\|`, 'm'), `${t} is not shown`);
  assert.equal(summary.reviewed, 4);
  assert.deepEqual(summary.merged.map((m) => [m.from, m.to]), [['milk-caps', 'pogs']], 'merges still apply');
});

test('consolidation offers only the existing tags closest to the single-meme tags', async () => {
  const env = await site(['pogs+aim', 'pogs+aim', 'vhs+walkman', 'vhs+walkman', 'furby+tamagotchi', 'furby+tamagotchi', 'slammers', 'buddy list']);
  env.AI = fakeAi();
  let text;
  const plan = await planConsolidation(env, { ask: async ({ content }) => ((text = content[0].text), { groups: [], drop: [] }), log: { warn() {}, info() {} } });
  assert.equal(plan.narrowed, true);
  assert.match(text, /closest in meaning/);
  assert.match(text, /^pogs \| pogs \| 2$/m);
  assert.match(text, /^aim \| aim \| 2$/m);
  for (const t of ['vhs', 'walkman', 'furby', 'tamagotchi']) assert.doesNotMatch(text, new RegExp(`^${t} \\|`, 'm'));

  const plain = await site(['pogs+aim', 'pogs+aim', 'slammers']);
  await planConsolidation(plain, { ask: async ({ content }) => ((text = content[0].text), { groups: [], drop: [] }) });
  assert.match(text, /^Tags used by 2\+ memes \(2\):/, 'no binding: the full list, as before');
});

/* ---- alerts -------------------------------------------------------------------- */

test('tag writing falling back from Workers AI to Claude is flagged', async () => {
  const env = await site([]);
  env.AI = fakeAi();
  env.WORKERS_AI_MODEL = TEXT_MODEL;
  env.CLAUDE_MODEL = 'claude-sonnet-5-5';
  env.CLAUDE_MODEL_LIGHT = 'claude-haiku-5-5';
  const now = new Date('2026-12-05T12:00:00Z');
  const ids = async () => (await collectAlerts(env, { now })).map((a) => a.id);
  await env.DB.prepare("INSERT INTO xm_usage (day, job, model, calls, input_tokens, output_tokens) VALUES ('2026-12-05', 'tag-intros', ?, 1, 100, 10)").bind(TEXT_MODEL).run();
  assert.ok(!(await ids()).includes('workers-ai-fallback'));
  assert.ok(!(await ids()).includes('light-fallback'), 'Workers AI rows are not mistaken for a Claude fallback');
  await env.DB.prepare("INSERT INTO xm_usage (day, job, model, calls, input_tokens, output_tokens) VALUES ('2026-12-05', 'tag-examples', 'claude-haiku-5-5', 1, 100, 10)").run();
  assert.ok((await ids()).includes('workers-ai-fallback'));
});
