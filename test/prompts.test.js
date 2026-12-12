import test from 'node:test';
import assert from 'node:assert/strict';
import { createD1, createR2, fakePng } from './helpers.js';
import { PROMPT_KEYS, PromptsMissingError, buildPrompts, checkPrompts, currentPrompts, loadPrompts, setPrompts } from '../src/lib/prompts.js';
import { CATEGORIES } from '../src/lib/tags.js';
import { runIngest } from '../src/ingest/index.js';
import { generateRewrites, rewriteCounts } from '../src/ingest/rewrite.js';
import { TEST_PROMPT_BODIES } from './fixtures/prompts.js';

const testSet = () => buildPrompts(TEST_PROMPT_BODIES);

test('prompts load from D1 with their placeholders filled in', async () => {
  const prompts = await loadPrompts(createD1(), { fresh: true });
  assert.equal(prompts.voice, TEST_PROMPT_BODIES.voice);
  assert.ok(prompts.system.caption.includes(TEST_PROMPT_BODIES.voice), '{{voice}}');
  assert.ok(prompts.system.caption.includes(TEST_PROMPT_BODIES.source_rules), '{{source_rules}}');
  assert.ok(prompts.system.caption.includes(`${CATEGORIES[0].id} (${CATEGORIES[0].label})`), '{{categories_list}}');
  assert.ok(prompts.system.tag_upkeep.includes(`${CATEGORIES[0].id} = ${CATEGORIES[0].label}`), '{{categories}}');
  assert.ok(prompts.system.source_detect.includes(TEST_PROMPT_BODIES.source_rules));
  assert.doesNotMatch(Object.values(prompts.system).join('\n'), /\{\{/);
  assert.ok(prompts.wornOut.every((w) => w.pattern instanceof RegExp));
  assert.equal(currentPrompts(), prompts, 'loading makes them the current set');
});

test('a push takes effect after the cache expires, and a reload can be forced', async () => {
  const db = createD1();
  const first = await loadPrompts(db, { fresh: true, now: 1000 });
  db.raw.prepare("UPDATE xm_prompt SET body = 'NEW VOICE' WHERE key = 'voice'").run();
  assert.equal(await loadPrompts(db, { now: 2000 }), first, 'cached');
  assert.equal((await loadPrompts(db, { now: 1000 + 6 * 60 * 1000 })).voice, 'NEW VOICE', 'expired');
  setPrompts(testSet());
});

test('missing prompts are reported by name, and nothing loads half a set', async () => {
  await assert.rejects(loadPrompts(createD1({ prompts: false }), { fresh: true }), (err) => err instanceof PromptsMissingError && err.missing.length === PROMPT_KEYS.length && /voice:publish/.test(err.message));
  const db = createD1();
  db.raw.prepare("DELETE FROM xm_prompt WHERE key = 'rewrite'").run();
  await assert.rejects(loadPrompts(db, { fresh: true }), (err) => err instanceof PromptsMissingError && err.missing.join() === 'rewrite');
  setPrompts(testSet());
});

test('checkPrompts catches bad JSON, bad patterns and unknown placeholders', () => {
  assert.deepEqual(checkPrompts(TEST_PROMPT_BODIES), []);
  const bad = (changes) => checkPrompts({ ...TEST_PROMPT_BODIES, ...changes }).join('\n');
  assert.match(bad({ voice_worn_out: '[' }), /voice_worn_out is not valid JSON/);
  assert.match(bad({ voice_worn_out: JSON.stringify([{ label: 'x', pattern: '(' }]) }), /voice_worn_out "x"/);
  assert.match(bad({ voice_reference_pool: '["a"]' }), /object of lists/);
  assert.match(bad({ caption: 'Hi {{vioce}}' }), /unknown placeholder \{\{vioce\}\}/);
  assert.match(bad({ voice: 'Hi {{source_rules}}' }), /placeholders only work in/);
  assert.match(bad({ rewrite: '  ' }), /rewrite \(rewrite\.md\) is missing/);
});

test('without prompts, ingest captions nothing and leaves the files to try again', async () => {
  const env = { DB: createD1({ prompts: false }), MEDIA: createR2(), DRIVE_FOLDER_ID: 'f', INGEST_BATCH: '5' };
  setPrompts(null);
  let asked = 0;
  const drive = { listImages: async () => [{ id: 'a', name: 'a.png', mimeType: 'image/png' }], download: async () => fakePng(800, 600, 'a') };
  await assert.rejects(runIngest(env, { drive, caption: async () => (asked++, {}), log: { error() {} } }), PromptsMissingError);
  assert.equal(asked, 0);
  assert.equal(env.DB.raw.prepare('SELECT COUNT(*) AS n FROM xm_ingest_error').get().n, 0, 'no attempt is used up');
  // Admin pages keep working; rewrites refuse to start.
  assert.equal((await rewriteCounts(env.DB)).repetitive, 0);
  await assert.rejects(generateRewrites(env), PromptsMissingError);
  setPrompts(testSet());
});
